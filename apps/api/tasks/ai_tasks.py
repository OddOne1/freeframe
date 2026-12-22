"""Background work of the local AI (docs/local-ai.md), on its own queue.

`ai_tick` runs every minute and looks for files whose stored result was made
from something else than what is there now: a new or replaced transcript,
another model, changed clip directions, clip detection run again. Nothing in
the transcription code has to announce anything, and files transcribed
before the AI was switched on are picked up the same way.
"""
import hashlib
import logging
import time
from datetime import datetime, timedelta, timezone

from sqlalchemy import func

from ..config import settings
from ..database import SessionLocal
from ..models.ai import AiTextVector, TranscriptAiState
from ..models.asset import Asset, AssetVersion, MediaFile, TranscriptionStatus
from ..models.snippet import (
    SnippetJob, SnippetJobStatus, SnippetProjectSettings, TranscriptSegment,
    media_file_is_hidden,
)
from ..services import ai_judge, ai_search
from ..services.ai_client import AIOffline, AIUnavailable
from ..services.snippet_search import project_media_files
from .celery_app import celery_app

logger = logging.getLogger(__name__)

#: One tick's time for each kind of work. Judging a file can take far
#: longer; it stops between two clips and the next tick goes on, so a newly
#: transcribed file never waits long to become searchable.
INDEX_BUDGET_SECONDS = 10 * 60
JUDGE_BUDGET_SECONDS = 5 * 60
#: A file that failed waits this long, doubling up to a day.
RETRY_MINUTES = 5
RETRY_MAX_MINUTES = 24 * 60
#: Cached vectors of clip texts are dropped after this and computed again.
TEXT_VECTOR_DAYS = 180


def _now():
    return datetime.now(timezone.utc)


def _digest(*parts) -> str:
    return hashlib.sha256("\0".join(str(p) for p in parts).encode()).hexdigest()


def transcript_versions(db, project_id=None) -> dict:
    """{media_file_id: a value that changes whenever its transcript does}."""
    s = TranscriptSegment
    query = s.live(db)
    if project_id is not None:
        query = query.filter(s.media_file_id.in_(project_media_files(project_id)))
    rows = (
        query
        .with_entities(s.media_file_id, func.count(), func.max(s.created_at), func.max(s.edited_at))
        .group_by(s.media_file_id)
        .all()
    )
    return {mf: _digest(count, created, edited) for mf, count, created, edited in rows}


def index_signature(transcript: str) -> str:
    return _digest(transcript, ai_search.vector_space(), ai_search.CHUNKER_VERSION)


def judge_signature(transcript: str, detected_at, directions) -> str:
    return _digest(transcript, detected_at, ai_judge.clean_directions(directions),
                   settings.ai_llm_model, ai_judge.PROMPT_VERSION)


def judge_targets(db, project_id=None) -> list:
    """[(media_file_id, asset, directions, detected_at)] that the AI should judge.

    Detection has finished, the project's owner turned AI picking on, and
    the file is in the source folder and not hidden.
    """
    from .transcribe_tasks import SNIPPET_STAGE_DETECT, _snippet_settings_for

    detected = dict(
        SnippetJob.visible(db)
        .with_entities(SnippetJob.media_file_id, SnippetJob.finished_at)
        .filter(SnippetJob.stage == SNIPPET_STAGE_DETECT,
                SnippetJob.status == SnippetJobStatus.done)
        .all()
    )
    # A second query, not a join on the first: `visible` is an EXISTS over
    # these same tables, and SQLAlchemy would correlate it away.
    query = (
        db.query(MediaFile.id, Asset, SnippetProjectSettings.clip_directions)
        .join(AssetVersion, AssetVersion.id == MediaFile.version_id)
        .join(Asset, Asset.id == AssetVersion.asset_id)
        .join(SnippetProjectSettings, SnippetProjectSettings.project_id == Asset.project_id)
        .filter(MediaFile.transcription_status == TranscriptionStatus.ready,
                SnippetProjectSettings.enabled.is_(True),
                SnippetProjectSettings.ai_judge.is_(True))
    )
    if project_id is not None:
        query = query.filter(Asset.project_id == project_id)
    targets = [(mf, asset, directions, detected[mf]) for mf, asset, directions in query
               if mf in detected and _snippet_settings_for(db, asset) is not None]
    # Newest first: the file somebody is waiting for.
    return sorted(targets, key=lambda t: (t[3] is not None, t[3]), reverse=True)


