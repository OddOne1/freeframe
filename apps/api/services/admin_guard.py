"""The instance must never be left without an admin who can sign in."""
import uuid

from fastapi import HTTPException, status
from sqlalchemy.orm import Session

from ..models.user import User, UserGlobalRole, UserStatus


def lock_admins_for_change(db: Session, actor: User, removed_id: uuid.UUID | None = None) -> None:
    """Call before changing anyone's role or ability to sign in.

    Locks the admin rows until the caller commits, so two admins removing each
    other at the same moment are handled one after the other: the second one
    finds it is no longer an admin and is refused.

    ``removed_id`` is the account about to stop being a usable admin (demoted,
    deactivated or deleted). Pass None when nothing is taken away.
    """
    admins = (
        db.query(User.id, User.status)
        .filter(
            User.role == UserGlobalRole.superadmin,
            User.deleted_at.is_(None),
            User.status != UserStatus.deactivated,
        )
        .order_by(User.id)  # same lock order everywhere, so no deadlock
        .with_for_update()
        .all()
    )
    if actor.id not in {a.id for a in admins}:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Admin access required")
    if removed_id is None:
        return
    # A pending invite cannot sign in yet, so it does not count as the admin
    # left behind. The actor is signed in, so they always count.
    if not any(
        a.id != removed_id and (a.id == actor.id or a.status == UserStatus.active)
        for a in admins
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Cannot remove the only remaining admin",
        )
