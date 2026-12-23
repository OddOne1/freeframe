"""Who said what: the decisions, without a model, S3 or a database.

services/diarizer.py answers "at these times voice A speaks, at these times
voice B" for one audio track. This module turns that into speakers of a FILE:

1. `label_words`     each transcribed word gets the voice speaking over it;
2. `match_voices`    voices of different tracks (and of different stretches
                     of a long track) that are the same person become one;
3. `split_segments`  a transcript segment in which the speaker changes is
                     cut there, so one segment is always one person.

Segments and words have the shape services/snippet_transcribe.py documents.
A voice is a number within one file, counted from 0 in order of first
appearance. It says "the same person as over there", never who that is: a
person gives it a name, and the name lives on `transcript_segments.speaker_id`.

Voice fingerprints (embeddings) exist only in memory while a file is being
processed. They are biometric data and are deliberately never stored.
"""

from __future__ import annotations

import math
from typing import Callable, Optional

#: Two voices at least this alike (cosine) are one person. Measured with the
#: shipped CAM++ model on four conversations (10 people): halves of the same
#: person scored 0.51-0.92, different people at most 0.52. Set above the
#: overlap on purpose: a person split in two is fixed by giving both the
#: same name, two people merged into one cannot be told apart again.
SAME_VOICE = 0.55

#: The same question for two voices the model separated within one stretch of
#: audio. It already judged them different, so more is asked to overrule it.
SAME_VOICE_WITHIN = 0.62

#: A voice with less speech than this in the whole file is too short to
#: judge; it joins the most similar voice of its track, if there is one.
MIN_VOICE_SECONDS = 1.5
SHORT_VOICE_FLOOR = 0.25

#: A word no turn covers goes to the nearest turn within this distance.
NEAREST_TURN_SECONDS = 1.0

_SENTENCE_END = (".", "?", "!", "…")


# ── Words to voices ──────────────────────────────────────────────────────────


def _voice_at(turns: list[dict], start: float, end: float):
    """The voice speaking most of [start, end), else the nearest one, else None."""
    overlap: dict = {}
    nearest, distance = None, NEAREST_TURN_SECONDS
    for turn in turns:
        shared = min(end, turn["end"]) - max(start, turn["start"])
        if shared > 0:
            overlap[turn["voice"]] = overlap.get(turn["voice"], 0.0) + shared
        elif -shared < distance:
            nearest, distance = turn["voice"], -shared
    if overlap:
        return max(sorted(overlap), key=lambda v: overlap[v])
    return nearest


def _ends_sentence(word: dict) -> bool:
    return str(word.get("word") or "").rstrip("\"'”“»«) ").endswith(_SENTENCE_END)


def _smooth(words: list[dict], voices: list) -> list:
    """Undo changes of speaker that are timing noise.

    The model's turn edges and Whisper's word edges disagree by a few tenths
    of a second, which shows up as one word on the wrong side of a change.

    * One word between two stretches of the same voice, in the middle of a
      sentence, belongs to that voice. ("Ja." with its own full stop stays.)
    * A change one word before or after the end of a sentence moves to it.
    """
    out = list(voices)
    for i in range(1, len(out) - 1):
        if out[i] != out[i - 1] and out[i - 1] == out[i + 1]:
            if not (_ends_sentence(words[i]) and _ends_sentence(words[i - 1])):
                out[i] = out[i - 1]
    i = 1
    while i < len(out):
        if out[i] != out[i - 1] and not _ends_sentence(words[i - 1]):
            if _ends_sentence(words[i]) and (i + 1 == len(out) or out[i + 1] == out[i]):
                # "...dann ich | mal. Und wie": the sentence ends one word later.
                if i + 1 < len(out):
                    out[i] = out[i - 1]
                    i += 1
            elif i >= 2 and _ends_sentence(words[i - 2]) and out[i - 2] == out[i - 1]:
                # "...so. Und | wie war das": it ended one word earlier.
                out[i - 1] = out[i]
        i += 1
    return out


def label_words(segments: list[dict], turns: list[dict]) -> list[dict]:
    """The segments again, every word (or wordless segment) with a "voice".

    A word far from every turn takes the voice of the word before it, or of
    the first labelled word after it. With no turns at all: None throughout.
    """
    turns = sorted(turns, key=lambda t: t["start"])
    out = [dict(seg, words=[dict(w) for w in seg.get("words") or []]) for seg in segments]
    items = []   # every word, or the segment itself when it has none
    for seg in out:
        items.extend(seg["words"] or [seg])

    voices = []
    first = 0
    for item in items:
        start, end = float(item["start"]), float(item["end"])
        # Turns are sorted by start; those long over are never looked at again.
        while first < len(turns) and turns[first]["end"] < start - 30:
            first += 1
        near = []
        for turn in turns[first:]:
            if turn["start"] > end + NEAREST_TURN_SECONDS:
                break
            near.append(turn)
        voices.append(_voice_at(near, start, end))
    known = next((v for v in voices if v is not None), None)
    for i, voice in enumerate(voices):
        if voice is None:
            voices[i] = known
        else:
            known = voice
    for item, voice in zip(items, _smooth(items, voices)):
        item["voice"] = voice
    return out


def speech_by_voice(labelled: list[dict]) -> dict:
    """{voice: [(start, end), ...]} of the labelled words, in seconds."""
    out: dict = {}
    for seg in labelled:
        for item in seg.get("words") or [seg]:
            if item.get("voice") is not None:
                out.setdefault(item["voice"], []).append((float(item["start"]), float(item["end"])))
    return out


# ── The same person in several places ────────────────────────────────────────


