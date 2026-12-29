"""The local AI: chunks, vectors, search by meaning, clip judging, the tick.

The two model servers are faked at `ai_client`: a "vector" here counts words
of a few made-up topics, so "ice" and "glacier" are close and "volcano" is
not. Whether the real models do that is measured in docs/local-ai.md, not
here. Everything that reads the database needs a migrated Postgres; see
test_snippet_api.py for how to start one.
"""
import json
import uuid
from datetime import datetime, timedelta, timezone

import httpx
import numpy as np
import pytest

from apps.api.config import settings
from apps.api.services import ai_client, ai_judge, ai_search
from apps.api.services.ai_client import AIOffline, AIUnavailable

from .test_snippet_api import (  # noqa: F401  -- fixtures
    all_items, api, pg, pg_engine, world,
)

TOPICS = [{"glacier", "ice", "melts"}, {"volcano", "lava"}, {"rivers", "water"}]


def fake_vector(text):
    words = {w.strip(".,").lower() for w in text.split()}
    v = np.full(settings.ai_embed_dimensions + 8, 0.001)
    for i, topic in enumerate(TOPICS):
        v[i] = len(words & topic)
    if not v[:3].any():
        v[3] = 1.0
    return v.tolist()


@pytest.fixture
def ai(monkeypatch):
    """The AI switched on, with both servers faked. `ai.calls` counts them."""
    class Fake:
        calls = {"embed": 0, "chat": 0}
        offline = False
        score = 8

    fake = Fake()
    fake.calls = {"embed": 0, "chat": 0}

    def embed(texts, timeout=None):
        if fake.offline:
            raise AIOffline("down")
        fake.calls["embed"] += len(texts)
        return [fake_vector(t.split("Query:")[-1]) for t in texts]

    def chat_json(system, user, schema, max_tokens=300):
        if fake.offline:
            raise AIOffline("down")
        fake.calls["chat"] += 1
        fake.last = (system, user)
        return {"reason": "A clear point.", "score": fake.score, "title": "AI title",
                "topics": ["Ice", "Ice", "Summer"]}

    monkeypatch.setattr(settings, "ai_enabled", True)
    monkeypatch.setattr(ai_client, "embed", embed)
    monkeypatch.setattr(ai_client, "chat_json", chat_json)
    return fake


def words(start_ms, text, step=600):
    return [{"start_ms": start_ms + i * step, "end_ms": start_ms + i * step + 500, "word": " " + w}
            for i, w in enumerate(text.split())]


# ── Chunks and vectors ─────────────────────────────────────────────────────


def test_chunks_are_whole_sentences_of_ten_to_thirty_seconds():
    sentence = "one two three four five six seven eight nine ten."  # 6 s
    stream = words(0, " ".join([sentence] * 6))
    chunks = ai_search.chunk_words(stream)
    assert [c["text"].count(".") for c in chunks] == [2, 2, 2]
    assert all(10_000 <= c["end_ms"] - c["start_ms"] <= 30_000 for c in chunks)


def test_a_long_pause_ends_a_chunk():
    stream = words(0, "Short one.") + words(20_000, "Another thought.")
    assert [c["text"] for c in ai_search.chunk_words(stream)] == ["Short one.", "Another thought."]


def test_a_sentence_over_thirty_seconds_is_cut_and_loses_nothing():
    stream = words(0, " ".join(f"w{i}" for i in range(120)) + ".")
    chunks = ai_search.chunk_words(stream)
    assert len(chunks) > 1
    assert all(c["end_ms"] - c["start_ms"] <= 30_000 for c in chunks)
    assert " ".join(c["text"] for c in chunks).split() == [w["word"].strip() for w in stream]


def test_a_vector_is_cut_to_length_and_normalised():
    v = np.frombuffer(ai_search.pack([3.0] * 1024), dtype="<f2").astype(np.float32)
    assert v.size == settings.ai_embed_dimensions
    assert np.linalg.norm(v) == pytest.approx(1.0, abs=1e-2)


