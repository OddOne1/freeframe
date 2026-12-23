"""Telling voices apart in one audio track. The only module that loads the models.

Runs on the CPU, on this server, with no network access: sherpa-onnx
(Apache-2.0) with two small models that the Docker image carries --

* pyannote segmentation 3.0 (MIT), which finds who-changes-when;
* 3D-Speaker CAM++ (Apache-2.0), which turns speech into a fingerprint that
  is alike for the same person whatever they say, in any language.

About 0.1 s per second of audio on two threads, against roughly 0.7 for the
Whisper pass before it. Fingerprints are returned to the caller, never
written anywhere (see services/speaker_voices.py).
"""

from __future__ import annotations

import logging
import os
import wave
from typing import Callable, Optional

from ..config import settings

logger = logging.getLogger(__name__)

SEGMENTATION_MODEL = "segmentation.onnx"
EMBEDDING_MODEL = "embedding.onnx"

SAMPLE_RATE = 16_000
#: A long recording is analysed in stretches and matched up afterwards: the
#: clustering inside sherpa-onnx compares every piece of speech with every
#: other, so its cost grows with the square of the length.
STRETCH_SECONDS = 30 * 60
#: Speech used for one fingerprint. More does not make it better.
EMBEDDING_SECONDS = 30.0
#: Below this a fingerprint is noise.
EMBEDDING_MIN_SECONDS = 0.8

_loaded = None


def model_paths() -> tuple[str, str]:
    root = settings.speaker_models_dir
    return os.path.join(root, SEGMENTATION_MODEL), os.path.join(root, EMBEDDING_MODEL)


def unavailable_reason() -> Optional[str]:
    """None when speaker recognition can run, else why not."""
    if not settings.speaker_recognition:
        return "SPEAKER_RECOGNITION is off"
    missing = [p for p in model_paths() if not os.path.isfile(p)]
    if missing:
        return f"model file(s) missing: {', '.join(missing)}"
    return None


def _models():
    """(diarizer, fingerprinter), loaded once per worker process (about 40 MB)."""
    global _loaded
    if _loaded is None:
        import sherpa_onnx as so

        segmentation, embedding = model_paths()
        threads = settings.speaker_recognition_threads
        embedding_config = so.SpeakerEmbeddingExtractorConfig(model=embedding, num_threads=threads)
        config = so.OfflineSpeakerDiarizationConfig(
            segmentation=so.OfflineSpeakerSegmentationModelConfig(
                pyannote=so.OfflineSpeakerSegmentationPyannoteModelConfig(model=segmentation),
                num_threads=threads,
            ),
            embedding=embedding_config,
            # -1: the number of people is not known beforehand.
            clustering=so.FastClusteringConfig(
                num_clusters=-1, threshold=settings.speaker_cluster_threshold,
            ),
            min_duration_on=0.3,
            min_duration_off=0.5,
        )
        if not config.validate():
            raise RuntimeError("The speaker recognition models could not be loaded.")
        logger.info("Loading speaker recognition models from %s", settings.speaker_models_dir)
        _loaded = (so.OfflineSpeakerDiarization(config), so.SpeakerEmbeddingExtractor(embedding_config))
    return _loaded


def _read(wav, start: float, end: float):
    """Mono 16 kHz PCM samples of [start, end) seconds as floats in -1..1."""
    import numpy as np

    first = min(wav.getnframes(), max(0, int(start * SAMPLE_RATE)))
    wav.setpos(first)
    frames = wav.readframes(max(0, int(end * SAMPLE_RATE) - first))
    return np.frombuffer(frames, dtype="<i2").astype("float32") / 32768.0


def _open(wav_path: str):
    wav = wave.open(wav_path, "rb")
    if (wav.getnchannels(), wav.getsampwidth(), wav.getframerate()) != (1, 2, SAMPLE_RATE):
        wav.close()
        raise ValueError("speaker recognition needs mono 16-bit 16 kHz audio")
    return wav


def find_turns(wav_path: str, progress: Callable[[float], None] = lambda _f: None) -> list[dict]:
    """``[{"start", "end", "voice"}]`` in seconds, by start.

    `voice` is ``(stretch, n)``: numbers from different stretches are not
    comparable, matching them is `speaker_voices.match_voices`' job.
    """
    diarizer, _ = _models()
    turns = []
    with _open(wav_path) as wav:
        length = wav.getnframes() / SAMPLE_RATE
        offset, stretch = 0.0, 0
        while offset < length:
            # A remainder under a minute is analysed with the stretch before it.
            end = offset + STRETCH_SECONDS
            if length - end < 60:
                end = length
            for turn in diarizer.process(_read(wav, offset, end)).sort_by_start_time():
                turns.append({"start": offset + turn.start, "end": offset + turn.end,
                              "voice": (stretch, turn.speaker)})
            progress(end / length)
            offset, stretch = end, stretch + 1
    return turns


def fingerprint(wav_path: str, spans: list[tuple]) -> Optional[list[float]]:
    """One voice's fingerprint from the spans (seconds) it speaks, or None."""
    import numpy as np

    _, extractor = _models()
    pieces, total = [], 0.0
    with _open(wav_path) as wav:
        for start, end in sorted(spans, key=lambda s: s[0] - s[1]):   # longest first
            if total >= EMBEDDING_SECONDS:
                break
            end = min(end, start + EMBEDDING_SECONDS - total)
            pieces.append(_read(wav, start, end))
            total += end - start
    if total < EMBEDDING_MIN_SECONDS:
        return None
    stream = extractor.create_stream()
    stream.accept_waveform(SAMPLE_RATE, np.concatenate(pieces))
    stream.input_finished()
    if not extractor.is_ready(stream):
        return None
    return [float(x) for x in extractor.compute(stream)]
