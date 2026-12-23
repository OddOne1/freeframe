"""Search by meaning over transcripts, and over any short texts.

Two entry points:

* `similar_chunks` finds stretches of a project's transcripts close to a
  query. services/snippet_search.py adds them below the keyword hits.
* `rank_texts` scores texts the caller hands in (the clip library's titles
  and quotes). The caller decides what may be seen; this never reads a
  transcript.

Both answer None when the AI cannot be asked, so search falls back to
keywords instead of failing.
"""
from __future__ import annotations

import hashlib
import logging
from dataclasses import dataclass
from typing import Optional

import numpy as np
from sqlalchemy.dialects.postgresql import insert as pg_insert

from ..config import settings
from ..models.ai import AiTextVector, TranscriptChunk
from ..models.snippet import TranscriptSegment, TranscriptWord
from . import ai_client
from .ai_client import AIUnavailable
from .snippet_detect import MAX_INTERNAL_GAP_MS, build_sentences, join_words

logger = logging.getLogger(__name__)

#: Bump when chunking changes, so every file is indexed again.
CHUNKER_VERSION = 1
#: A chunk grows by whole sentences until it is this long...
CHUNK_MIN_MS = 10_000
#: ...and never past this. The longest moment search shows is also 30 s.
CHUNK_MAX_MS = 30_000

#: Cosine similarity from which a text is worth showing as a close match.
MEANING_CUTOFF = 0.40
#: Most close matches added to one search.
MEANING_LIMIT = 24
#: Vectors read for one search; a project this size has over 400 hours.
CHUNK_SCAN_CAP = 100_000

#: Texts per request to the embedding server.
EMBED_BATCH = 16
#: How long one interactive search may wait for the embedding server.
QUERY_TIMEOUT_SECONDS = 1.0

_QUERY_TASK = ("Given a search query, retrieve passages from interview transcripts "
               "that talk about it, in any language")


# ── Vectors ────────────────────────────────────────────────────────────────


def vector_space() -> str:
    """Names what makes two vectors comparable: the model and the length."""
    return f"{settings.ai_embed_model}@{settings.ai_embed_dimensions}"


def pack(raw) -> bytes:
    """A model vector, cut to the configured length, made unit length, float16.

    Cutting is allowed because the model is trained for it (Matryoshka):
    the first N values are a vector of their own once normalised again.
    """
    v = np.asarray(raw, dtype=np.float32)[: settings.ai_embed_dimensions]
    norm = float(np.linalg.norm(v)) if v.size == settings.ai_embed_dimensions else 0.0
    if not np.isfinite(norm) or norm == 0.0:
        raise AIUnavailable("the embedding server returned an unusable vector")
    return (v / norm).astype("<f2").tobytes()


def _scores(query: bytes, vectors: list) -> np.ndarray:
    matrix = np.frombuffer(b"".join(vectors), dtype="<f2").reshape(len(vectors), -1)
    return matrix.astype(np.float32) @ np.frombuffer(query, dtype="<f2").astype(np.float32)


def embed_passages(texts: list, timeout: Optional[float] = None) -> list:
    out = []
    for i in range(0, len(texts), EMBED_BATCH):
        out += [pack(v) for v in ai_client.embed(texts[i:i + EMBED_BATCH], timeout)]
    return out


def embed_query(q: str) -> bytes:
    text = f"Instruct: {_QUERY_TASK}\nQuery:{q}"
    return pack(ai_client.embed([text], QUERY_TIMEOUT_SECONDS)[0])


# ── Transcript chunks ──────────────────────────────────────────────────────


def _voice(segment):
    """Who is talking, as far as is known: a recognised voice, else a speaker."""
    return getattr(segment, "voice_index", None), segment.speaker_id


def _runs(segments, words_by_segment):
    """Consecutive segments of one track and one voice, as (track, words)."""
    current, words = None, []
    for s in segments:
        key = (s.track_index, _voice(s))
        if key != current:
            if words:
                yield current[0], words
            current, words = key, []
        own = words_by_segment.get(s.id)
        # A segment without word times still has its own.
        words = words + (own or [{"start_ms": s.start_ms, "end_ms": s.end_ms,
                                  "word": " " + (s.text_current or "").strip()}])
    if words:
        yield current[0], words


def chunk_words(words: list) -> list:
    """[{"start_ms", "end_ms", "text"}]: whole sentences, 10 to 30 s where possible.

    A pause over MAX_INTERNAL_GAP_MS always ends a chunk: the far side is
    another thought. A single sentence over 30 s is cut between words.
    """
    pieces = []
    for sentence in build_sentences(words):
        part = []
        for w in sentence["words"]:
            if part and w["end_ms"] - part[0]["start_ms"] > CHUNK_MAX_MS:
                pieces.append(part)
                part = []
            part.append(w)
        if part:
            pieces.append(part)

    chunks, current = [], []
    for piece in pieces:
        if current and (
            piece[0]["start_ms"] - current[-1]["end_ms"] > MAX_INTERNAL_GAP_MS
            or current[-1]["end_ms"] - current[0]["start_ms"] >= CHUNK_MIN_MS
            or piece[-1]["end_ms"] - current[0]["start_ms"] > CHUNK_MAX_MS
        ):
            chunks.append(current)
            current = []
        current = current + piece
    if current:
        chunks.append(current)
    return [{"start_ms": c[0]["start_ms"], "end_ms": c[-1]["end_ms"], "text": join_words(c)}
            for c in chunks if join_words(c)]