@pytest.mark.parametrize("bad", [[0.0] * 1024, [float("nan")] * 1024, [1.0] * 10])
def test_an_unusable_vector_is_refused(bad):
    with pytest.raises(AIUnavailable):
        ai_search.pack(bad)


# ── The client ─────────────────────────────────────────────────────────────


def test_switched_off_never_opens_a_connection(monkeypatch):
    monkeypatch.setattr(settings, "ai_enabled", False)
    monkeypatch.setattr(httpx, "post", lambda *a, **k: pytest.fail("asked a server"))
    with pytest.raises(AIOffline):
        ai_client.embed(["x"])
    assert ai_search.rank_texts("x", [(1, "y")]) is None


@pytest.mark.parametrize("answer, error", [
    (httpx.ConnectError("refused"), AIOffline),
    (httpx.Response(503, json={"error": "Loading model"}), AIOffline),
    (httpx.ReadTimeout("slow"), AIUnavailable),
    (httpx.Response(500, text="oops"), AIUnavailable),
    (httpx.Response(200, text="<html>"), AIUnavailable),
    (httpx.Response(200, json={"data": []}), AIUnavailable),
])
def test_every_failure_is_one_exception(monkeypatch, answer, error):
    def post(url, **kwargs):
        if isinstance(answer, Exception):
            raise answer
        answer.request = httpx.Request("POST", url)
        return answer

    monkeypatch.setattr(settings, "ai_enabled", True)
    monkeypatch.setattr(httpx, "post", post)
    with pytest.raises(AIUnavailable) as caught:
        ai_client.embed(["x"])
    assert (type(caught.value) is AIOffline) == (error is AIOffline)


def test_an_answer_cut_short_is_unavailable(monkeypatch):
    monkeypatch.setattr(ai_client, "_post", lambda *a: {
        "choices": [{"message": {"content": '{"reason": "It'}}]})
    with pytest.raises(AIUnavailable):
        ai_client.chat_json("s", "u", {})


# ── Judging, without a database ────────────────────────────────────────────


def test_the_answer_is_cleaned_and_the_directions_reach_the_model(ai):
    result = ai_judge.judge("Some text.", "Only talk about ice")
    assert result == {"score": 8, "reason": "A clear point.", "title": "AI title",
                      "topics": ["Ice", "Summer"]}
    assert "Only talk about ice" in ai.last[0] and "Some text." in ai.last[1]


def test_braces_in_the_directions_are_plain_text(ai):
    ai_judge.judge("x", "clips like {this}")
    assert "clips like {this}" in ai.last[0]


def test_pick_keeps_the_best_up_to_the_cap_in_playback_order():
    rows = [{"start_ms": i * 1000, "quality_score": 0.5, "title": "k", "topics": ["k"]}
            for i in range(6)]
    judged = [{"score": s, "reason": "r", "title": "", "topics": []} for s in (5, 9, 6, 7, 10, 8)]
    picked = ai_judge.pick(rows, judged, 60_000)  # a minute: three clips
    assert [(r["start_ms"], r["quality_score"]) for r in picked] == [
        (1000, 0.9), (4000, 1.0), (5000, 0.8)]
    assert picked[0]["title"] == "k" and picked[0]["source"] == "llm"
    assert picked[0]["generator"].startswith("local-ai:")


# ── With a database ────────────────────────────────────────────────────────


@pytest.fixture
def tasks():
    from apps.api.tasks import ai_tasks
    return ai_tasks


def index_all(db, tasks):
    return tasks.index_pending(db, tasks.transcript_versions(db), 60)


def test_only_what_changed_is_indexed_again(pg, world, ai, tasks):
    from apps.api.models.ai import TranscriptChunk

    assert index_all(pg, tasks) >= 3
    before = ai.calls["embed"]
    assert index_all(pg, tasks) == 0 and ai.calls["embed"] == before
    # The trash is not read at all.
    assert not pg.query(TranscriptChunk).filter_by(media_file_id=world.gone_mf.id).count()

    segment = world.alpha_segments[0]
    segment.text_current, segment.edited_at = "Changed.", datetime.now(timezone.utc)
    pg.commit()
    assert index_all(pg, tasks) == 1


