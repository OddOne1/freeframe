"""SocialSnippet transcription: the decisions, without Whisper, S3 or a database.

Everything here is a plain function over plain data, so it can be tested
without a model, a worker or a session. The orchestration that calls these
(downloads, ffmpeg, the model, snippet_jobs rows) lives in
tasks/transcribe_tasks.py.

Data shapes used throughout
---------------------------
An audio stream, as in ``MediaFile.technical_metadata["audio_streams"]``::

    {"stream_index": 1, "audio_index": 0, "codec": "aac", "channels": 1,
     "channel_layout": "mono", "sample_rate": 48000, "language": "deu",
     "title": "Lav A", "duration_seconds": 3601.2}

``audio_index`` is the ordinal among the file's AUDIO streams, what ffmpeg
calls ``0:a:N`` and what ``snippet_track_speakers.track_index`` stores.

A segment, as faster-whisper produces it with ``word_timestamps=True``
(times in seconds, absolute within the track)::

    {"start": 1.2, "end": 3.4, "text": " Hallo zusammen.",
     "words": [{"start": 1.2, "end": 1.6, "word": " Hallo", "probability": 0.98},
               ...]}

``track_words`` is ``{audio_index: [segment, ...]}``.
"""

from __future__ import annotations

import array
import math
import sys
import wave
from typing import Callable, Iterable, Optional

#: Whisper's own limit on the prompt is 224 tokens, half of which it reserves.
#: 200 characters stays well inside that for any script and leaves the
#: prompt short enough not to steer the model's style.
INITIAL_PROMPT_MAX_CHARS = 200

#: The level used for "no signal at all", so log10 never sees zero. -200 dBFS
#: is far below anything a 16-bit file can represent (about -96 dBFS).
_SILENCE_DB = -200.0


# ── Track selection ──────────────────────────────────────────────────────────


def _track_index_of(row) -> Optional[int]:
    """A mapped track as an int, from an int or anything with .track_index."""
    value = getattr(row, "track_index", row)
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def select_tracks(audio_streams, mapped_tracks) -> tuple[list[int], str]:
    """Which audio tracks (``audio_index`` values) to transcribe, and why.

    1. Mapped tracks (rows of snippet_track_speakers for this file, or their
       track indexes) win outright: exactly those, nothing else.
    2. One audio stream: that one.
    3. Several: a stereo stream (channels >= 2) is skipped when the others
       include mono streams. On a multitrack recording the stereo track is
       the fullmix of the mono lavaliers, and transcribing it would repeat
       every word under no speaker. If nothing is left, audio_index 0.
    4. No audio streams and no mapping: nothing (an empty list).
    """
    mapped = sorted({i for i in (_track_index_of(r) for r in (mapped_tracks or [])) if i is not None})
    if mapped:
        return mapped, f"mapped tracks {mapped}"

    streams = [s for s in (audio_streams or []) if isinstance(s, dict)]
    usable = [s for s in streams if _track_index_of(s.get("audio_index")) is not None]

    if not streams:
        return [], "no audio streams"
    if len(streams) == 1:
        if usable:
            idx = usable[0]["audio_index"]
            return [idx], f"single audio stream {idx}"
        return [0], "single audio stream without an index; using audio_index 0"

    def _channels(s) -> Optional[int]:
        c = s.get("channels")
        return c if isinstance(c, int) and not isinstance(c, bool) else None

    has_mono = any(_channels(s) == 1 for s in usable)
    stereo = [s for s in usable if (_channels(s) or 0) >= 2]
    if has_mono and stereo:
        kept = [s for s in usable if not ((_channels(s) or 0) >= 2)]
        skipped = sorted(s["audio_index"] for s in stereo)
        reason = f"{len(streams)} audio streams; skipped stereo fullmix {skipped}"
    else:
        kept = usable
        reason = f"{len(streams)} audio streams"

    indexes = sorted({s["audio_index"] for s in kept})
    if not indexes:
        return [0], f"{len(streams)} audio streams, none usable; using audio_index 0"
    return indexes, f"{reason}; using {indexes}"