def file_chunks(db, media_file_id) -> list:
    segments = (
        TranscriptSegment.live(db)
        .filter(TranscriptSegment.media_file_id == media_file_id)
        .order_by(TranscriptSegment.track_index, TranscriptSegment.seq)
        .all()
    )
    words: dict = {}
    if segments:
        for w in (
            db.query(TranscriptWord)
            .filter(TranscriptWord.segment_id.in_([s.id for s in segments]))
            .order_by(TranscriptWord.segment_id, TranscriptWord.idx)
        ):
            words.setdefault(w.segment_id, []).append(
                {"start_ms": w.start_ms, "end_ms": w.end_ms, "word": w.word})
    return [{"track_index": track, **chunk}
            for track, run in _runs(segments, words) for chunk in chunk_words(run)]


def index_file(db, media_file_id) -> int:
    """Replace the file's chunks. Does not commit. Raises AIUnavailable."""
    chunks = file_chunks(db, media_file_id)
    # Before the delete, so no transaction sits open on it while the model works.
    vectors = embed_passages([c["text"] for c in chunks])
    db.query(TranscriptChunk).filter(TranscriptChunk.media_file_id == media_file_id) \
        .delete(synchronize_session=False)
    space = vector_space()
    db.add_all([TranscriptChunk(media_file_id=media_file_id, model=space, vector=v, **c)
                for c, v in zip(chunks, vectors)])
    return len(chunks)


@dataclass
class ChunkHit:
    media_file_id: object
    track_index: int
    start_ms: int
    end_ms: int
    text: str
    score: float


def similar_chunks(db, media_file_ids, q: str, limit: int = MEANING_LIMIT) -> Optional[list]:
    """The chunks closest to `q`, best first, at or above MEANING_CUTOFF.

    `media_file_ids` is a SELECT giving the scope; deleted and hidden files
    are left out here. None when the AI could not be asked.
    """
    if not settings.ai_enabled:
        return None
    try:
        query = embed_query(q)
    except AIUnavailable as exc:
        logger.warning("Search by meaning skipped: %s", exc)
        return None
    c = TranscriptChunk
    rows = (
        c.visible(db)
        .with_entities(c.id, c.vector)
        .filter(c.media_file_id.in_(media_file_ids), c.model == vector_space())
        .limit(CHUNK_SCAN_CAP)
        .all()
    )
    if not rows:
        return []
    scores = _scores(query, [r.vector for r in rows])
    best = [i for i in np.argsort(-scores)[:limit] if scores[i] >= MEANING_CUTOFF]
    found = {row.id: row for row in db.query(c).filter(c.id.in_([rows[i].id for i in best]))}
    return [
        ChunkHit(hit.media_file_id, hit.track_index, hit.start_ms, hit.end_ms, hit.text,
                 float(scores[i]))
        for i in best if (hit := found.get(rows[i].id)) is not None
    ]


# ── Texts of the caller's choosing ─────────────────────────────────────────


def _text_hash(text: str) -> str:
    return hashlib.sha256(f"{vector_space()}\0{text}".encode()).hexdigest()


def _cached(db, hashes) -> dict:
    return dict(db.query(AiTextVector.text_hash, AiTextVector.vector)
                .filter(AiTextVector.text_hash.in_(list(hashes))).all())


def remember_texts(db, texts) -> int:
    """Compute and cache the vectors not cached yet, committing per batch."""
    by_hash = {_text_hash(t): t for t in texts if t and t.strip()}
    have = _cached(db, by_hash) if by_hash else {}
    todo = [(h, t) for h, t in by_hash.items() if h not in have]
    for i in range(0, len(todo), EMBED_BATCH):
        batch = todo[i:i + EMBED_BATCH]
        vectors = embed_passages([t for _, t in batch])
        db.execute(
            pg_insert(AiTextVector)
            .values([{"text_hash": h, "vector": v} for (h, _), v in zip(batch, vectors)])
            .on_conflict_do_nothing()
        )
        db.commit()
    return len(todo)


def rank_texts(query: str, items: list) -> Optional[list]:
    """[(id, score 0..1)] for `items` = [(id, text)], best first.

    None when the AI is off or cannot answer in about a second: show keyword
    results only. An item whose vector is not ready yet is left out and
    queued, so a later search has it; call `warm_texts` when a text is saved
    to avoid that. Scores at or above MEANING_CUTOFF are close matches.

    Opens its own database session: it caches vectors, and must not commit
    whatever the caller has in progress.
    """
    q = (query or "").strip()
    if not settings.ai_enabled or not q:
        return None
    from ..database import SessionLocal

    db = SessionLocal()
    try:
        wanted = embed_query(q)
        hashes = {item_id: _text_hash(text) for item_id, text in items if text and text.strip()}
        have = _cached(db, set(hashes.values())) if hashes else {}
        warm_texts([text for item_id, text in items
                    if item_id in hashes and hashes[item_id] not in have])
        ready = [(item_id, have[h]) for item_id, h in hashes.items() if h in have]
        if not ready:
            return []
        scores = np.clip(_scores(wanted, [v for _, v in ready]), 0.0, 1.0)
        order = np.argsort(-scores, kind="stable")
        return [(ready[i][0], float(scores[i])) for i in order]
    except AIUnavailable as exc:
        logger.warning("Ranking by meaning skipped: %s", exc)
        return None
    finally:
        db.close()


def warm_texts(texts: list) -> None:
    """Have the AI worker compute these texts' vectors in the background."""
    texts = [t for t in dict.fromkeys(texts) if t and t.strip()]
    if not settings.ai_enabled or not texts:
        return
    from ..tasks.ai_tasks import ai_remember_texts
    from ..tasks.celery_app import send_task_safe

    for i in range(0, len(texts), 256):
        send_task_safe(ai_remember_texts, texts[i:i + 256])
