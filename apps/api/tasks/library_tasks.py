"""Clip library rendering, deletion and the sweep of rendered cuts.

On the `transcoding` queue for the reason snippet_export_tasks.py gives, and
routed in both forms in celery_app.py. The rules are in services/library.py.
"""

import logging
import os
import subprocess
import tempfile
import uuid
from datetime import datetime, timezone

from .celery_app import celery_app
from .lut_tasks import _presigned_input_url
from .snippet_export_tasks import _run_ffmpeg
from ..config import settings
from ..database import SessionLocal
from ..models.asset import MediaFile
from ..models.library import LibraryClip, LibraryDownload
from ..services import library, s3_service, snippet_export
from ..services.purge_service import _delete_prefix

logger = logging.getLogger(__name__)


def _update(db, model, row_id, **values):
    values["updated_at"] = datetime.now(timezone.utc)
    db.query(model).filter(model.id == row_id).update(values, synchronize_session=False)
    db.commit()


def _render(cmd, output, clip_ms, on_progress=lambda _f: None):
    code, stderr = _run_ffmpeg(cmd, clip_ms, on_progress, snippet_export.render_timeout_seconds(clip_ms))
    if code != 0 or not os.path.exists(output) or os.path.getsize(output) == 0:
        raise RuntimeError(snippet_export.short_error(stderr, code))


def _upload(path, key, content_type):
    s3_service.get_s3_client().upload_file(
        path, settings.s3_bucket, key, ExtraArgs={"ContentType": content_type},
    )


def _thumbnail(video, at_ms, output) -> bool:
    """A still from the clip itself. Best effort: a clip without one is fine."""
    try:
        done = subprocess.run(
            ["ffmpeg", "-hide_banner", "-nostdin", "-y", "-loglevel", "error",
             "-ss", f"{at_ms / 1000:.3f}", "-i", video, "-frames:v", "1",
             "-vf", "scale='min(960,iw)':-2", "-q:v", "4", output],
            capture_output=True, timeout=60,
        )
        return done.returncode == 0 and os.path.exists(output) and os.path.getsize(output) > 0
    except (OSError, subprocess.SubprocessError):
        return False


@celery_app.task(name="render_library_clip", bind=True, max_retries=0)
def render_library_clip(self, clip_id: str):
    """Copy a saved clip's range into its own file, with a thumbnail."""
    db = SessionLocal()
    cid = uuid.UUID(str(clip_id))
    try:
        clip = db.query(LibraryClip).filter(LibraryClip.id == cid).first()
        if clip is None or clip.status != "rendering":
            return
        media_file = (
            db.query(MediaFile).filter(MediaFile.id == clip.media_file_id).first()
            if clip.media_file_id else None
        )
        if media_file is None:
            _update(db, LibraryClip, cid, status="failed", error="The source file no longer exists.")
            return
        start, end = clip.source_start_ms, clip.source_end_ms
        tracks = library.speaking_tracks(db, media_file.id, start, end)
        picture = snippet_export.choose_input(media_file).s3_key
        # The proxy carries the first audio track only.
        sound = picture if tracks == [0] else media_file.s3_key_raw
        prefix = library.clip_prefix(clip)
        thumb_at = clip.in_ms + (clip.out_ms - clip.in_ms) // 3
        with tempfile.TemporaryDirectory(prefix=f"library_{cid}_") as work:
            video, still = os.path.join(work, "clip.mp4"), os.path.join(work, "thumb.jpg")
            _render(
                library.master_command(_presigned_input_url(picture), _presigned_input_url(sound),
                                       tracks, start, end, video),
                video, end - start,
            )
            # Named by range: a slow render of an old trim cannot overwrite a newer one.
            video_key, thumb_name = prefix + f"clip_{start}_{end}.mp4", f"thumb_{start}_{end}.jpg"
            _upload(video, video_key, "video/mp4")
            thumb_key = None
            if _thumbnail(video, thumb_at, still):
                thumb_key = prefix + thumb_name
                _upload(still, thumb_key, "image/jpeg")
            values = dict(status="ready", error=None, s3_key=video_key, thumb_key=thumb_key,
                          size_bytes=os.path.getsize(video), updated_at=datetime.now(timezone.utc))
            # Only if the clip was not trimmed again meanwhile.
            db.query(LibraryClip).filter(
                LibraryClip.id == cid, LibraryClip.source_start_ms == start,
                LibraryClip.source_end_ms == end,
            ).update(values, synchronize_session=False)
            db.commit()
        # Deleted while it rendered: the row's own cleanup ran too early.
        if db.query(LibraryClip.id).filter(LibraryClip.id == cid).first() is None:
            _delete_prefix(prefix)
    except Exception as exc:  # noqa: BLE001 — every failure ends as a failed row
        logger.exception("Library clip %s failed", clip_id)
        db.rollback()
        _update(db, LibraryClip, cid, status="failed", error=str(exc)[:300] or "Saving the clip failed.")
    finally:
        db.close()


