"""Project invites: adding someone creates a pending invite, not access.

DB is mocked (see conftest). Each test scripts what successive
`db.query(...).filter(...).first()` calls return, in call order.
"""
import uuid
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest
from fastapi import HTTPException

from apps.api.models.activity import Notification, NotificationType
from apps.api.models.project import ProjectInvite, ProjectInviteStatus, ProjectMember, ProjectRole
from apps.api.routers import project_invites as pi
from apps.api.schemas.project import AddProjectMemberRequest


def _db(*firsts):
    db = MagicMock()
    q = db.query.return_value
    q.filter.return_value = q
    q.join.return_value = q
    q.first.side_effect = list(firsts)
    return db


def _user(**kw):
    return SimpleNamespace(id=kw.get("id", uuid.uuid4()), name=kw.get("name", "Ann"),
                           email=kw.get("email", "ann@example.com"), avatar_url=None)


def _added(db, cls):
    return [c.args[0] for c in db.add.call_args_list if isinstance(c.args[0], cls)]


def test_inviting_creates_pending_invite_and_notification_but_no_membership():
    inviter, invitee = _user(name="Boss"), _user()
    project = SimpleNamespace(id=uuid.uuid4(), name="Film")
    db = _db(invitee, None, None)  # invitee, no live membership, no pending invite
    with patch.object(pi, "send_task_safe") as send:
        invite = pi.create_project_invite(
            db, project,
            AddProjectMemberRequest(user_id=invitee.id, role=ProjectRole.editor, message="  hi  "),
            inviter,
        )
    assert invite.status == ProjectInviteStatus.pending
    assert invite.role == ProjectRole.editor
    assert invite.message == "hi"
    assert _added(db, ProjectMember) == []
    [notif] = _added(db, Notification)
    assert notif.type == NotificationType.project_invite
    assert notif.user_id == invitee.id and notif.invite_id == invite.id and notif.asset_id is None
    kwargs = send.call_args.kwargs
    assert kwargs["invite_link"].endswith(f"/project-invites/{invite.id}")
    assert kwargs["to_email"] == invitee.email


@pytest.mark.parametrize("firsts,detail", [
    ((_user(), SimpleNamespace(), None), "already a project member"),
    ((_user(), None, SimpleNamespace()), "pending invite"),
])
def test_inviting_rejects_members_and_duplicate_invites(firsts, detail):
    db = _db(*firsts)
    with pytest.raises(HTTPException) as e:
        pi.create_project_invite(db, SimpleNamespace(id=uuid.uuid4(), name="P"),
                                 AddProjectMemberRequest(user_id=firsts[0].id), _user())
    assert detail in e.value.detail


def test_cannot_invite_as_owner():
    with pytest.raises(HTTPException) as e:
        pi.create_project_invite(_db(), SimpleNamespace(id=uuid.uuid4(), name="P"),
                                 AddProjectMemberRequest(user_id=uuid.uuid4(), role=ProjectRole.owner), _user())
    assert e.value.status_code == 400


def _invite(user, status=ProjectInviteStatus.pending):
    return ProjectInvite(id=uuid.uuid4(), project_id=uuid.uuid4(), user_id=user.id,
                         role=ProjectRole.reviewer, invited_by=uuid.uuid4(), status=status)


def test_accept_creates_membership_with_invited_role():
    me = _user()
    inv = _invite(me)
    db = _db(inv, SimpleNamespace(), None)  # invite, project exists, no membership row
    pi.accept_project_invite(inv.id, db=db, current_user=me)
    [member] = _added(db, ProjectMember)
    assert member.user_id == me.id and member.role == ProjectRole.reviewer
    assert inv.status == ProjectInviteStatus.accepted and inv.responded_at is not None
    db.commit.assert_called()


def test_accept_reactivates_a_removed_membership():
    me = _user()
    inv = _invite(me)
    old = ProjectMember(project_id=inv.project_id, user_id=me.id, role=ProjectRole.viewer)
    old.deleted_at = object()
    db = _db(inv, SimpleNamespace(), old)
    pi.accept_project_invite(inv.id, db=db, current_user=me)
    assert old.deleted_at is None and old.role == ProjectRole.reviewer


@pytest.mark.parametrize("status", [ProjectInviteStatus.accepted, ProjectInviteStatus.declined, ProjectInviteStatus.revoked])
def test_answered_invites_cannot_be_accepted(status):
    me = _user()
    inv = _invite(me, status)
    db = _db(inv, SimpleNamespace())
    with pytest.raises(HTTPException) as e:
        pi.accept_project_invite(inv.id, db=db, current_user=me)
    assert e.value.status_code == 409
    assert _added(db, ProjectMember) == []


def test_someone_elses_invite_is_not_found():
    # The query filters on user_id == current user, so it comes back empty.
    with pytest.raises(HTTPException) as e:
        pi.accept_project_invite(uuid.uuid4(), db=_db(None), current_user=_user())
    assert e.value.status_code == 404


def test_decline_grants_nothing():
    me = _user()
    inv = _invite(me)
    db = _db(inv)
    pi.decline_project_invite(inv.id, db=db, current_user=me)
    assert inv.status == ProjectInviteStatus.declined
    assert _added(db, ProjectMember) == []


def test_routes_are_mounted():
    from apps.api.main import app
    paths = {r.path for r in app.routes}
    assert "/me/project-invites/{invite_id}/accept" in paths
    assert "/projects/{project_id}/invites" in paths
