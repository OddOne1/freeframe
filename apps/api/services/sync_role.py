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

    return (
        db.query(SyncPeer.id)
        .filter(SyncPeer.role == SyncPeerRole.primary, SyncPeer.status == SyncPeerStatus.active)
        .first()
        is not None
    )
