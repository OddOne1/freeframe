"""Is this server a satellite? (docs/server-sync.md)

A satellite is a travelling server paired with a primary. It exists to take
in footage and back it up, so features that only matter on the main server
are switched off there. Today that is SocialSnippet: its transcription
worker and clip editing are not wanted on a small production box, and the
primary transcribes everything it receives anyway.

Its own tiny module so the snippet code can ask without importing the
whole sync client.
"""
from sqlalchemy.orm import Session


def is_satellite(db: Session) -> bool:
    from ..models.sync import SyncPeer, SyncPeerRole, SyncPeerStatus

    from sqlalchemy import func

    n = (
        db.query(func.count(SyncPeer.id))
        .filter(SyncPeer.role == SyncPeerRole.primary, SyncPeer.status == SyncPeerStatus.active)
        .scalar()
    )
    # Only a real count counts: anything else (a test double) is "not paired".
    return isinstance(n, int) and n > 0


SHARING_OFF_MESSAGE = (
    "Sharing is switched off on a satellite server. Share from the primary "
    "once the files are backed up."
)


def refuse_sharing_on_satellite(db: Session) -> None:
    """Mathias (2026-12-18): no direct sharing from satellites. A satellite
    is a travelling ingest box; links into it would die the moment it is
    unplugged, and it is not hardened as a public-facing server."""
    from fastapi import HTTPException

    if is_satellite(db):
        raise HTTPException(
            status_code=409,
            detail={"code": "sharing_off_on_satellite", "message": SHARING_OFF_MESSAGE},
        )