def select_general_tracks(audio_streams, mapped_tracks) -> tuple[list[int], str]:
    """`select_tracks` for a file nobody laid out for transcription.

    Every audio track is read: nothing says that a stereo or 5.1 track beside
    a mono one is a mix of it, and the mono one may be silence or timecode.
    Copies are skipped (`is_same_signal`) and words heard twice are dropped
    (`drop_repeated_words`) once the audio has been looked at. A file whose
    tracks are tagged with different languages is one programme dubbed: the
    first track stands for all of them.
    """
    usable = [s for s in audio_streams or []
              if isinstance(s, dict) and _track_index_of(s.get("audio_index")) is not None]
    tracks = sorted({s["audio_index"] for s in usable})
    if len(tracks) < 2 or any(_track_index_of(r) is not None for r in (mapped_tracks or [])):
        return select_tracks(audio_streams, mapped_tracks)
    languages = {
        str(s.get("language")).lower() for s in usable if s.get("language")
    } - {"und", "zxx", "mis", "mul"}
    if len(languages) > 1:
        return tracks[:1], f"{len(tracks)} tracks in {len(languages)} languages; using {tracks[:1]}"
    return tracks, f"{len(tracks)} audio streams; using {tracks}"


def audio_streams_from_ffprobe(payload) -> list[dict]:
    """``ffprobe -show_streams -of json`` output -> the audio_streams shape.

    Used when a file's technical_metadata has no ``audio_streams`` key, so the
    pipeline can still choose tracks from the original it has downloaded.
    """
    out = []
    streams = (payload or {}).get("streams") if isinstance(payload, dict) else None
    for stream in streams or []:
        if not isinstance(stream, dict) or stream.get("codec_type") != "audio":
            continue
        tags = stream.get("tags") if isinstance(stream.get("tags"), dict) else {}

        def _num(value, cast):
            try:
                return cast(value)
            except (TypeError, ValueError):
                return None

        out.append({
            "stream_index": _num(stream.get("index"), int),
            "audio_index": len(out),
            "codec": stream.get("codec_name"),
            "channels": _num(stream.get("channels"), int),
            "channel_layout": stream.get("channel_layout"),
            "sample_rate": _num(stream.get("sample_rate"), int),
            "language": tags.get("language"),
            "title": tags.get("title"),
            "duration_seconds": _num(stream.get("duration"), float),
        })
    return out


# ── Prompt ───────────────────────────────────────────────────────────────────


def build_initial_prompt(speaker_names: Iterable[str], max_chars: int = INITIAL_PROMPT_MAX_CHARS) -> str:
    """The project's speaker names as a Whisper ``initial_prompt``.

    The names are what Whisper is likeliest to misspell (proper nouns), and
    seeing them in the prompt is the one cheap lever for that. Names are kept
    whole: a name that does not fit is left out rather than cut, because
    half a surname would teach the model the wrong spelling. Case-insensitive
    duplicates are dropped. Empty when there are no names.
    """
    seen = set()
    names = []
    for raw in speaker_names or []:
        name = " ".join(str(raw or "").split())
        if not name or name.lower() in seen:
            continue
        seen.add(name.lower())
        names.append(name)

    prompt = ""
    for name in names:
        candidate = f"{prompt}, {name}" if prompt else name
        # +1 for the closing full stop.
        if len(candidate) + 1 <= max_chars:
            prompt = candidate
    return f"{prompt}." if prompt else ""


# ── Levels ───────────────────────────────────────────────────────────────────


_TYPECODES = {1: "b", 2: "h", 4: "i"}


def rms_profile(wav_path: str, frame_ms: int = 100) -> list[float]:
    """RMS per ``frame_ms`` frame of a PCM WAV, as a fraction of full scale (0..1).

    Stdlib only (wave + array): numpy is not a declared dependency of the
    API image. Reads one frame at a time, so a two-hour track never sits in
    memory as a sample list. Multichannel files are measured over all
    channels together; the pipeline only feeds it the mono 16 kHz WAVs it
    extracts itself.
    """
    if frame_ms <= 0:
        raise ValueError("frame_ms must be positive")
    with wave.open(wav_path, "rb") as wav:
        width = wav.getsampwidth()
        rate = wav.getframerate()
        if width not in _TYPECODES and width != 3:
            raise ValueError(f"unsupported sample width {width} bytes")
        per_frame = max(1, int(round(rate * frame_ms / 1000)))
        full_scale = float(1 << (8 * width - 1))
        out = []
        while True:
            chunk = wav.readframes(per_frame)
            if not chunk:
                break
            samples = _decode(chunk, width)
            if not samples:
                break
            if width == 1:
                # 8-bit WAV is unsigned, centred on 128.
                samples = [s - 128 for s in samples]
            energy = math.fsum(s * s for s in samples) / len(samples)
            out.append(math.sqrt(energy) / full_scale)
        return out


