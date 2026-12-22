"""Who said what: the rules in services/speaker_voices.py, and the two that
keep one person's words from appearing twice (services/snippet_transcribe.py).

Pure functions over plain data; no model. How well the shipped models tell
people apart is not something a unit test can say -- the thresholds' comments
give the measurements.
"""
import math

import pytest

from apps.api.services.snippet_transcribe import (
    drop_repeated_words, gate_words_by_track, is_same_signal, select_general_tracks,
)
from apps.api.services.speaker_voices import (
    SAME_VOICE, label_words, main_voice, match_voices, number_by_appearance, split_segments,
)


def words(text, start=0.0, step=0.5):
    return [{"start": start + i * step, "end": start + i * step + 0.4, "word": " " + w,
             "probability": 0.9} for i, w in enumerate(text.split())]


def seg(text, start=0.0, step=0.5):
    ws = words(text, start, step)
    return {"start": ws[0]["start"], "end": ws[-1]["end"], "text": text, "words": ws}


def turn(start, end, voice):
    return {"start": start, "end": end, "voice": voice}


def said(segments, turns):
    """[(voice, text)] after labelling and cutting."""
    return [(s["voice"], s["text"]) for s in split_segments(label_words(segments, turns), lambda v: v)]


# ── words and segments ───────────────────────────────────────────────────


def test_a_segment_is_cut_where_the_speaker_changes():
    one = seg("Wie war das? Es war sehr gut.")          # change at 1.5 s
    assert said([one], [turn(0, 1.45, "a"), turn(1.5, 4, "b")]) == [
        ("a", "Wie war das?"), ("b", "Es war sehr gut."),
    ]


def test_an_uncut_segment_keeps_its_own_text_and_times():
    one = {**seg("Hallo zusammen"), "text": "Hallo  zusammen", "start": 0.0, "end": 9.0}
    out = split_segments(label_words([one], [turn(0, 5, "a")]), lambda v: v)
    assert [(s["text"], s["start"], s["end"], s["voice"]) for s in out] == [
        ("Hallo  zusammen", 0.0, 9.0, "a"),
    ]
    assert "voice" not in out[0]["words"][0], "words are stored as they came"


@pytest.mark.parametrize("edge", [0.9, 1.9], ids=["one word early", "one word late"])
def test_a_change_beside_a_sentence_end_moves_to_it(edge):
    one = seg("Wie war das? Es war sehr gut.")
    assert said([one], [turn(0, edge, "a"), turn(edge, 4, "b")]) == [
        ("a", "Wie war das?"), ("b", "Es war sehr gut."),
    ]


def test_one_stray_word_inside_a_sentence_is_noise_but_an_answer_is_not():
    stray = seg("das ist wirklich sehr gut.")
    turns = [turn(0, 0.95, "a"), turn(0.96, 1.45, "b"), turn(1.46, 9, "a")]
    assert said([stray], turns) == [("a", "das ist wirklich sehr gut.")]
    answer = seg("Kommst du? Ja. Sehr gut dann.")
    assert said([answer], turns) == [("a", "Kommst du?"), ("b", "Ja."), ("a", "Sehr gut dann.")]


def test_words_outside_every_turn_and_no_turns_at_all():
    far = [seg("Hallo du", 0.0), seg("noch was", 60.0)]
    assert [v for v, _ in said(far, [turn(0, 1, "a")])] == ["a", "a"]
    assert [v for v, _ in said(far, [])] == [None, None]


def test_a_segment_without_word_times_gets_one_voice():
    bare = {"start": 0.0, "end": 4.0, "text": "Hallo", "words": []}
    assert said([bare], [turn(0, 1, "a"), turn(1, 4, "b")]) == [("b", "Hallo")]


def test_voices_are_numbered_by_who_speaks_first_across_tracks():
    out = number_by_appearance({
        0: [{"start": 5.0, "voice": 7}, {"start": 9.0, "voice": None}],
        1: [{"start": 1.0, "voice": 3}, {"start": 6.0, "voice": 7}],
    })
    assert [s["voice"] for s in out[0]] == [1, None]
    assert [s["voice"] for s in out[1]] == [0, 1]


def test_the_main_voice_is_the_one_heard_longest():
    assert main_voice([{"voice": 0, "start": 0, "end": 2}, {"voice": 1, "start": 2, "end": 9},
                       {"voice": 0, "start": 9, "end": 10}]) == 1
    assert main_voice([{"voice": None, "start": 0, "end": 2}]) is None


# ── the same person in several places ────────────────────────────────────


def at(degrees):
    return [math.cos(math.radians(degrees)), math.sin(math.radians(degrees))]