def test_a_server_that_is_down_leaves_the_old_index_alone(pg, world, ai, tasks):
    from apps.api.models.ai import TranscriptChunk

    index_all(pg, tasks)
    count = pg.query(TranscriptChunk).count()
    world.alpha_segments[0].edited_at = datetime.now(timezone.utc)
    pg.commit()
    ai.offline = True
    with pytest.raises(AIOffline):
        index_all(pg, tasks)
    assert pg.query(TranscriptChunk).count() == count
    ai.offline = False
    assert index_all(pg, tasks) == 1


def test_a_file_that_always_fails_does_not_stop_the_others(pg, world, ai, tasks, monkeypatch):
    from apps.api.models.ai import TranscriptAiState

    real = ai_client.embed

    def embed(texts, timeout=None):
        if any("volcano" in t for t in texts):
            raise AIUnavailable("HTTP 500")
        return real(texts, timeout)

    monkeypatch.setattr(ai_client, "embed", embed)
    total = len(tasks.transcript_versions(pg))
    assert index_all(pg, tasks) == total - 1
    state = pg.get(TranscriptAiState, world.beta_mf.id)
    assert state.index_failures == 1 and "HTTP 500" in state.index_error
    assert state.index_retry_after > datetime.now(timezone.utc)
    # Waiting, then tried again and waiting longer; healed once it works.
    assert index_all(pg, tasks) == 0 and state.index_failures == 1
    state.index_retry_after = datetime.now(timezone.utc)
    pg.commit()
    assert index_all(pg, tasks) == 0 and state.index_failures == 2
    monkeypatch.setattr(ai_client, "embed", real)
    state.index_retry_after = datetime.now(timezone.utc)
    pg.commit()
    assert index_all(pg, tasks) == 1 and state.index_error is None


def _search(api, world, user, **params):
    r = api.as_(user).get(f"/projects/{world.A.id}/snippet/search", params=params)
    assert r.status_code == 200, r.text
    return all_items(r.json())


def test_search_finds_the_meaning_below_the_words(pg, world, ai, tasks, api):
    index_all(pg, tasks)
    # "lava" is said nowhere. The volcano passage is, in Beta.wav.
    found = _search(api, world, world.viewer, q="lava")
    assert found and {i["match"] for i in found} == {"meaning"}
    assert {i["asset_name"] for i in found} == {"Beta.wav"}
    assert all(i["speaker"]["name"] == "Ben" for i in found)

    # "volcano" is said: the keyword hit comes first and is not repeated.
    found = _search(api, world, world.viewer, q="volcano")
    assert found[0]["match"] == "keyword"
    spans = [(i["asset_name"], i["start_ms"], i["end_ms"]) for i in found]
    assert not any(a[0] == b[0] and a[1] < b[2] and b[1] < a[2]
                   for n, a in enumerate(spans) for b in spans[n + 1:])


def test_voices_of_one_track_are_indexed_apart_and_stay_so_once_named(pg, world, ai, tasks):
    from apps.api.models.ai import TranscriptChunk

    first, second = world.alpha_segments[:2]
    first.speaker_id = second.speaker_id = None
    first.voice_index, second.voice_index = 0, 1
    second.track_index = first.track_index
    pg.commit()

    def texts():
        index_all(pg, tasks)
        rows = pg.query(TranscriptChunk).filter_by(media_file_id=first.media_file_id)
        return [c.text for c in rows]

    for text in (first.text_current, second.text_current):
        assert any(text in t for t in texts())
    assert not any(first.text_current in t and second.text_current in t for t in texts())
    # Naming both voices alike joins nothing: they stay two voices.
    first.speaker_id = second.speaker_id = world.ben.id
    pg.commit()
    assert not any(first.text_current in t and second.text_current in t for t in texts())