def _state(db, media_file_id) -> TranscriptAiState:
    state = db.get(TranscriptAiState, media_file_id)
    if state is None:
        state = TranscriptAiState(media_file_id=media_file_id, judgments={}, failures=0,
                                  index_failures=0)
        db.add(state)
    return state


def _succeeded(state) -> None:
    state.error, state.failures, state.retry_after = None, 0, None


def _retry_at(failures: int):
    minutes = min(RETRY_MAX_MINUTES, RETRY_MINUTES * 2 ** min(failures - 1, 10))
    return _now() + timedelta(minutes=minutes)


def _judging_failed(db, media_file_id, exc) -> None:
    db.rollback()
    state = _state(db, media_file_id)
    state.failures += 1
    state.retry_after = _retry_at(state.failures)
    state.error = f"{type(exc).__name__}: {exc}"[:2000]
    db.commit()


def _due(state) -> bool:
    return state is None or state.retry_after is None or state.retry_after <= _now()


def index_pending(db, transcripts: dict, budget_seconds: float) -> int:
    """Index every file whose vectors are missing or out of date."""
    states = {s.media_file_id: s for s in db.query(TranscriptAiState)}
    pending = [
        (mf, index_signature(t)) for mf, t in transcripts.items()
        if mf not in states or (
            states[mf].index_signature != index_signature(t)
            and (states[mf].index_retry_after is None or states[mf].index_retry_after <= _now()))
    ]
    started, done = time.monotonic(), 0
    for media_file_id, signature in pending:
        if time.monotonic() - started > budget_seconds:
            break
        try:
            chunks = ai_search.index_file(db, media_file_id)
            state = _state(db, media_file_id)
            state.index_signature = signature
            state.index_error, state.index_failures, state.index_retry_after = None, 0, None
            db.commit()
            done += 1
            logger.info("Indexed media file %s: %d chunk(s)", media_file_id, chunks)
        except AIOffline:
            # No server to ask: nothing to do with this file, and no point
            # trying the next one.
            db.rollback()
            raise
        except Exception as exc:  # noqa: BLE001 -- one bad file must not stop the rest
            # A timeout, a refused input or a bug: this file waits, longer
            # each time, and the others go on.
            logger.exception("Could not index media file %s", media_file_id)
            db.rollback()
            state = _state(db, media_file_id)
            state.index_failures = (state.index_failures or 0) + 1
            state.index_retry_after = _retry_at(state.index_failures)
            state.index_error = f"{type(exc).__name__}: {exc}"[:2000]
            db.commit()
    return done


def judge_file(db, media_file_id, directions, signature: str, deadline: float) -> bool:
    """Judge one file's candidates; False when time ran out first.

    Every answer is committed as it arrives, so stopping (the deadline, a
    deploy) costs at most the clip in progress.
    """
    from .transcribe_tasks import replace_keyword_snippets, snippet_detect_input

    media_file = snippet_detect_input(db, media_file_id)
    rows = ai_judge.candidates(media_file)
    language = (db.query(MediaFile.transcript_language)
                .filter(MediaFile.id == media_file_id).scalar())
    keys = [ai_judge.judgment_key(row["text"], directions, language) for row in rows]
    judgments = dict(_state(db, media_file_id).judgments or {})
    for row, key in zip(rows, keys):
        if key in judgments:
            continue
        if time.monotonic() > deadline:
            return False
        # Do not hold a transaction open while the model thinks.
        db.commit()
        judgments[key] = ai_judge.judge(row["text"], directions, language)
        _state(db, media_file_id).judgments = dict(judgments)
        db.commit()

    if media_file_is_hidden(db, media_file_id):
        return True  # hidden while the model was reading; its clips stay as they were
    picked = ai_judge.pick(rows, [judgments[k] for k in keys], media_file["duration_ms"])
    result = replace_keyword_snippets(db, media_file_id, picked, local_ai=True)
    state = _state(db, media_file_id)
    state.judgments = {k: judgments[k] for k in keys}
    state.judge_signature = signature
    _succeeded(state)
    db.commit()
    logger.info("Judged media file %s: %d candidate(s), %d suggested, %d replaced",
                media_file_id, len(rows), result["created"], result["removed"])
    return True


