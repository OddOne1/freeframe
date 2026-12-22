"""Speakers in GET /assets/{id}/transcript, naming a voice, and adding speakers
to an older transcript. World, databases and client: test_snippet_api.py's.
"""
from types import SimpleNamespace

import pytest

from .test_snippet_api import all_items, api, db, pg, pg_engine, world  # noqa: F401  -- fixtures


def give_voices(s, world):
    """Alpha.mov's track 0: Anna (voice 0), then somebody unnamed (voice 1)
    from the third segment on; track 1 is voice 1 again."""
    from apps.api.models.asset import TranscriptionStatus
    for i, seg in enumerate(world.alpha_segments):
        seg.voice_index = 0 if i < 2 else 1
        if i >= 2:
            seg.speaker_id = None
    world.alpha_track1[0].voice_index = 1
    world.alpha_mf.transcription_status = TranscriptionStatus.ready
    s.commit()


def transcript(api, user, asset):
    r = api.as_(user).get(f"/assets/{asset.id}/transcript")
    assert r.status_code == 200, r.text
    return r.json()


def name(api, user, asset, voice, value):
    return api.as_(user).put(f"/assets/{asset.id}/transcript/voices/{voice}", json={"name": value})


def test_the_transcript_says_who_speaks(db, world, api):
    give_voices(db, world)
    body = transcript(api, world.viewer, world.alpha)
    assert body["voices"] == [
        {"voice": 0, "name": "Anna Example", "label": "Anna Example"},
        {"voice": 1, "name": None, "label": "Speaker 2"},
    ]
    assert [(s["speaker"], s["start"]) for s in body["segments"]] == [
        ("Anna Example", 0.0), ("Anna Example", 3.0), ("Speaker 2", 6.0),
        ("Speaker 2", 9.0), ("Speaker 2", 11.0), ("Speaker 2", 20.0),
    ]
    assert body["known_speakers"] == [], "the roster is for those who can name a voice"
    assert transcript(api, world.editor, world.alpha)["known_speakers"] == [
        "Anna Example", "Ben", "Ghost",
    ]
    assert body["can_recognise_speakers"] is False


def test_naming_a_voice_names_it_everywhere_in_the_file(db, world, api):
    give_voices(db, world)
    r = name(api, world.editor, world.alpha, 1, "  Clara  Neu ")
    assert (r.status_code, r.json()) == (200, {"voice": 1, "name": "Clara Neu", "label": "Clara Neu"})
    body = transcript(api, world.editor, world.alpha)
    assert [s["speaker"] for s in body["segments"]] == ["Anna Example"] * 2 + ["Clara Neu"] * 4
    assert "Clara Neu" in body["known_speakers"]

    # An existing name in another case is that person: the two voices are one.
    assert name(api, world.editor, world.alpha, 1, "anna example").json()["name"] == "Anna Example"
    assert name(api, world.editor, world.alpha, 1, None).json() == {
        "voice": 1, "name": None, "label": "Speaker 2",
    }


def test_only_editors_name_voices_and_only_existing_ones(db, world, api):
    give_voices(db, world)
    for user, status in ((world.viewer, 403), (world.reviewer, 403), (world.outsider, 403)):
        assert name(api, user, world.alpha, 1, "X").status_code == status
    r = name(api, world.editor, world.alpha, 9, "Nobody Yet")
    assert r.status_code == 404
    assert "Nobody Yet" not in transcript(api, world.editor, world.alpha)["known_speakers"]
    assert name(api, world.editor, world.alpha, 1, "x" * 300).status_code == 422
    assert name(api, world.editor, world.gone, 0, "X").status_code == 404


def test_mapping_a_track_names_its_main_voice_only(db, world, api):
    give_voices(db, world)
    r = api.as_(world.editor).put(
        f"/media-files/{world.alpha_mf.id}/snippet/tracks/0/speaker",
        json={"speaker_id": str(world.ben.id)},
    )
    assert r.status_code == 200, r.text
    assert r.json()["segments_relabelled"] == 4
    speakers = [s["speaker"] for s in transcript(api, world.editor, world.alpha)["segments"]]
    assert speakers == ["Anna Example"] * 2 + ["Ben"] * 4, "the voice is Ben on track 1 too"


@pytest.fixture
def queue(monkeypatch):
    from apps.api.services import diarizer
    from apps.api.tasks import transcribe_tasks
    calls = []
    monkeypatch.setattr(diarizer, "unavailable_reason", lambda: None)
    monkeypatch.setattr(transcribe_tasks.transcribe_asset, "delay",
                        lambda *a: calls.append(a) or SimpleNamespace(id="task-1"))
    return calls


def test_an_older_transcript_can_be_given_speakers(db, world, api, queue):
    from apps.api.models.asset import TranscriptionStatus
    url = f"/assets/{world.alpha.id}/transcript/recognise-speakers"
    r = api.as_(world.editor).post(url)
    assert r.status_code == 409 and "no finished transcript" in r.json()["detail"]
    world.alpha_mf.transcription_status = TranscriptionStatus.ready
    db.commit()
    assert transcript(api, world.editor, world.alpha)["can_recognise_speakers"] is True
    assert api.as_(world.viewer).post(url).status_code == 403
    assert queue == []

    assert api.as_(world.editor).post(url).status_code == 202
    assert [a for a, _v in queue] == [str(world.alpha.id)]
    assert transcript(api, world.editor, world.alpha)["transcription_status"] == "processing"


def test_edited_or_finished_transcripts_are_not_run_again(db, world, api, queue):
    from apps.api.models.asset import TranscriptionStatus
    from apps.api.models.snippet import SegmentStatus
    world.alpha_mf.transcription_status = TranscriptionStatus.ready
    world.alpha_segments[0].status = SegmentStatus.edited
    db.commit()
    url = f"/assets/{world.alpha.id}/transcript/recognise-speakers"
    r = api.as_(world.editor).post(url)
    assert r.status_code == 409 and "edited" in r.json()["detail"]
    give_voices(db, world)
    assert api.as_(world.editor).post(url).status_code == 409
    assert queue == []


def test_ordinary_transcripts_are_not_search_moments(pg, world, api):
    from apps.api.models.snippet import SnippetJob, SnippetJobStatus
    url = f"/projects/{world.A.id}/snippet/search"
    assert all_items(api.as_(world.viewer).get(url, params={"q": "glacier"}).json())
    pg.add(SnippetJob(media_file_id=world.alpha_mf.id, stage="general:store",
                      status=SnippetJobStatus.done))
    pg.commit()
    assert all_items(api.as_(world.viewer).get(url, params={"q": "glacier"}).json()) == []


@pytest.mark.parametrize("state", ["processing", "failed"])
def test_the_old_transcript_is_readable_while_it_is_made_again(db, world, api, state):
    from apps.api.models.asset import TranscriptionStatus
    give_voices(db, world)
    world.alpha_mf.transcription_status = TranscriptionStatus(state)
    world.alpha_mf.s3_key_transcript = "t/transcript.json"
    world.alpha_mf.s3_key_captions = "t/captions.vtt"
    db.commit()
    body = transcript(api, world.viewer, world.alpha)
    assert body["transcription_status"] == state
    assert body["segments"] and body["captions_url"]
    assert body["can_recognise_speakers"] is False
