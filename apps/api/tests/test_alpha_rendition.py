"""Transparent video (ProRes 4444 with alpha and friends) gets a second,
"stacked matte" HLS ladder the web player can composite over a background.

Covers:
  * alpha detection from ffprobe's pix_fmt, including the formats that were
    reported as "No" before (gbrap*, ya8/ya16);
  * the ladder command, and -- with real ffmpeg -- that it produces a frame
    whose bottom half is the source's alpha;
  * transcode() runs it only for an alpha source, records it in
    technical_metadata, and never fails the transcode over it;
  * the API turns that record into a stream URL, and nothing else does.
"""
import json
import shutil
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

from packages.transcoder.base import TranscodeJob, parse_ffprobe_metadata  # noqa: E402
from packages.transcoder import ffmpeg_transcoder as ft  # noqa: E402
from packages.transcoder.ffmpeg_transcoder import (  # noqa: E402
    ALPHA_MASTER_PATH,
    FFmpegTranscoder,
    alpha_ladder_cmd,
)

HAVE_FFMPEG = shutil.which("ffmpeg") is not None
needs_ffmpeg = pytest.mark.skipif(not HAVE_FFMPEG, reason="needs real ffmpeg")

LADDER = ["1080p", "720p", "360p"]


# ── detection ──────────────────────────────────────────────────────────────

@pytest.mark.parametrize("pix_fmt,expected", [
    ("yuva444p12le", True),   # ProRes 4444 with alpha
    ("yuv444p12le", False),   # ProRes 4444 without
    ("rgba", True),
    ("rgba64be", True),
    ("gbrap10le", True),
    ("gbrp10le", False),
    ("ya8", True),
    ("ya16be", True),
    ("gray", False),
    ("gray16le", False),
    ("yuv420p", False),
])
def test_alpha_detection(pix_fmt, expected):
    probe = {"streams": [{"codec_type": "video", "pix_fmt": pix_fmt}], "format": {}}
    assert parse_ffprobe_metadata(probe)["alpha_channel"] is expected


# ── the command ────────────────────────────────────────────────────────────

def test_alpha_ladder_maps_audio_only_when_there_is_audio(tmp_path):
    with_audio = alpha_ladder_cmd("in.mov", LADDER, tmp_path, has_audio=True)
    silent = alpha_ladder_cmd("in.mov", LADDER, tmp_path, has_audio=False)
    assert with_audio.count("a:0") == 3
    assert "a:0" not in silent
    assert with_audio[with_audio.index("-var_stream_map") + 1] == "v:0,a:0 v:1,a:1 v:2,a:2"
    assert silent[silent.index("-var_stream_map") + 1] == "v:0 v:1 v:2"


def test_alpha_ladder_stacks_colour_over_matte(tmp_path):
    cmd = alpha_ladder_cmd("in.mov", LADDER, tmp_path, has_audio=False)
    fc = cmd[cmd.index("-filter_complex") + 1]
    assert fc.count("alphaextract") == 3
    assert fc.count("vstack=inputs=2") == 3
    # 1080p stacked is 1920x2160, past level 4.1's frame-size limit.
    assert "5.1" in cmd and "4.1" not in cmd
    assert cmd.count("yuv420p") >= 3


@needs_ffmpeg
def test_real_ffmpeg_puts_the_alpha_in_the_bottom_half(tmp_path):
    src = tmp_path / "src.mov"
    # Left edge fully transparent, right edge opaque, linear in between.
    subprocess.run([
        "ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i",
        "color=c=red:s=320x180:d=1,format=rgba,"
        "geq=r=255:g=0:b=0:a='255*X/W'",
        "-c:v", "prores_ks", "-profile:v", "4444",
        "-pix_fmt", "yuva444p10le", str(src),
    ], check=True)
    out = tmp_path / "hls"
    out.mkdir()
    proc = subprocess.run(
        alpha_ladder_cmd(str(src), ["720p", "360p"], out, has_audio=False),
        capture_output=True, text=True,
    )
    assert proc.returncode == 0, proc.stderr[-800:]
    # The master's contents are not asserted: ffmpeg 6.1 writes an empty
    # master for a video-only var_stream_map (the normal ladder's own
    # real-ffmpeg test fails the same way on 6.1); production runs 7.1.
    assert (out / "master.m3u8").exists()
    assert (out / "0" / "playlist.m3u8").exists()
    seg = out / "1" / "seg_000.ts"
    probe = json.loads(subprocess.run(
        ["ffprobe", "-v", "quiet", "-print_format", "json", "-show_streams", str(seg)],
        capture_output=True, text=True, check=True,
    ).stdout)["streams"][0]
    assert (probe["width"], probe["height"]) == (640, 720)
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(seg), "-frames:v", "1",
         "-f", "rawvideo", "-pix_fmt", "gray", "-"],
        capture_output=True, check=True,
    ).stdout
    w = 640
    def px(x, y):
        return raw[y * w + x]
    # Bottom half is the matte: dark on the left, light on the right.
    assert px(4, 540) < 20
    assert px(635, 540) > 235
    assert 100 < px(320, 540) < 155


