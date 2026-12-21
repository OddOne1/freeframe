"""Project invites: offered by a project's managers, answered by the invitee.

Adding someone to a project used to make them a member at once. It now
creates a pending ProjectInvite plus an in-app notification and an email;
the person becomes a member only when they accept (from the bell or the
invite page the email links to). A pending invite grants no access at all.
"""
import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.orm import Session

from ..config import settings
from ..database import get_db
from ..middleware.auth import get_current_user
from ..models.activity import Notification, NotificationType
from ..models.project import (
    Project, ProjectMember, ProjectRole, ProjectInvite, ProjectInviteStatus,
)
from ..models.user import User
from ..schemas.project import AddProjectMemberRequest, ProjectInviteResponse, ProjectMemberResponse
from ..tasks.celery_app import send_task_safe
from ..tasks.email_tasks import send_project_invite_email

router = APIRouter(tags=["project-invites"])


def _invite_response(db: Session, invite: ProjectInvite, *, with_user: bool = False) -> ProjectInviteResponse:
    project = db.query(Project).filter(Project.id == invite.project_id).first()
    inviter = db.query(User).filter(User.id == invite.invited_by).first() if invite.invited_by else None
    resp = ProjectInviteResponse(
        id=invite.id,
        project_id=invite.project_id,
        user_id=invite.user_id,
        role=invite.role,
        status=invite.status,
        message=invite.message,
        created_at=invite.created_at,
        responded_at=invite.responded_at,
        project_name=project.name if project else None,
        invited_by_name=inviter.name if inviter else None,
    )
    if with_user:
        invitee = db.query(User).filter(User.id == invite.user_id).first()
        if invitee:
            resp.user_name = invitee.name
            resp.user_email = invitee.email
            resp.user_avatar_url = invitee.avatar_url
    return resp


def create_project_invite(
    db: Session, project: Project, body: AddProjectMemberRequest, current_user: User,
) -> ProjectInvite:
    """Caller has already checked that current_user may manage members."""
    if body.role == ProjectRole.owner:
        raise HTTPException(status_code=400, detail="Use Transfer Ownership to make someone the project owner")
    invitee = db.query(User).filter(User.id == body.user_id, User.deleted_at.is_(None)).first()
    if not invitee:
        raise HTTPException(status_code=404, detail="User not found")
    if invitee.id == current_user.id:
        raise HTTPException(status_code=400, detail="You can't invite yourself")
    member = db.query(ProjectMember).filter(
        ProjectMember.project_id == project.id,
        ProjectMember.user_id == invitee.id,
        ProjectMember.deleted_at.is_(None),
    ).first()
    if member:
        raise HTTPException(status_code=400, detail="User already a project member")
    pending = db.query(ProjectInvite).filter(
        ProjectInvite.project_id == project.id,
        ProjectInvite.user_id == invitee.id,
        ProjectInvite.status == ProjectInviteStatus.pending,
    ).first()
    if pending:
        raise HTTPException(status_code=400, detail="User already has a pending invite")

    message = (body.message or "").strip() or None
    invite = ProjectInvite(
        id=uuid.uuid4(),
        project_id=project.id,
        user_id=invitee.id,
        role=body.role,
        invited_by=current_user.id,
        message=message,
        status=ProjectInviteStatus.pending,
    )
    db.add(invite)
    db.flush()
    # Not gated by notification preferences: there is no setting for it,
    # and an invite nobody sees can never be accepted.
    db.add(Notification(
        user_id=invitee.id,
        type=NotificationType.project_invite,
        project_id=project.id,
        actor_id=current_user.id,
        invite_id=invite.id,
    ))
    db.commit()
    db.refresh(invite)

    send_task_safe(
        send_project_invite_email,
        to_email=invitee.email,
        inviter_name=current_user.name or "Someone",
        project_name=project.name,
        invite_link=f"{settings.frontend_url}/project-invites/{invite.id}",
        role=body.role.value if body.role else None,
        message=message,
    )
    return invite


def _get_project_or_404(db: Session, project_id: uuid.UUID) -> Project:
    project = db.query(Project).filter(Project.id == project_id, Project.deleted_at.is_(None)).first()
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    return project


def _require_manager(db: Session, project_id: uuid.UUID, user: User) -> None:
    # Imported here: projects.py imports this module for create_project_invite.
    from .projects import _require_project_member_manager
    _require_project_member_manager(db, project_id, user)


# ── Project managers ──────────────────────────────────────────────────────

