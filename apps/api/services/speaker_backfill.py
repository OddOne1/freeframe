"""Which finished transcripts still lack speakers, and whether they can get them.

Shared by POST /assets/{id}/transcript/recognise-speakers and
scripts/recognise_speakers.py, so the button and the script agree.
"""
from __future__ import annotations

from ..models.asset import Asset, AssetType, MediaFile, TranscriptionStatus
from ..models.snippet import SegmentStatus, TranscriptSegment
from . import diarizer
from .snippet_admin import Candidate, latest_live_version


def candidate_for(db, asset, version, media_file) -> Candidate:
    """The file as a `snippet_admin.reprocess` candidate; `reason` says why not."""
    def _answer(enqueue: bool, reason: str) -> Candidate:
        return Candidate(str(asset.id), asset.name, str(version.id), str(media_file.id),
                         enqueue, reason)

    unavailable = diarizer.unavailable_reason()
    if unavailable:
        return _answer(False, f"Speaker recognition is not available: {unavailable}")
    if not asset.transcription_enabled:
        return _answer(False, "Transcription is turned off for this file")
    if media_file.transcription_status != TranscriptionStatus.ready:
        return _answer(False, "The file has no finished transcript")
    rows = db.query(TranscriptSegment.id).filter(TranscriptSegment.media_file_id == media_file.id)
    if rows.filter(TranscriptSegment.voice_index.isnot(None)).first() is not None:
        return _answer(False, "Speakers are already recognised")
    if rows.filter(TranscriptSegment.status != SegmentStatus.ai).first() is not None:
        return _answer(False, "A person has edited this transcript; it would be overwritten")
    return _answer(True, "queue")


def find_candidates(db, project_id=None) -> list:
    """Every live video and audio file (of one project, or all), newest version."""
    query = db.query(Asset).filter(
        Asset.deleted_at.is_(None), Asset.asset_type.in_([AssetType.video, AssetType.audio]),
    )
    if project_id is not None:
        query = query.filter(Asset.project_id == project_id)
    out = []
    for asset in query.order_by(Asset.project_id, Asset.name).all():
        version = latest_live_version(db, asset.id)
        media_file = (
            db.query(MediaFile).filter(MediaFile.version_id == version.id).first()
            if version is not None else None
        )
        if media_file is not None:
            out.append(candidate_for(db, asset, version, media_file))
    return out