def _decode(chunk: bytes, width: int):
    if width == 3:
        # 24-bit little-endian, sign-extended by hand.
        return [
            int.from_bytes(chunk[i:i + 3], "little", signed=True)
            for i in range(0, len(chunk) - len(chunk) % 3, 3)
        ]
    if width == 1:
        return list(chunk)
    samples = array.array(_TYPECODES[width])
    samples.frombytes(chunk[: len(chunk) - len(chunk) % width])
    if sys.byteorder == "big":
        samples.byteswap()  # WAV is little-endian
    return samples


def _to_db(rms: float) -> float:
    return 20.0 * math.log10(rms) if rms > 0 else _SILENCE_DB


# ── Speech or not ────────────────────────────────────────────────────────────

#: What a track without speech is marked with: the `error` column of its done
#: `transcribe:track{N}` row (a note there, not an error: the stage
#: succeeded), and the label the tracks list and `--list` append.
NO_SPEECH = "no speech"

#: The store stage's note, and the message of the completion event, when no
#: track of the file has speech at all.
NO_SPEECH_FOUND = "no speech found"

#: Below this level (dBFS, per RMS frame) a frame counts as silent. Quiet
#: speech on a distant or badly set microphone still reads around -45 dBFS
#: at 100 ms frames; room tone and preamp hiss sit far below. Set low on
#: purpose: a track wrongly called silent loses its words, while a silent
#: track wrongly called loud only costs a Whisper pass, whose own VAD then
#: finds nothing (see `is_whisper_no_speech_error`).
SPEECH_FLOOR_DBFS = -55.0

#: How much of the track has to be above the floor before Whisper is run.
SPEECH_MIN_SECONDS = 1.0


def has_speech_level(rms: list[float], frame_ms: int = 100,
                     floor_db: float = SPEECH_FLOOR_DBFS,
                     min_seconds: float = SPEECH_MIN_SECONDS) -> bool:
    """Could this track hold speech at all, judged by level alone?

    False only when less than `min_seconds` of the track is above
    `floor_db`: an unplugged input, a muted channel, digital silence. The
    cheap first check before a Whisper pass that costs about two thirds of
    the track's length; it never says a track HAS speech, only that it is
    worth asking Whisper.
    """
    if frame_ms <= 0:
        raise ValueError("frame_ms must be positive")
    floor = 10.0 ** (floor_db / 20.0)
    loud = sum(1 for v in rms or [] if v >= floor)
    return loud * frame_ms / 1000.0 >= min_seconds


#: The exact message of the error faster-whisper 1.0.3 raises from its
#: language detection when the VAD filter removed ALL of the audio: it takes
#: max() over the probabilities of zero segments. CPython 3.11's wording of
#: max() on an empty sequence, which is what the worker runs.
WHISPER_NO_SPEECH_MESSAGE = "max() arg is an empty sequence"


def is_whisper_no_speech_error(exc: BaseException) -> bool:
    """Is this faster-whisper saying "the VAD found no speech", and nothing else?

    Only a ValueError with exactly that message. Every other ValueError --
    and anything that merely mentions the words -- is a real failure.
    """
    return type(exc) is ValueError and str(exc) == WHISPER_NO_SPEECH_MESSAGE


def span_level_db(rms: list[float], start: float, end: float, frame_ms: int = 100) -> float:
    """Level in dBFS over [start, end) seconds: the RMS of the frames it touches.

    A span shorter than one frame still reads the frame it starts in. A span
    past the end of the profile reads as silence.
    """
    if not rms:
        return _SILENCE_DB
    first = max(0, int(math.floor(start * 1000 / frame_ms)))
    last = max(first + 1, int(math.ceil(end * 1000 / frame_ms)))
    frames = rms[first:last]
    if not frames:
        return _SILENCE_DB
    return _to_db(math.sqrt(math.fsum(v * v for v in frames) / len(frames)))


# ── Bleed gate ───────────────────────────────────────────────────────────────


def _join_words(words: list[dict]) -> str:
    # faster-whisper's words carry their own leading space.
    return "".join(str(w.get("word") or "") for w in words).strip()


#: Consecutive words that count as somebody speaking, not as strays.
KEEP_RUN_WORDS = 4