def test_an_ordinary_transcript_is_not_a_socialsnippet_result(pg, world, ai, tasks, api):
    from apps.api.models.snippet import SnippetJob, SnippetJobStatus

    index_all(pg, tasks)
    assert _search(api, world, world.viewer, q="lava")
    pg.query(SnippetJob).filter_by(media_file_id=world.beta_mf.id).delete()
    pg.add(SnippetJob(media_file_id=world.beta_mf.id, stage="general:persist",
                      status=SnippetJobStatus.done))
    pg.commit()
    assert _search(api, world, world.viewer, q="lava") == []


def test_a_stored_clip_is_shown_instead_of_the_passage_it_covers(pg, world, ai, tasks, api):
    index_all(pg, tasks)
    # SC is 3 s of a longer passage about ice: too little of it to stand in.
    assert [i["kind"] for i in _search(api, world, world.viewer, q="ice")] == ["moment"]

    world.SC.start_ms, world.SC.end_ms = 2000, 12_000
    pg.commit()
    found = _search(api, world, world.viewer, q="ice")
    assert [(i["id"], i["match"]) for i in found] == [(str(world.SC.id), "meaning")]
    # A filter that leaves the clip out does not let it back in as a moment.
    assert _search(api, world, world.viewer, q="ice", source="keyword") == []
    assert _search(api, world, world.viewer, q="ice", speaker_id=str(world.ben.id)) == []


def test_meaning_respects_hidden_files_and_the_project(pg, world, ai, tasks, api):
    from apps.api.models.snippet import SnippetHiddenAsset

    index_all(pg, tasks)
    pg.add(SnippetHiddenAsset(asset_id=world.beta.id, project_id=world.A.id))
    pg.commit()
    assert _search(api, world, world.viewer, q="lava") == []
    r = api.as_(world.outsider).get(f"/projects/{world.B.id}/snippet/search", params={"q": "ice"})
    assert all_items(r.json()) == []


def test_search_still_answers_when_the_ai_does_not(pg, world, ai, tasks, api):
    index_all(pg, tasks)
    ai.offline = True
    assert _search(api, world, world.viewer, q="lava") == []
    assert _search(api, world, world.viewer, q="volcano")


def _judgeable(db, world, directions=None):
    """Beta.wav gets a transcript with real candidate clips, and finished detection."""
    from apps.api.models.asset import TranscriptionStatus
    from apps.api.models.snippet import (
        SnippetJob, SnippetJobStatus, SnippetProjectSettings, TranscriptSegment, TranscriptWord,
    )

    db.query(TranscriptSegment).filter_by(media_file_id=world.beta_mf.id).delete()
    text = ("I remember the first winter in 1998 when the glacier broke and we lost everything we "
            "had built. Honestly I believe nobody understood how dangerous the ice really was for "
            "our little village back then.")
    for seq, start in enumerate((0, 40_000)):
        seg = TranscriptSegment(
            id=uuid.uuid4(), media_file_id=world.beta_mf.id, track_index=0, seq=seq,
            speaker_id=world.ben.id, start_ms=start, end_ms=start + 25_000, language="en",
            text_ai=text, text_current=text)
        db.add(seg)
        db.flush()
        for i, w in enumerate(words(start, text)):
            db.add(TranscriptWord(segment_id=seg.id, idx=i, **w))
    world.beta_mf.transcription_status = TranscriptionStatus.ready
    db.add(SnippetJob(media_file_id=world.beta_mf.id, stage="detect",
                      status=SnippetJobStatus.done, finished_at=datetime.now(timezone.utc)))
    row = db.get(SnippetProjectSettings, world.A.id)
    row.ai_judge, row.clip_directions = True, directions
    db.commit()


def _judge(db, tasks, budget=60):
    return tasks.judge_pending(db, tasks.transcript_versions(db), budget)


def _beta_clips(db, world):
    from apps.api.models.snippet import Snippet
    return db.query(Snippet).filter_by(media_file_id=world.beta_mf.id).order_by(Snippet.start_ms).all()