# ── transcode() ────────────────────────────────────────────────────────────

class _FakeS3:
    def __init__(self):
        self.uploaded = []

    def generate_presigned_url(self, op, Params, ExpiresIn):  # noqa: N803
        return "https://s3/raw/x.mov?X-Amz-Signature=abc"

    def download_file(self, bucket, key, path, **kw):
        raise RuntimeError("no exiftool source in tests")

    def upload_file(self, path, bucket, key, ExtraArgs=None, **kw):  # noqa: N803
        self.uploaded.append(key)


def _probe(pix_fmt):
    return json.dumps({
        "streams": [{"codec_type": "video", "codec_name": "prores", "width": 1920,
                     "height": 1080, "duration": "4", "r_frame_rate": "25/1",
                     "pix_fmt": pix_fmt}],
        "format": {"duration": "4"},
    })


def _run(monkeypatch, pix_fmt, *, alpha_fails=False):
    cmds = []

    def fake_ffmpeg(cmd, dur, cb, timeout, **kw):
        cmds.append(list(cmd))
        fc = cmd[cmd.index("-filter_complex") + 1]
        if "alphaextract" in fc and alpha_fails:
            raise ft.FFmpegError("boom")
        # Write what the muxer would, so there is something to upload.
        playlist = Path(cmd[-4].replace("%v", "0"))
        playlist.parent.mkdir(parents=True, exist_ok=True)
        playlist.write_text("#EXTM3U")
        (playlist.parent.parent / "master.m3u8").write_text("#EXTM3U")

    monkeypatch.setattr(
        FFmpegTranscoder, "_run_ffmpeg_with_progress", staticmethod(fake_ffmpeg),
    )

    def fake_run(cmd, **kw):
        if cmd[0] == "ffprobe":
            return subprocess.CompletedProcess(cmd, 0, _probe(pix_fmt), "")
        Path(cmd[-1].replace("%04d", "0001")).write_bytes(b"\xff\xd8jpeg")
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr(ft.subprocess, "run", fake_run)
    s3 = _FakeS3()
    job = TranscodeJob(media_id="m", version_id="v", input_s3_key="raw/x.mov",
                       output_s3_prefix="processed/p/a/v", qualities=LADDER)
    result = ft.asyncio.run(FFmpegTranscoder(s3, "b", "http://s3").transcode(job))
    return result, cmds, s3.uploaded


def test_an_alpha_source_gets_the_transparency_ladder(monkeypatch):
    result, cmds, uploaded = _run(monkeypatch, "yuva444p12le")
    assert result.success
    assert len(cmds) == 2
    assert "alphaextract" not in cmds[0][cmds[0].index("-filter_complex") + 1]
    assert "alphaextract" in cmds[1][cmds[1].index("-filter_complex") + 1]
    assert result.technical_metadata["alpha_rendition"] == ALPHA_MASTER_PATH
    assert "processed/p/a/v/alpha/master.m3u8" in uploaded


def test_an_opaque_source_is_transcoded_exactly_once(monkeypatch):
    result, cmds, uploaded = _run(monkeypatch, "yuv422p10le")
    assert result.success
    assert len(cmds) == 1
    assert "alpha_rendition" not in result.technical_metadata
    assert not any("/alpha/" in k for k in uploaded)


def test_a_failed_transparency_ladder_does_not_fail_the_transcode(monkeypatch):
    result, cmds, uploaded = _run(monkeypatch, "yuva444p12le", alpha_fails=True)
    assert result.success
    assert result.technical_metadata["alpha_channel"] is True
    assert "alpha_rendition" not in result.technical_metadata
    assert not any("/alpha/" in k for k in uploaded)


# ── the API side ───────────────────────────────────────────────────────────

def _mf(tm, processed="processed/p/a/v"):
    return SimpleNamespace(s3_key_processed=processed, technical_metadata=tm)


def test_stream_url_only_when_the_rendition_was_recorded():
    from apps.api.routers.hls_proxy import _verify_hls_token, alpha_stream_url_for

    url = alpha_stream_url_for(_mf({"alpha_channel": True, "alpha_rendition": ALPHA_MASTER_PATH}))
    assert url.startswith("/stream/hls/alpha/master.m3u8?token=")
    # Same prefix scope as the main ladder's token: grants nothing new.
    assert _verify_hls_token(url.split("token=")[1]) == "processed/p/a/v"

    # Alpha in the file, but transcoded before the rendition existed.
    assert alpha_stream_url_for(_mf({"alpha_channel": True})) is None
    assert alpha_stream_url_for(_mf(None)) is None
    assert alpha_stream_url_for(_mf({"alpha_rendition": ALPHA_MASTER_PATH}, processed=None)) is None
    assert alpha_stream_url_for(None) is None


@pytest.mark.parametrize("bad", ["../other/master.m3u8", "/abs/master.m3u8", "alpha/seg.ts", 7])
def test_stream_url_refuses_anything_odd_in_the_record(bad):
    from apps.api.routers.hls_proxy import alpha_stream_url_for

    assert alpha_stream_url_for(_mf({"alpha_rendition": bad})) is None