def _runs(wanted: list) -> list[list[int]]:
    """The stretches of consecutive True, as lists of indexes."""
    runs: list = []
    for i, k in enumerate(wanted):
        if k and i and wanted[i - 1]:
            runs[-1].append(i)
        elif k:
            runs.append([i])
    return runs


def _ends_sentence(word: dict) -> bool:
    return str(word.get("word") or "").rstrip().endswith((".", "?", "!", "…"))


def _keep_words(seg: dict, keep: Callable[[dict], bool], min_keep_ratio: float) -> Optional[dict]:
    """The segment with only the words `keep` wants, or None when too few are left.

    Under `min_keep_ratio` the survivors are normally stray words. But one
    Whisper segment can span two people ("...what is it? Yes, sure. It is a
    ..."), and the shorter part is real speech on this microphone: so a run
    of KEEP_RUN_WORDS, or a whole sentence, stays even then.
    """
    words = [w for w in (seg.get("words") or []) if isinstance(w, dict)]
    if not words:
        return dict(seg)
    wanted = [keep(w) for w in words]
    kept = [w for w, k in zip(words, wanted) if k]
    if len(kept) / len(words) < min_keep_ratio:
        kept = []
        for run in _runs(wanted):
            whole = (_ends_sentence(words[run[-1]])
                     and (run[0] == 0 or _ends_sentence(words[run[0] - 1])))
            if len(run) >= KEEP_RUN_WORDS or whole:
                kept.extend(words[i] for i in run)
    if not kept:
        return None
    new_seg = dict(seg)
    new_seg["words"] = [dict(w) for w in kept]
    if len(kept) != len(words):
        new_seg["text"] = _join_words(kept)
        new_seg["start"] = float(kept[0]["start"])
        new_seg["end"] = max(float(kept[-1]["end"]), new_seg["start"])
    return new_seg


def gate_words_by_track(
    track_words: dict,
    track_rms: dict,
    margin_db: float,
    min_keep_ratio: float,
    frame_ms: int = 100,
) -> dict:
    """Drop words a track only heard as bleed from another speaker's mic.

    With two or more tracks, a word on track T is kept only if T's level over
    the word's span is within ``margin_db`` of the loudest track over that
    same span. The speaker whose microphone it is will be the loudest; the
    others hear them several dB down. A segment is dropped when fewer than
    ``min_keep_ratio`` of its words survive and they are only strays (see
    `_keep_words`); a kept segment that lost words
    has its text rebuilt from the words that remain, and its start/end
    narrowed to them. A segment without word timings is gated as one word
    over its own span.

    With one track there is nothing to compare against and the input is
    returned unchanged. The input is never mutated.
    """
    if len(track_words) < 2:
        return track_words

    def _loudest(start: float, end: float) -> float:
        return max(
            (span_level_db(track_rms.get(t) or [], start, end, frame_ms) for t in track_words),
            default=_SILENCE_DB,
        )

    def _keep(track, start: float, end: float) -> bool:
        own = span_level_db(track_rms.get(track) or [], start, end, frame_ms)
        return own >= _loudest(start, end) - margin_db

    out = {}
    for track, segments in track_words.items():
        kept_segments = []
        for seg in segments or []:
            words = [w for w in (seg.get("words") or []) if isinstance(w, dict)]
            if not words:
                if _keep(track, float(seg["start"]), float(seg["end"])):
                    kept_segments.append(dict(seg))
                continue
            new_seg = _keep_words(
                seg, lambda w: _keep(track, float(w["start"]), float(w["end"])), min_keep_ratio,
            )
            if new_seg is not None:
                kept_segments.append(new_seg)
        out[track] = kept_segments
    return out


# ── The same speech twice ────────────────────────────────────────────────────

#: Frames both tracks are compared on: anything louder than this on either.
_COPY_FLOOR_DB = -50.0
#: How little the level difference may wander for two tracks to be one signal.
#: A copy at another gain differs by a constant; two microphones in one room
#: differ by several dB from word to word.
_COPY_MAX_SPREAD_DB = 0.5
_COPY_MIN_FRAMES = 10


