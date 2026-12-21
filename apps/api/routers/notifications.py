from fastapi import APIRouter, Depends, HTTPException, status, Query
from sqlalchemy.orm import Session
from ..database import get_db
from ..middleware.auth import get_current_user
from ..models.user import User
from ..models.asset import Asset
from ..models.activity import Notification, NotificationType
from ..models.comment import Comment
from ..models.project import Project, ProjectInvite, ProjectInviteStatus
from ..schemas.asset import NotificationResponse
import uuid

router = APIRouter(tags=["notifications"])


@router.get("/me/notifications", response_model=list[NotificationResponse], operation_id="get_my_notifications")
def list_notifications(
    unread_only: bool = Query(default=False),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    query = db.query(Notification).filter(Notification.user_id == current_user.id)
    if unread_only:
        query = query.filter(Notification.read == False)
    notifications = query.order_by(Notification.created_at.desc()).limit(50).all()

    # Enrich with asset name, actor name, comment preview
    results = []
    for n in notifications:
        asset_name = None
        actor_name = None
        comment_preview = None
        project_id = None

        project_name = None
        invite_id = None
        invite_status = None
        invite_role = None

        if n.asset_id:
            asset = db.query(Asset).filter(Asset.id == n.asset_id).first()
            if asset:
                asset_name = asset.name
                project_id = asset.project_id

        if n.project_id:
            project = db.query(Project).filter(
                Project.id == n.project_id, Project.deleted_at.is_(None)
            ).first()
            if project is None:
                # Project deleted since: nothing to open, so don't show it.
                continue
            if n.type == NotificationType.project_invite:
                invite = db.query(ProjectInvite).filter(ProjectInvite.id == n.invite_id).first() if n.invite_id else None
                if invite is None or invite.status == ProjectInviteStatus.revoked:
                    # Withdrawn: nothing left to accept, so don't show it.
                    continue
                invite_id = invite.id
                invite_status = invite.status.value
                invite_role = invite.role.value
                comment_preview = invite.message[:100] if invite.message else None
            project_id = project.id
            project_name = project.name

        if n.actor_id and actor_name is None:
            actor = db.query(User).filter(User.id == n.actor_id).first()
            if actor:
                actor_name = actor.name

        if n.comment_id:
            comment = db.query(Comment).filter(Comment.id == n.comment_id).first()
            if comment:
                comment_preview = comment.body[:100] if comment.body else None
                # Get actor from comment author
                if comment.author_id:
                    author = db.query(User).filter(User.id == comment.author_id).first()
                    if author:
                        actor_name = author.name

        results.append(NotificationResponse(
            id=n.id,
            type=n.type,
            asset_id=n.asset_id,
            comment_id=n.comment_id,
            read=n.read,
            created_at=n.created_at,
            asset_name=asset_name,
            actor_name=actor_name,
            comment_preview=comment_preview,
            project_id=project_id,
            project_name=project_name,
            invite_id=invite_id,
            invite_status=invite_status,
            invite_role=invite_role,
        ))

    return results


@router.post("/me/notifications/{notification_id}/read", status_code=status.HTTP_204_NO_CONTENT)
def mark_notification_read(
    notification_id: uuid.UUID,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    notification = db.query(Notification).filter(
        Notification.id == notification_id,
        Notification.user_id == current_user.id,
    ).first()
    if not notification:
        raise HTTPException(status_code=404, detail="Notification not found")
    notification.read = True
    db.commit()


@router.post("/me/notifications/read-all", status_code=status.HTTP_204_NO_CONTENT)
def mark_all_notifications_read(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    db.query(Notification).filter(
        Notification.user_id == current_user.id,
        Notification.read == False,
    ).update({"read": True})
    db.commit()