def test_ai_and_keyword_picks_stand_side_by_side(pg, world, ai, tasks):
    from apps.api.models.snippet import Snippet, SnippetStatus
    from apps.api.tasks.transcribe_tasks import run_detect_for_media_file

    _judgeable(pg, world)
    keyword = Snippet(media_file_id=world.beta_mf.id, start_ms=41_000, end_ms=60_000,
                      title="Keyword pick", source="keyword")
    old_ai = Snippet(media_file_id=world.beta_mf.id, start_ms=70_000, end_ms=75_000,
                     title="Old AI pick", source="llm", generator="local-ai:old")
    # No generator: kept, and in the way of new suggestions like any import.
    imported = Snippet(media_file_id=world.beta_mf.id, start_ms=80_000, end_ms=85_000,
                       title="Imported", source="llm")
    pg.add_all([keyword, old_ai, imported])
    pg.commit()

    def of(kind):
        return [c for c in _beta_clips(pg, world) if c.source == kind]

    assert _judge(pg, tasks) == 1
    ours = [c for c in of("llm") if (c.generator or "").startswith("local-ai:")]
    # The AI's own earlier pick is gone; its new one overlaps the keyword pick.
    assert [(c.start_ms, c.title, c.reason, c.quality_score, c.speaker_id) for c in ours] == [
        (40_000, "AI title", "A clear point.", 0.8, world.ben.id)]
    assert [c.title for c in of("keyword") if c.status == SnippetStatus.suggested] == ["Keyword pick"]
    assert "Imported" in [c.title for c in of("llm")]

    # Detecting again replaces the keyword suggestions only, and suggests the
    # span the AI also picked.
    run_detect_for_media_file(pg, world.beta_mf.id)
    assert [c.id for c in of("llm") if c.generator] == [c.id for c in ours]
    again = [c.start_ms for c in of("keyword") if c.status == SnippetStatus.suggested]
    assert again == [40_000]

    # An approved AI pick is a decision: no keyword twin beside it any more.
    pg.get(Snippet, ours[0].id).status = SnippetStatus.approved
    pg.commit()
    run_detect_for_media_file(pg, world.beta_mf.id)
    assert [c for c in of("keyword") if c.status == SnippetStatus.suggested] == []


def test_a_replaced_transcript_takes_the_old_ai_picks_with_it(pg, world, ai, tasks):
    from apps.api.models.snippet import (
        Snippet, SnippetProjectSettings, SnippetStatus, TranscriptSegment,
    )
    from apps.api.tasks.transcribe_tasks import run_detect_for_media_file

    _judgeable(pg, world)
    _judge(pg, tasks)
    approved = Snippet(media_file_id=world.beta_mf.id, start_ms=80_000, end_ms=85_000,
                       source="llm", generator="local-ai:x", status=SnippetStatus.approved)
    pg.add(approved)
    pg.get(SnippetProjectSettings, world.A.id).ai_judge = False
    pg.commit()

    def ai_picks():
        return [c for c in _beta_clips(pg, world) if c.source == "llm"]

    # Switched off, same transcript (a speaker was named): the picks stay.
    run_detect_for_media_file(pg, world.beta_mf.id)
    assert len(ai_picks()) == 2
    # A new transcript. (Later by hand: one test transaction has one now().)
    pg.query(TranscriptSegment).filter_by(media_file_id=world.beta_mf.id).update(
        {"created_at": datetime.now(timezone.utc) + timedelta(hours=1)})
    pg.commit()
    run_detect_for_media_file(pg, world.beta_mf.id)
    assert [c.id for c in ai_picks()] == [approved.id]


