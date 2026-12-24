"""Account roles: only admins change them, and one admin always remains.

The DB is mocked (see conftest). ``_Admins`` answers the locking query in
services/admin_guard.py with whatever admin rows the test sets up.
"""
import uuid
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from apps.api.models.user import UserGlobalRole, UserStatus
from apps.api.services.admin_guard import lock_admins_for_change


def _row(user_id=None, status=UserStatus.active):
    return SimpleNamespace(id=user_id or uuid.uuid4(), status=status)


def _Admins(mock_db, *rows):
    q = mock_db.query.return_value
    q.filter.return_value = q
    q.order_by.return_value = q
    q.with_for_update.return_value = q
    q.all.return_value = list(rows)
    return q


def _target(role=UserGlobalRole.user):
    return SimpleNamespace(
        id=uuid.uuid4(), email="t@example.com", name="Target", first_name="T",
        last_name="User", avatar_url=None, status=UserStatus.active, role=role,
        email_verified=True, preferences={}, invite_token=None,
        storage_limit_bytes=None, two_factor_enabled=False, two_factor_method=None,
        deleted_at=None, created_at=datetime.now(timezone.utc),
    )


@pytest.fixture
def admin(test_user):
    test_user.role = UserGlobalRole.superadmin
    return test_user


@pytest.mark.parametrize("caller_role", [UserGlobalRole.user, UserGlobalRole.superuser])
@pytest.mark.parametrize("new_role", list(UserGlobalRole))
def test_non_admins_cannot_change_any_role(client, auth_headers, mock_db, test_user, caller_role, new_role):
    test_user.role = caller_role
    for user_id in (uuid.uuid4(), test_user.id):
        r = client.patch(f"/admin/users/{user_id}/role", json={"role": new_role.value}, headers=auth_headers)
        assert r.status_code == 403
    mock_db.commit.assert_not_called()


@pytest.mark.parametrize("before", list(UserGlobalRole))
@pytest.mark.parametrize("after", list(UserGlobalRole))
def test_admin_can_set_every_role(client, auth_headers, mock_db, admin, before, after):
    target = _target(before)
    q = _Admins(mock_db, _row(admin.id), _row(target.id))
    q.first.return_value = target
    r = client.patch(f"/admin/users/{target.id}/role", json={"role": after.value}, headers=auth_headers)
    assert r.status_code == 200, r.text
    assert r.json()["role"] == after.value
    assert target.role == after


@pytest.mark.parametrize("new_role", [UserGlobalRole.superuser, UserGlobalRole.user])
def test_admin_cannot_demote_themselves(client, auth_headers, mock_db, admin, new_role):
    r = client.patch(f"/admin/users/{admin.id}/role", json={"role": new_role.value}, headers=auth_headers)
    assert r.status_code == 400
    assert admin.role == UserGlobalRole.superadmin
    mock_db.commit.assert_not_called()


@pytest.mark.parametrize("body", [{}, {"role": "owner"}, {"is_admin": True}])
def test_unknown_role_is_rejected(client, auth_headers, mock_db, admin, body):
    r = client.patch(f"/admin/users/{uuid.uuid4()}/role", json=body, headers=auth_headers)
    assert r.status_code == 422


def test_admin_demoted_while_request_waited_is_refused(mock_db):
    """Two admins demote each other: the second no longer finds itself an admin."""
    other = _row()
    q = _Admins(mock_db, other)
    with pytest.raises(HTTPException) as e:
        lock_admins_for_change(mock_db, _row(), removed_id=other.id)
    assert e.value.status_code == 403
    q.with_for_update.assert_called_once()


@pytest.mark.parametrize("path,method", [
    ("/users/{id}/deactivate", "patch"),
    ("/users/{id}", "delete"),
])
def test_last_admin_cannot_remove_themselves(client, auth_headers, mock_db, admin, path, method):
    q = _Admins(mock_db, _row(admin.id), _row(status=UserStatus.pending_invite))
    q.first.return_value = admin
    r = getattr(client, method)(path.format(id=admin.id), headers=auth_headers)
    assert r.status_code == 400
    assert r.json()["detail"] == "Cannot remove the only remaining admin"
    mock_db.commit.assert_not_called()


def test_an_admin_can_step_down_when_another_remains(mock_db):
    me = _row()
    _Admins(mock_db, me, _row())
    lock_admins_for_change(mock_db, me, removed_id=me.id)