def judge_pending(db, transcripts: dict, budget_seconds: float) -> int:
    deadline, done = time.monotonic() + budget_seconds, 0
    for media_file_id, _asset, directions, detected_at in judge_targets(db):
        if media_file_id not in transcripts:
            continue  # no speech, so nothing to judge
        signature = judge_signature(transcripts[media_file_id], detected_at, directions)
        state = db.get(TranscriptAiState, media_file_id)
        if not _due(state) or (state is not None and state.judge_signature == signature):
            continue
        try:
            if not judge_file(db, media_file_id, directions, signature, deadline):
                break
            done += 1
        except AIOffline as exc:
            db.rollback()
            logger.warning("Judging stopped, will try again: %s", exc)
            break
        except AIUnavailable as exc:
            # Unlike indexing, one clip can be what the model chokes on (a
            # timeout), so the file backs off instead of blocking the others.
            logger.warning("Judging media file %s stopped: %s", media_file_id, exc)
            _judging_failed(db, media_file_id, exc)
            break
        except Exception as exc:  # noqa: BLE001 -- as above
            logger.exception("Could not judge media file %s", media_file_id)
            _judging_failed(db, media_file_id, exc)
    return done


def project_progress(db, project_id) -> dict:
    """The counts of schemas.SnippetAiStatusOut for one project."""
    transcripts = transcript_versions(db, project_id)
    states = {
        s.media_file_id: s for s in
        db.query(TranscriptAiState)
        .filter(TranscriptAiState.media_file_id.in_(list(transcripts)))
    }
    targets = [t for t in judge_targets(db, project_id) if t[0] in transcripts]
    return {
        "transcripts": len(transcripts),
        "indexed": sum(1 for mf, t in transcripts.items()
                       if mf in states and states[mf].index_signature == index_signature(t)),
        "to_judge": len(targets),
        "judged": sum(
            1 for mf, _asset, directions, detected_at in targets
            if mf in states and states[mf].judge_signature
            == judge_signature(transcripts[mf], detected_at, directions)
        ),
    }


@celery_app.task(name="ai_tick")
def ai_tick():
    if not settings.ai_enabled:
        return None
    db = SessionLocal()
    try:
        from ..services.sync_role import is_satellite
        if is_satellite(db):
            return None
        db.query(AiTextVector).filter(
            AiTextVector.created_at < _now() - timedelta(days=TEXT_VECTOR_DAYS)
        ).delete(synchronize_session=False)
        db.commit()
        transcripts = transcript_versions(db)
        try:
            indexed = index_pending(db, transcripts, INDEX_BUDGET_SECONDS)
        except AIOffline as exc:
            logger.warning("Indexing stopped, will try again: %s", exc)
            indexed = 0
        return {"indexed": indexed, "judged": judge_pending(db, transcripts, JUDGE_BUDGET_SECONDS)}
    finally:
        db.close()


@celery_app.task(name="ai_remember_texts")
def ai_remember_texts(texts: list):
    """Vectors for short texts a search will rank (ai_search.warm_texts)."""
    db = SessionLocal()
    try:
        return ai_search.remember_texts(db, texts)
    except AIUnavailable as exc:
        # The next search that needs them queues them again.
        logger.warning("Could not embed %d text(s): %s", len(texts), exc)
        return 0
    finally:
        db.close()