def test_nothing_is_judged_twice(pg, world, ai, tasks):
    from apps.api.models.snippet import SnippetJob, SnippetProjectSettings

    _judgeable(pg, world)
    _judge(pg, tasks)
    asked = ai.calls["chat"]
    # One question: both candidates say the same words.
    assert asked == 1 and _judge(pg, tasks) == 0

    # Naming a speaker runs detection again: same clips, no new questions.
    job = pg.query(SnippetJob).filter_by(media_file_id=world.beta_mf.id, stage="detect").one()
    job.finished_at = datetime.now(timezone.utc) + timedelta(seconds=5)
    pg.commit()
    assert _judge(pg, tasks) == 1 and ai.calls["chat"] == asked

    # New directions are a new question.
    pg.get(SnippetProjectSettings, world.A.id).clip_directions = "Only jokes"
    pg.commit()
    assert _judge(pg, tasks) == 1 and ai.calls["chat"] == asked * 2


def test_judging_stops_and_resumes(pg, world, ai, tasks):
    from apps.api.models.ai import TranscriptAiState

    _judgeable(pg, world)
    assert _judge(pg, tasks, budget=-1) == 0 and ai.calls["chat"] == 0
    ai.offline = True
    assert _judge(pg, tasks) == 0
    state = pg.get(TranscriptAiState, world.beta_mf.id)
    assert state is None or state.failures == 0  # not the file's fault
    ai.offline = False
    assert _judge(pg, tasks) == 1


def test_a_file_hidden_while_the_model_reads_keeps_its_clips(pg, world, ai, tasks, monkeypatch):
    from apps.api.models.snippet import SnippetHiddenAsset

    _judgeable(pg, world)
    before = [c.id for c in _beta_clips(pg, world)]
    real = ai_client.chat_json

    def hide_meanwhile(*args, **kwargs):
        pg.add(SnippetHiddenAsset(asset_id=world.beta.id, project_id=world.A.id))
        pg.commit()
        return real(*args, **kwargs)

    monkeypatch.setattr(ai_client, "chat_json", hide_meanwhile)
    _judge(pg, tasks)
    assert [c.id for c in _beta_clips(pg, world)] == before


def test_a_file_the_model_chokes_on_backs_off(pg, world, ai, tasks, monkeypatch):
    from apps.api.models.ai import TranscriptAiState

    _judgeable(pg, world)

    def slow(*a, **k):
        raise AIUnavailable("ReadTimeout")

    monkeypatch.setattr(ai_client, "chat_json", slow)
    _judge(pg, tasks)
    state = pg.get(TranscriptAiState, world.beta_mf.id)
    assert state.failures == 1 and state.retry_after > datetime.now(timezone.utc)
    assert "ReadTimeout" in state.error


def test_off_by_default_and_never_for_a_hidden_file(pg, world, ai, tasks):
    from apps.api.models.snippet import SnippetHiddenAsset, SnippetProjectSettings

    _judgeable(pg, world)
    pg.add(SnippetHiddenAsset(asset_id=world.beta.id, project_id=world.A.id))
    pg.commit()
    assert tasks.judge_targets(pg, world.A.id) == []
    pg.query(SnippetHiddenAsset).delete()
    pg.commit()
    assert [t[0] for t in tasks.judge_targets(pg, world.A.id)] == [world.beta_mf.id]
    pg.get(SnippetProjectSettings, world.A.id).ai_judge = False
    pg.commit()
    assert tasks.judge_targets(pg, world.A.id) == []


def test_settings_and_status(pg, world, ai, tasks, api):
    url = f"/projects/{world.A.id}/snippet"
    r = api.as_(world.owner).patch(f"{url}/settings",
                                   json={"ai_judge": True, "clip_directions": "  Funny ones "})
    assert r.status_code == 200
    assert r.json()["ai_judge"] is True and r.json()["clip_directions"] == "Funny ones"
    assert r.json()["ai_available"] is True
    # Untouched by a later change of something else.
    r = api.as_(world.owner).patch(f"{url}/settings", json={"export_aspect": "1:1"})
    assert r.json()["clip_directions"] == "Funny ones"
    too_long = {"clip_directions": "x" * (ai_judge.DIRECTIONS_MAX_CHARS + 1)}
    assert api.as_(world.owner).patch(f"{url}/settings", json=too_long).status_code == 422

    assert api.as_(world.editor).get(f"{url}/ai").status_code == 403
    _judgeable(pg, world)
    assert api.as_(world.owner).get(f"{url}/ai").json() == {
        "available": True, "transcripts": 2, "indexed": 0, "to_judge": 1, "judged": 0}
    index_all(pg, tasks)
    _judge(pg, tasks)
    assert api.as_(world.owner).get(f"{url}/ai").json() == {
        "available": True, "transcripts": 2, "indexed": 2, "to_judge": 1, "judged": 1}