@celery_app.task(name="render_library_download", bind=True, max_retries=0)
def render_library_download(self, download_id: str):
    """Render one cut of a saved clip, from the saved file, never the source."""
    db = SessionLocal()
    did = uuid.UUID(str(download_id))
    try:
        row = db.query(LibraryDownload).filter(LibraryDownload.id == did).first()
        if row is None or row.status not in ("queued", "running"):
            return
        clip = db.query(LibraryClip).filter(LibraryClip.id == row.clip_id).first()
        if clip is None or not clip.s3_key:
            _update(db, LibraryDownload, did, status="failed", error="The clip is no longer there.")
            return
        _update(db, LibraryDownload, did, status="running", progress=0.0)
        prefix = library.clip_prefix(clip)
        key = f"{prefix}downloads/{did}.mp4"
        with tempfile.TemporaryDirectory(prefix=f"librarycut_{did}_") as work:
            output = os.path.join(work, "cut.mp4")
            _render(
                library.cut_command(_presigned_input_url(clip.s3_key), row.start_ms, row.end_ms,
                                    row.aspect, output),
                output, row.end_ms - row.start_ms,
                lambda f: _update(db, LibraryDownload, did, progress=f),
            )
            _upload(output, key, "video/mp4")
        _update(db, LibraryDownload, did, status="done", progress=1.0, s3_key=key, error=None)
        if db.query(LibraryDownload.id).filter(LibraryDownload.id == did).first() is None:
            _delete_prefix(prefix)
    except Exception as exc:  # noqa: BLE001
        logger.exception("Library download %s failed", download_id)
        db.rollback()
        _update(db, LibraryDownload, did, status="failed", progress=0.0, s3_key=None,
                error=str(exc)[:300] or "The download failed.")
    finally:
        db.close()


@celery_app.task(name="delete_library_objects")
def delete_library_objects(prefix: str) -> int:
    """Remove one deleted clip's files, and refuse anything wider."""
    if not library.is_clip_prefix(prefix):
        logger.error("Refusing to delete %r: not one saved clip's folder", prefix)
        return 0
    return _delete_prefix(prefix)


#: Copies one sweep starts, so a backlog does not crowd out transcodes.
TICK_BATCH = 10


@celery_app.task(name="sync_library_ticks")
def sync_library_ticks() -> dict:
    """Bring ticked clips that are not in the library yet into it."""
    db = SessionLocal()
    made = 0
    try:
        for snippet_id in library.unsynced_ticks(db):
            try:
                for clip in library.sync_ticked(db, snippet_id):
                    render_library_clip.delay(str(clip.id))
                    made += 1
            except Exception:  # noqa: BLE001 — one bad clip must not stop the rest
                db.rollback()
                logger.warning("Could not add ticked clip %s", snippet_id, exc_info=True)
            if made >= TICK_BATCH:
                break
        return {"added": made}
    finally:
        db.close()


@celery_app.task(name="sweep_library_downloads")
def sweep_library_downloads() -> dict:
    """Drop rendered cuts nobody asked for in DOWNLOAD_KEEP. Clips stay."""
    db = SessionLocal()
    try:
        cutoff = datetime.now(timezone.utc) - library.DOWNLOAD_KEEP
        swept = 0
        for row in db.query(LibraryDownload).filter(LibraryDownload.updated_at < cutoff).all():
            try:
                if row.s3_key:
                    s3_service.delete_object(row.s3_key)
                db.delete(row)
                db.commit()
                swept += 1
            except Exception:
                db.rollback()
                logger.warning("Sweep could not drop library download %s", row.id, exc_info=True)
        return {"dropped": swept}
    finally:
        db.close()