def _cosine(a, b) -> float:
    dot = math.fsum(x * y for x, y in zip(a, b))
    norm = math.sqrt(math.fsum(x * x for x in a) * math.fsum(y * y for y in b))
    return dot / norm if norm > 0 else 0.0


def match_voices(voices: list[dict], apart: Callable[[object, object], bool] = None) -> dict:
    """Group voices that are one person: {key: group number}.

    Each voice is ``{"key", "track", "stretch", "seconds", "embedding"}``;
    `stretch` tells apart independently analysed pieces of one track, and
    `embedding` is None when there was too little speech for one.
    `apart(key_a, key_b)` True forbids a pair, whatever it sounds like: two
    tracks a person named differently are two people.

    The most similar pair is joined first and the joined voice is compared
    again as a whole, until no pair is similar enough.
    """
    groups = [
        {"keys": [v["key"]], "where": {(v["track"], v["stretch"])}, "tracks": {v["track"]},
         "seconds": float(v["seconds"]), "embedding": v["embedding"]}
        for v in voices
    ]

    def _forbidden(a, b) -> bool:
        return apart is not None and any(apart(x, y) for x in a["keys"] for y in b["keys"])

    def _join(i: int, j: int) -> None:
        a, b = groups[i], groups[j]
        if a["embedding"] is None or b["embedding"] is None:
            embedding = a["embedding"] if b["embedding"] is None else b["embedding"]
        else:
            total = (a["seconds"] + b["seconds"]) or 1.0
            embedding = [(x * a["seconds"] + y * b["seconds"]) / total
                         for x, y in zip(a["embedding"], b["embedding"])]
        groups[i] = {"keys": a["keys"] + b["keys"], "where": a["where"] | b["where"],
                     "tracks": a["tracks"] | b["tracks"],
                     "seconds": a["seconds"] + b["seconds"], "embedding": embedding}
        del groups[j]

    while True:
        best = None
        for i, a in enumerate(groups):
            for j in range(i + 1, len(groups)):
                b = groups[j]
                if a["embedding"] is None or b["embedding"] is None or _forbidden(a, b):
                    continue
                alike = _cosine(a["embedding"], b["embedding"])
                needed = SAME_VOICE_WITHIN if a["where"] & b["where"] else SAME_VOICE
                if alike >= needed and (best is None or alike > best[0]):
                    best = (alike, i, j)
        if best is None:
            break
        _join(best[1], best[2])

    # What is left over and too short to stand on its own.
    for short in sorted((g for g in groups if g["seconds"] < MIN_VOICE_SECONDS),
                        key=lambda g: g["seconds"]):
        options = [
            (_cosine(short["embedding"], g["embedding"]), g) for g in groups
            if g is not short and g["seconds"] >= MIN_VOICE_SECONDS
            and g["tracks"] & short["tracks"] and not _forbidden(g, short)
            and g["embedding"] is not None and short["embedding"] is not None
        ]
        if options:
            alike, target = max(options, key=lambda o: o[0])
            if alike >= SHORT_VOICE_FLOOR:
                _join(next(i for i, g in enumerate(groups) if g is target),
                      next(i for i, g in enumerate(groups) if g is short))

    return {key: n for n, g in enumerate(groups) for key in g["keys"]}


# ── Segments ─────────────────────────────────────────────────────────────────


def split_segments(labelled: list[dict], voice_of: Callable[[object], Optional[int]]) -> list[dict]:
    """One segment per speaker: cut wherever the voice changes inside one.

    `voice_of` maps the track's own voice to the file's. An uncut segment
    keeps its text and times exactly; a cut one is rebuilt from its words.
    """
    out = []
    for seg in labelled:
        words = seg.get("words") or []
        if not words:
            out.append({**seg, "voice": voice_of(seg.get("voice"))})
            continue
        runs: list = []
        for word in words:
            voice = voice_of(word.get("voice"))
            clean = {k: v for k, v in word.items() if k != "voice"}
            if runs and runs[-1][0] == voice:
                runs[-1][1].append(clean)
            else:
                runs.append((voice, [clean]))
        base = {k: v for k, v in seg.items() if k != "voice"}
        if len(runs) == 1:
            out.append({**base, "words": runs[0][1], "voice": runs[0][0]})
            continue
        for voice, run in runs:
            text = "".join(str(w.get("word") or "") for w in run).strip()
            if text:
                out.append({**base, "start": float(run[0]["start"]),
                            "end": max(float(run[-1]["end"]), float(run[0]["start"])),
                            "text": text, "words": run, "voice": voice})
    return out


def number_by_appearance(tracks: dict) -> dict:
    """Renumber the voices of {track: [segment]} 0, 1, 2... by who speaks first."""
    order: dict = {}
    spoken = sorted(
        (float(s["start"]), int(t), s["voice"])
        for t, segments in tracks.items() for s in segments if s.get("voice") is not None
    )
    for _start, _track, voice in spoken:
        order.setdefault(voice, len(order))
    return {
        t: [dict(s, voice=order.get(s.get("voice"))) for s in segments]
        for t, segments in tracks.items()
    }


def main_voice(segments: list[dict]) -> Optional[int]:
    """The voice that speaks longest in these segments, or None.

    On a track a person has named ("this microphone is Anna"), this is Anna;
    anybody else heard on it is a voice of their own.
    """
    totals: dict = {}
    for s in segments:
        if s.get("voice") is not None:
            totals[s["voice"]] = totals.get(s["voice"], 0.0) + float(s["end"]) - float(s["start"])
    return min(totals, key=lambda v: (-totals[v], v)) if totals else None


def voice_label(voice: Optional[int]) -> Optional[str]:
    """What an unnamed voice is called."""
    return None if voice is None else f"Speaker {voice + 1}"