@router.post(
    "/projects/{project_id}/invites",
    response_model=ProjectInviteResponse,
    status_code=status.HTTP_201_CREATED,
)
def invite_to_project(
    project_id: uuid.UUID,
    body: AddProjectMemberRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    project = _get_project_or_404(db, project_id)
    _require_manager(db, project_id, current_user)
    invite = create_project_invite(db, project, body, current_user)
    return _invite_response(db, invite, with_user=True)


@router.get("/projects/{project_id}/invites", response_model=list[ProjectInviteResponse])
def list_project_invites(
    project_id: uuid.UUID,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Pending invites only; answered ones are the invitee's business."""
    _get_project_or_404(db, project_id)
    _require_manager(db, project_id, current_user)
    invites = db.query(ProjectInvite).filter(
        ProjectInvite.project_id == project_id,
        ProjectInvite.status == ProjectInviteStatus.pending,
    ).order_by(ProjectInvite.created_at.desc()).all()
    return [_invite_response(db, i, with_user=True) for i in invites]


@router.delete("/projects/{project_id}/invites/{invite_id}", status_code=status.HTTP_204_NO_CONTENT)
def revoke_project_invite(
    project_id: uuid.UUID,
    invite_id: uuid.UUID,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    _get_project_or_404(db, project_id)
    _require_manager(db, project_id, current_user)
    invite = db.query(ProjectInvite).filter(
        ProjectInvite.id == invite_id,
        ProjectInvite.project_id == project_id,
        ProjectInvite.status == ProjectInviteStatus.pending,
    ).first()
    if not invite:
        raise HTTPException(status_code=404, detail="Invite not found")
    invite.status = ProjectInviteStatus.revoked
    invite.responded_at = datetime.now(timezone.utc)
    _mark_notifications_read(db, invite)
    db.commit()


# ── The invitee ───────────────────────────────────────────────────────────

def _get_own_invite(db: Session, invite_id: uuid.UUID, user: User) -> ProjectInvite:
    # 404 rather than 403 for someone else's invite: ids aren't secrets,
    # but there is no reason to confirm one exists.
    invite = db.query(ProjectInvite).filter(
        ProjectInvite.id == invite_id,
        ProjectInvite.user_id == user.id,
    ).first()
    if not invite:
        raise HTTPException(status_code=404, detail="Invite not found")
    return invite


def _mark_notifications_read(db: Session, invite: ProjectInvite) -> None:
    db.query(Notification).filter(
        Notification.invite_id == invite.id,
        Notification.user_id == invite.user_id,
    ).update({"read": True}, synchronize_session=False)


@router.get("/me/project-invites", response_model=list[ProjectInviteResponse])
def list_my_project_invites(db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    invites = db.query(ProjectInvite).join(Project, Project.id == ProjectInvite.project_id).filter(
        ProjectInvite.user_id == current_user.id,
        ProjectInvite.status == ProjectInviteStatus.pending,
        Project.deleted_at.is_(None),
    ).order_by(ProjectInvite.created_at.desc()).all()
    return [_invite_response(db, i) for i in invites]


@router.get("/me/project-invites/{invite_id}", response_model=ProjectInviteResponse)
def get_my_project_invite(invite_id: uuid.UUID, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    invite = _get_own_invite(db, invite_id, current_user)
    _get_project_or_404(db, invite.project_id)
    return _invite_response(db, invite)


@router.post("/me/project-invites/{invite_id}/accept", response_model=ProjectMemberResponse)
def accept_project_invite(invite_id: uuid.UUID, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    invite = _get_own_invite(db, invite_id, current_user)
    _get_project_or_404(db, invite.project_id)
    if invite.status != ProjectInviteStatus.pending:
        raise HTTPException(status_code=409, detail=f"This invite was already {invite.status.value}")

    member = db.query(ProjectMember).filter(
        ProjectMember.project_id == invite.project_id,
        ProjectMember.user_id == current_user.id,
    ).first()
    if member is None:
        member = ProjectMember(
            project_id=invite.project_id,
            user_id=current_user.id,
            role=invite.role,
            invited_by=invite.invited_by,
        )
        db.add(member)
    elif member.deleted_at is not None:
        member.deleted_at = None
        member.role = invite.role
        member.invited_by = invite.invited_by
    # else: already a live member (e.g. joined another way meanwhile) --
    # keep their current role rather than silently changing it.

    invite.status = ProjectInviteStatus.accepted
    invite.responded_at = datetime.now(timezone.utc)
    _mark_notifications_read(db, invite)
    db.commit()
    db.refresh(member)
    return member


@router.post("/me/project-invites/{invite_id}/decline", status_code=status.HTTP_204_NO_CONTENT)
def decline_project_invite(invite_id: uuid.UUID, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    invite = _get_own_invite(db, invite_id, current_user)
    if invite.status != ProjectInviteStatus.pending:
        raise HTTPException(status_code=409, detail=f"This invite was already {invite.status.value}")
    invite.status = ProjectInviteStatus.declined
    invite.responded_at = datetime.now(timezone.utc)
    _mark_notifications_read(db, invite)
    db.commit()