def test_rank_texts_ranks_what_is_ready_and_queues_the_rest(pg, ai, monkeypatch):
    from apps.api import database

    monkeypatch.setattr(database, "SessionLocal", lambda: pg)
    monkeypatch.setattr(pg, "close", lambda: None)
    queued = []
    monkeypatch.setattr(ai_search, "warm_texts", queued.extend)
    items = [("a", "ice and snow"), ("b", "lava"), ("c", ""), ("d", "new text")]

    assert ai_search.remember_texts(pg, ["ice and snow", "lava", "lava"]) == 2
    ranked = ai_search.rank_texts("glacier", items)
    assert [i for i, _ in ranked] == ["a", "b"] and queued == ["new text"]
    assert ranked[0][1] > ai_search.MEANING_CUTOFF > ranked[1][1] >= 0
    ai.offline = True
    assert ai_search.rank_texts("glacier", items) is None


def test_the_answer_schema_asks_for_the_reason_first():
    """The grammar follows this order; a score given before its reason is a guess."""
    assert list(ai_judge.SCHEMA["properties"])[:2] == ["reason", "score"]
    json.dumps(ai_judge.SCHEMA)


def _make_ordinary(db, mf):
    from apps.api.models.snippet import SnippetJob, SnippetJobStatus

    db.query(SnippetJob).filter_by(media_file_id=mf.id).delete()
    db.add(SnippetJob(media_file_id=mf.id, stage="general:persist", status=SnippetJobStatus.done))
    db.commit()


def _other(api, world, user, project=None, **params):
    r = api.as_(user).get(f"/projects/{(project or world.A).id}/snippet/search/other", params=params)
    assert r.status_code == 200, r.text
    return r.json()["items"]


def test_other_files_are_listed_apart_by_words_and_by_meaning(pg, world, ai, tasks, api):
    index_all(pg, tasks)
    # Still SocialSnippet's own file: not one of the others.
    assert _other(api, world, world.viewer, q="volcano") == []
    _make_ordinary(pg, world.beta_mf)

    said = _other(api, world, world.viewer, q="volcano")
    assert [(i["asset_name"], i["match"]) for i in said][0] == ("Beta.wav", "keyword")
    meant = _other(api, world, world.viewer, q="lava")
    assert meant and {(i["asset_name"], i["match"]) for i in meant} == {("Beta.wav", "meaning")}
    assert _search(api, world, world.viewer, q="volcano") == []
    # A clip filter has nothing to match on an ordinary file.
    assert _other(api, world, world.viewer, q="volcano", source="keyword") == []

    ai.offline = True
    assert _other(api, world, world.viewer, q="volcano")
    assert _other(api, world, world.viewer, q="lava") == []


def test_other_files_stay_inside_the_project_and_its_newest_version(pg, world, ai, tasks, api):
    from apps.api.models.asset import AssetVersion, ProcessingStatus

    _make_ordinary(pg, world.beta_mf)
    r = api.as_(world.outsider).get(
        f"/projects/{world.A.id}/snippet/search/other", params={"q": "volcano"})
    assert r.status_code == 404
    assert _other(api, world, world.outsider, project=world.B, q="volcano") == []

    old = pg.get(AssetVersion, world.beta_mf.version_id)
    pg.add(AssetVersion(asset_id=old.asset_id, version_number=old.version_number + 1,
                        processing_status=ProcessingStatus.ready, created_by=old.created_by))
    pg.commit()
    assert _other(api, world, world.viewer, q="volcano") == []