ALIKE = math.degrees(math.acos(SAME_VOICE)) - 5
DIFFERENT = math.degrees(math.acos(SAME_VOICE)) + 5


def voice(key, track, degrees, seconds=30.0, stretch=0):
    return {"key": key, "track": track, "stretch": stretch, "seconds": seconds,
            "embedding": None if degrees is None else at(degrees)}


def groups(*voices, **kw):
    out: dict = {}
    for key, n in match_voices(list(voices), **kw).items():
        out.setdefault(n, set()).add(key)
    return sorted(map(sorted, out.values()))


def test_one_person_on_two_tracks_is_one_voice_and_two_people_are_two():
    assert groups(voice("a", 0, 0), voice("b", 1, ALIKE)) == [["a", "b"]]
    assert groups(voice("a", 0, 0), voice("b", 1, DIFFERENT)) == [["a"], ["b"]]


def test_the_stretches_of_a_long_track_are_matched_up():
    assert groups(voice("a1", 0, 0), voice("b1", 0, 90), voice("a2", 0, 10, stretch=1),
                  voice("b2", 0, 95, stretch=1)) == [["a1", "a2"], ["b1", "b2"]]


def test_tracks_named_as_different_people_are_never_joined():
    assert groups(voice("a", 0, 0), voice("b", 1, 1), apart=lambda x, y: True) == [["a"], ["b"]]


def test_a_voice_too_short_to_judge_joins_the_closest_on_its_own_track():
    short = voice("s", 0, 65, seconds=0.9)
    assert groups(voice("a", 0, 0), voice("b", 0, 140), short) == [["a", "s"], ["b"]]
    # Another microphone's voice is not a candidate, and without a
    # fingerprint there is nothing to go by.
    assert groups(voice("a", 1, 0), short) == [["a"], ["s"]]
    assert groups(voice("a", 0, 0), voice("s", 0, None, seconds=0.3)) == [["a"], ["s"]]


# ── one person's words, once ─────────────────────────────────────────────


def test_a_copy_at_another_gain_is_the_same_signal_and_another_microphone_is_not():
    loud = [0.02 + 0.1 * abs(math.sin(i / 3)) for i in range(100)]
    assert is_same_signal(loud, [v / 4 for v in loud])
    other = [v * (0.3 if i // 10 % 2 else 0.8) for i, v in enumerate(loud)]
    assert not is_same_signal(loud, other)
    assert not is_same_signal([0.0] * 100, [0.0] * 100), "silence is no evidence"


def test_a_word_two_microphones_heard_equally_well_is_kept_once():
    tracks = {0: [seg("Guten Tag zusammen.")], 1: [seg("guten Tag zusammen", 0.1)]}
    rms = {0: [0.10] * 30, 1: [0.12] * 30}
    out = drop_repeated_words(tracks, rms, 0.5)
    assert out[0] == [] and [s["text"] for s in out[1]] == ["guten Tag zusammen"]
    # Different words at the same time are two people talking.
    both = {0: [seg("Guten Tag zusammen.")], 1: [seg("Ja hallo auch")]}
    assert drop_repeated_words(both, rms, 0.5) == both


def test_a_short_question_in_front_of_a_long_answer_survives_the_gate():
    """Whisper put both people in one segment on both tracks. The question is
    a third of the words, and it is on nobody else's track."""
    text = "Was ist das denn? Das ist eine lange Antwort mit sehr vielen Worten darin."
    question, total = 4, len(text.split())
    frames = total * 5
    a = [0.2 if i < question * 5 else 0.02 for i in range(frames)]
    b = [0.02 if i < question * 5 else 0.2 for i in range(frames)]
    out = gate_words_by_track({0: [seg(text)], 1: [seg(text)]}, {0: a, 1: b}, 6.0, 0.5)
    assert [s["text"] for s in out[0]] == ["Was ist das denn?"]
    assert out[1][0]["text"].startswith("Das ist eine lange")


def stream(index, channels=1, language=None):
    return {"audio_index": index, "channels": channels, "language": language}


def test_a_dubbed_file_uses_one_language_and_microphones_all_count():
    dubbed = [stream(0, 2, "deu"), stream(1, 2, "eng")]
    assert select_general_tracks(dubbed, [])[0] == [0]
    assert select_general_tracks(dubbed, [1])[0] == [1], "a person's choice wins"
    assert select_general_tracks([stream(0, 1, "deu"), stream(1, 1, "und")], [])[0] == [0, 1]


def test_a_stereo_track_beside_a_mono_one_is_read_on_an_ordinary_file():
    for channels in (2, 6):
        streams = [stream(0, channels), stream(1, 1)]
        assert select_general_tracks(streams, [])[0] == [0, 1]