def is_same_signal(rms: list[float], other: list[float]) -> bool:
    """Do two tracks carry one recording, apart from its gain? By level alone."""
    if abs(len(rms) - len(other)) > 5:
        return False
    differences = [
        _to_db(a) - _to_db(b) for a, b in zip(rms, other)
        if max(_to_db(a), _to_db(b)) > _COPY_FLOOR_DB
    ]
    if len(differences) < _COPY_MIN_FRAMES:
        return False
    mean = math.fsum(differences) / len(differences)
    spread = math.sqrt(math.fsum((d - mean) ** 2 for d in differences) / len(differences))
    return spread <= _COPY_MAX_SPREAD_DB


#: The same word on two tracks starts within this many seconds.
_REPEAT_SECONDS = 0.4


def _plain(word: dict) -> str:
    return "".join(c for c in str(word.get("word") or "").lower() if c.isalnum())


def drop_repeated_words(track_words: dict, track_rms: dict, min_keep_ratio: float,
                        frame_ms: int = 100) -> dict:
    """Keep a word heard on several tracks only where it is loudest.

    What the bleed gate leaves: two microphones about equally far from one
    person are within its margin, and both have the word. Same word, same
    moment, another track louder: gone here. Segments are kept, dropped and
    rebuilt as in `gate_words_by_track`; the input is never mutated.
    """
    if len(track_words) < 2:
        return track_words
    heard: dict = {}
    for track, segments in track_words.items():
        for seg in segments or []:
            for w in seg.get("words") or []:
                start = float(w["start"])
                level = span_level_db(track_rms.get(track) or [], start, float(w["end"]), frame_ms)
                heard.setdefault(_plain(w), []).append((start, track, level))

    def _louder_elsewhere(track, w) -> bool:
        start = float(w["start"])
        own = span_level_db(track_rms.get(track) or [], start, float(w["end"]), frame_ms)
        return bool(_plain(w)) and any(
            t != track and abs(s - start) <= _REPEAT_SECONDS and (-level, t) < (-own, track)
            for s, t, level in heard[_plain(w)]
        )

    return {
        track: [kept for seg in segments or []
                if (kept := _keep_words(seg, lambda w, t=track: not _louder_elsewhere(t, w),
                                        min_keep_ratio)) is not None]
        for track, segments in track_words.items()
    }


# ── Scope ────────────────────────────────────────────────────────────────────


def folder_in_scope(
    folder_id,
    source_folder_id,
    parent_of: Callable[[object], object],
    max_depth: int = 256,
) -> bool:
    """Is ``folder_id`` the source folder or one of its descendants?

    ``source_folder_id`` None means the whole project is in scope.
    ``parent_of(folder_id)`` returns the parent's id, or None at the root.
    The walk is bounded and remembers where it has been, so a corrupt
    parent cycle ends as "not in scope" instead of hanging the worker.
    """
    if source_folder_id is None:
        return True
    seen = set()
    current = folder_id
    for _ in range(max_depth):
        if current is None or current in seen:
            return False
        if current == source_folder_id:
            return True
        seen.add(current)
        current = parent_of(current)
    return False


# ── Output ───────────────────────────────────────────────────────────────────


def combined_segments(gated: dict) -> list[dict]:
    """Every track's segments in one list, ordered by time (then track).

    The shape transcript.json and captions.vtt have always had, so the
    existing transcript panel reads a multitrack file like any other:
    ``{"id", "start", "end", "text"}``, ids renumbered from 0, plus "voice"
    where the speakers stage gave the segment one.
    """
    flat = []
    for track, segments in gated.items():
        for seg in segments or []:
            text = (seg.get("text") or "").strip()
            if not text:
                continue
            flat.append((float(seg["start"]), int(track), float(seg["end"]), text, seg.get("voice")))
    flat.sort(key=lambda row: (row[0], row[1]))
    return [
        {"id": i, "start": start, "end": end, "text": text,
         **({} if voice is None else {"voice": voice})}
        for i, (start, _track, end, text, voice) in enumerate(flat)
    ]


def dominant_language(tracks: dict, gated: dict) -> tuple[Optional[str], Optional[float]]:
    """The language of the track with the most surviving words.

    ``tracks`` is ``{audio_index: {"language": ..., "language_probability": ...}}``.
    transcript.json and MediaFile.transcript_language hold one language; per
    segment the language is kept on transcript_segments.
    """
    best = None
    best_count = -1
    for track, segments in gated.items():
        count = sum(len(s.get("words") or []) or 1 for s in segments or [])
        if count > best_count:
            best, best_count = track, count
    if best is None:
        return None, None
    info = tracks.get(best) or {}
    return info.get("language"), info.get("language_probability")
