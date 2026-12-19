"""Server-to-server backup (docs/server-sync.md).

What is pinned here, and why each one matters:

* A signature binds method, path, time, nonce and body: change any of
  them and the primary refuses the request. A replayed request is refused.
* Pairing codes are forgiving about how a person typed them, single use,
  and every refusal looks the same.
* A file is "backed up" ONLY when the primary's SHA-256 of what it stored
  equals the satellite's SHA-256 of what it sent. A mismatch deletes the
  bad copy and the satellite sends the file again.
* A network failure stops a run without counting against any file; a
  file's own failures are counted and eventually parked.

The full two-server flow (pair, approve, push with folders, pull the plug
mid-file, resume) was run against two real Postgres + S3 stacks; see the
PR description. These tests pin the rules that flow depends on.
"""
import base64
import io
import json
import uuid
from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock, patch

import pytest
from fastapi import HTTPException

from apps.api.models.sync import (
    SyncIncomingStatus, SyncLinkStatus, SyncOutgoingStatus, SyncPeerRole, SyncPeerStatus,
)
from apps.api.services import sync_crypto


# ── signatures ──────────────────────────────────────────────────────────────

@pytest.fixture
def keypair():
    key = sync_crypto.generate_private_key()
    return key, sync_crypto.public_key_b64(key)


def _verify(pub, headers, method="POST", path="/sync/files/begin", body=b'{"a":1}', **kw):
    sync_crypto.verify_request(
        pub, method, path, body,
        headers[sync_crypto.HEADER_TIMESTAMP], headers[sync_crypto.HEADER_NONCE],
        headers[sync_crypto.HEADER_SIGNATURE], max_skew_seconds=300, **kw,
    )


def test_a_signed_request_verifies(keypair):
    key, pub = keypair
    h = sync_crypto.sign_request(key, "peer", "POST", "/sync/files/begin", b'{"a":1}')
    _verify(pub, h)


@pytest.mark.parametrize("change", [
    {"method": "PUT"},
    {"path": "/sync/files/other"},
    {"body": b'{"a":2}'},
])
def test_changing_anything_signed_breaks_the_signature(keypair, change):
    key, pub = keypair
    h = sync_crypto.sign_request(key, "peer", "POST", "/sync/files/begin", b'{"a":1}')
    with pytest.raises(sync_crypto.SignatureRejected):
        _verify(pub, h, **change)


def test_another_servers_key_does_not_verify(keypair):
    key, _ = keypair
    other = sync_crypto.public_key_b64(sync_crypto.generate_private_key())
    h = sync_crypto.sign_request(key, "peer", "POST", "/sync/files/begin", b'{"a":1}')
    with pytest.raises(sync_crypto.SignatureRejected):
        _verify(other, h)


def test_an_old_request_is_refused(keypair):
    key, pub = keypair
    then = datetime.now(timezone.utc) - timedelta(minutes=10)
    h = sync_crypto.sign_request(key, "peer", "POST", "/sync/files/begin", b'{"a":1}', now=then)
    with pytest.raises(sync_crypto.SignatureRejected):
        _verify(pub, h)


def test_a_key_that_is_not_p384_is_refused():
    with pytest.raises(ValueError):
        sync_crypto.public_key_from_b64(base64.b64encode(b"x" * 32).decode())


# ── pairing codes ───────────────────────────────────────────────────────────

def test_pairing_codes_forgive_how_they_were_typed():
    code = sync_crypto.new_pairing_code()
    typed = sync_crypto.format_pairing_code(code).lower().replace("-", " - ")
    assert sync_crypto.hash_pairing_code(typed) == sync_crypto.hash_pairing_code(code)
    assert sync_crypto.normalize_pairing_code("o0-iL") == "0011"


def test_pairing_codes_avoid_look_alike_letters():
    for _ in range(50):
        code = sync_crypto.new_pairing_code()
        assert len(code) == sync_crypto.PAIRING_CODE_LENGTH
        assert not set(code) & set("ILOU")


def test_fingerprint_is_four_groups_of_four(keypair):
    _, pub = keypair
    fp = sync_crypto.fingerprint(pub)
    assert len(fp.split("-")) == 4 and all(len(g) == 4 for g in fp.split("-"))


def _code_row(used=False, expired=False):
    row = MagicMock()
    row.used_at = datetime.now(timezone.utc) if used else None
    row.expires_at = datetime.now(timezone.utc) + timedelta(minutes=-1 if expired else 10)
    row.created_by = uuid.uuid4()
    return row


@pytest.mark.parametrize("row", [None, "used", "expired"])
def test_every_bad_pairing_code_gets_the_same_refusal(keypair, row):
    from apps.api.services import sync_primary
    _, pub = keypair
    db = MagicMock()
    code_row = None if row is None else _code_row(used=row == "used", expired=row == "expired")
    db.query.return_value.filter.return_value.with_for_update.return_value.first.return_value = code_row
    with pytest.raises(HTTPException) as e:
        sync_primary.accept_pairing(db, "ABCD-EFGH-JKMN", "Sat", pub, uuid.uuid4())
    assert e.value.status_code == 403
    assert e.value.detail["code"] == "pairing_code_invalid"
    db.add.assert_not_called()


def test_a_good_code_pairs_once_and_is_burned(keypair):
    from apps.api.services import sync_primary
    _, pub = keypair
    db = MagicMock()
    code_row = _code_row()
    db.query.return_value.filter.return_value.with_for_update.return_value.first.return_value = code_row
    peer = sync_primary.accept_pairing(db, "ABCD-EFGH-JKMN", "Satellite Vienna", pub, uuid.uuid4())
    assert peer.role == SyncPeerRole.satellite and peer.public_key == pub
    assert code_row.used_at is not None


# ── the signed-request gate on the primary ──────────────────────────────────

@pytest.fixture
def satellite_peer(keypair):
    key, pub = keypair
    peer = MagicMock()
    peer.id = uuid.uuid4()
    peer.name = "Satellite Vienna"
    peer.role = SyncPeerRole.satellite
    peer.status = SyncPeerStatus.active
    peer.public_key = pub
    return key, peer


def _signed_get(client, key, peer_id, path="/sync/hello"):
    h = sync_crypto.sign_request(key, str(peer_id), "GET", path, b"")
    return client.get(path, headers=h), h


def test_signed_hello_is_accepted_and_a_replay_is_not(client, mock_db, satellite_peer):
    key, peer = satellite_peer
    mock_db.query.return_value.filter.return_value.first.return_value = peer
    seen = set()

    def fresh(peer_id, nonce):
        if nonce in seen:
            return False
        seen.add(nonce)
        return True

    with patch("apps.api.routers.sync_peer._nonce_is_fresh", side_effect=fresh):
        resp, h = _signed_get(client, key, peer.id)
        assert resp.status_code == 200, resp.text
        assert resp.json()["name"] == "Satellite Vienna"
        again = client.get("/sync/hello", headers=h)
        assert again.status_code == 401


@pytest.mark.parametrize("why", ["revoked", "is_a_primary", "unknown"])
def test_only_an_active_satellite_gets_in(client, mock_db, satellite_peer, why):
    key, peer = satellite_peer
    if why == "revoked":
        peer.status = SyncPeerStatus.revoked
    elif why == "is_a_primary":
        peer.role = SyncPeerRole.primary
    mock_db.query.return_value.filter.return_value.first.return_value = None if why == "unknown" else peer
    with patch("apps.api.routers.sync_peer._nonce_is_fresh", return_value=True):
        resp, _ = _signed_get(client, key, peer.id)
    assert resp.status_code == 401


def test_unsigned_requests_are_refused(client, mock_db):
    assert client.get("/sync/hello").status_code == 401
    assert client.get("/sync/projects", headers={sync_crypto.HEADER_PEER: str(uuid.uuid4())}).status_code == 401


# ── verification on the primary ─────────────────────────────────────────────

def _incoming(expected="a" * 64, size=10):
    row = MagicMock()
    row.id = uuid.uuid4()
    row.status = SyncIncomingStatus.verifying
    row.expected_sha256 = expected
    row.size_bytes = size
    row.s3_key = "raw/p/a/v/original.mov"
    row.version_id = uuid.uuid4()
    return row


def _verify_db(row, version):
    db = MagicMock()
    q = db.query.return_value.filter.return_value
    q.with_for_update.return_value.first.return_value = row
    q.first.side_effect = [version, MagicMock()]
    return db


def test_a_matching_hash_marks_verified_and_starts_processing():
    from apps.api.models.asset import ProcessingStatus
    from apps.api.services import sync_primary
    row = _incoming()
    version = MagicMock(deleted_at=None)
    db = _verify_db(row, version)
    with patch.object(sync_crypto, "sha256_of_object", return_value=("a" * 64, 10)), \
         patch("apps.api.tasks.celery_app.send_task_safe") as dispatch, \
         patch("apps.api.services.s3_service.delete_object") as delete:
        assert sync_primary.verify(db, row.id) == "verified"
    assert row.status == SyncIncomingStatus.verified
    assert version.processing_status == ProcessingStatus.processing
    assert dispatch.call_count == 2  # transcode + CRC, as after a browser upload
    delete.assert_not_called()


@pytest.mark.parametrize("digest,size", [("b" * 64, 10), ("a" * 64, 9)])
def test_a_mismatch_deletes_the_copy_and_does_not_process(digest, size):
    from apps.api.services import sync_primary
    row = _incoming()
    version = MagicMock(deleted_at=None)
    db = _verify_db(row, version)
    with patch.object(sync_crypto, "sha256_of_object", return_value=(digest, size)), \
         patch("apps.api.tasks.celery_app.send_task_safe") as dispatch, \
         patch("apps.api.services.s3_service.delete_object") as delete:
        assert sync_primary.verify(db, row.id) == "mismatch"
    assert row.status == SyncIncomingStatus.mismatch
    delete.assert_called_once_with(row.s3_key)
    dispatch.assert_not_called()


def test_sha256_of_body_reads_to_the_end_in_chunks():
    import hashlib
    data = bytes(range(256)) * 1000
    digest, n = sync_crypto.sha256_of_body(io.BytesIO(data), chunk_bytes=1000)
    assert (digest, n) == (hashlib.sha256(data).hexdigest(), len(data))


# ── the satellite's bookkeeping ─────────────────────────────────────────────

def _out_row(attempts=0):
    row = MagicMock()
    row.attempts = attempts
    row.size_bytes = 100
    row.bytes_sent = 0
    return row


def test_only_the_primarys_verified_means_backed_up():
    from apps.api.services import sync_satellite
    db = MagicMock()
    for remote, expected in [
        ("verifying", SyncOutgoingStatus.verifying),
        ("uploading", SyncOutgoingStatus.pending),
        ("verified", SyncOutgoingStatus.backed_up),
    ]:
        row = _out_row()
        sync_satellite._apply_remote_state(db, row, {"status": remote})
        assert row.status == expected


def test_a_mismatch_is_sent_again_until_the_attempt_limit():
    from apps.api.config import settings
    from apps.api.services import sync_satellite
    db = MagicMock()
    row = _out_row(attempts=0)
    sync_satellite._apply_remote_state(db, row, {"status": "mismatch", "error": "x"})
    assert row.status == SyncOutgoingStatus.pending and row.attempts == 1
    row = _out_row(attempts=settings.sync_max_attempts - 1)
    sync_satellite._apply_remote_state(db, row, {"status": "mismatch"})
    assert row.status == SyncOutgoingStatus.failed


def test_waiting_for_approval_costs_no_attempt():
    from apps.api.services import sync_satellite
    row = _out_row()
    sync_satellite._refused(MagicMock(), row, sync_satellite.PrimaryRefused(409, "project_not_approved", "wait"))
    assert row.status == SyncOutgoingStatus.pending and row.attempts == 0


def test_a_full_primary_stops_the_run_without_blaming_the_file():
    from apps.api.services import sync_satellite
    row = _out_row()
    with pytest.raises(sync_satellite.PrimaryUnreachable):
        sync_satellite._refused(MagicMock(), row, sync_satellite.PrimaryRefused(507, "platform_storage_full", "full"))
    assert row.status == SyncOutgoingStatus.pending and row.attempts == 0


def test_an_unsupported_file_is_skipped_not_retried():
    from apps.api.services import sync_satellite
    row = _out_row()
    sync_satellite._refused(MagicMock(), row, sync_satellite.PrimaryRefused(415, "unsupported_type", "no"))
    assert row.status == SyncOutgoingStatus.skipped


def test_the_primary_address_must_be_https(monkeypatch):
    from apps.api.config import settings
    from apps.api.services import sync_satellite
    monkeypatch.setattr(settings, "sync_allow_insecure_http", False)
    with pytest.raises(HTTPException) as e:
        sync_satellite.normalize_primary_url("http://frame.example.com/api")
    assert e.value.detail["code"] == "https_required"
    with pytest.raises(HTTPException):
        sync_satellite.normalize_primary_url("https://user:pw@frame.example.com/api")
    assert sync_satellite.normalize_primary_url(" https://frame.example.com/api/ ") == "https://frame.example.com/api"


def test_the_client_signs_the_route_path_not_the_proxy_prefix(keypair):
    """A primary behind traefik's strip-/api sees `/sync/...`; the
    satellite must sign exactly that, not `/api/sync/...`."""
    from apps.api.services import sync_satellite
    key, pub = keypair
    peer = MagicMock(base_url="https://frame.example.com/api", remote_peer_id=uuid.uuid4())
    http = MagicMock()
    http.request.return_value = MagicMock(status_code=200, content=b"{}", json=lambda: {})
    sync_satellite.PrimaryClient(peer, key, http=http).request("POST", "/sync/files/begin", {"x": 1})
    method, url = http.request.call_args.args
    kwargs = http.request.call_args.kwargs
    assert url == "https://frame.example.com/api/sync/files/begin"
    h = kwargs["headers"]
    sync_crypto.verify_request(
        pub, "POST", "/sync/files/begin", kwargs["content"],
        h[sync_crypto.HEADER_TIMESTAMP], h[sync_crypto.HEADER_NONCE], h[sync_crypto.HEADER_SIGNATURE],
        max_skew_seconds=300,
    )
    assert h[sync_crypto.HEADER_PEER] == str(peer.remote_peer_id)


def test_safe_to_wipe_only_when_every_file_is_backed_up():
    from apps.api.services import sync_satellite
    link = uuid.uuid4()
    db = MagicMock()
    rows = [(link, SyncOutgoingStatus.backed_up, 2, 200, 200)]
    db.query.return_value.filter.return_value.group_by.return_value.all.return_value = rows
    assert sync_satellite.project_progress(db, MagicMock())[str(link)]["safe_to_wipe"] is True
    rows.append((link, SyncOutgoingStatus.skipped, 1, 50, 0))
    assert sync_satellite.project_progress(db, MagicMock())[str(link)]["safe_to_wipe"] is False


# ── offsite: hotel Wi-Fi, wrong clocks, slow links ──────────────────────────

def _client_with(responses, keypair):
    from apps.api.services import sync_satellite
    key, _ = keypair
    peer = MagicMock(base_url="https://frame.example.com/api", remote_peer_id=uuid.uuid4())
    http = MagicMock()
    http.request.side_effect = responses
    return sync_satellite.PrimaryClient(peer, key, http=http), http


@pytest.mark.parametrize("resp", [
    MagicMock(status_code=302, content=b"", text=""),
    MagicMock(status_code=200, content=b"<html>Welcome to Hotel Wi-Fi</html>",
              json=MagicMock(side_effect=ValueError("not json"))),
])
def test_a_wifi_login_page_stops_the_run_with_a_clear_reason(keypair, resp):
    from apps.api.services import sync_satellite
    client, _ = _client_with([resp], keypair)
    with pytest.raises(sync_satellite.PrimaryUnreachable) as e:
        client.request("GET", "/sync/hello")
    assert "Wi-Fi" in str(e.value)


def test_a_wrong_clock_is_learned_from_the_primary_and_the_request_retried(keypair):
    import time as _time
    server_time = int(_time.time()) + 3600  # the satellite is an hour behind
    skew = MagicMock(status_code=401, content=b"x", text="")
    skew.json.return_value = {"detail": {"code": "clock_skew", "message": "m", "server_time": server_time}}
    ok = MagicMock(status_code=200, content=b"{}", json=lambda: {"ok": True})
    client, http = _client_with([skew, ok], keypair)
    assert client.request("GET", "/sync/hello") == {"ok": True}
    assert abs(client.clock_offset - 3600) <= 2
    retried_ts = int(http.request.call_args_list[1].kwargs["headers"][sync_crypto.HEADER_TIMESTAMP])
    assert abs(retried_ts - server_time) <= 2


def test_a_second_clock_refusal_is_not_retried_forever(keypair):
    from apps.api.services import sync_satellite
    skew = MagicMock(status_code=401, content=b"x", text="")
    skew.json.return_value = {"detail": {"code": "clock_skew", "message": "m", "server_time": 1}}
    client, http = _client_with([skew, skew, skew], keypair)
    with pytest.raises(sync_satellite.PrimaryRefused):
        client.request("GET", "/sync/hello")
    assert http.request.call_count == 2


def test_the_primary_names_clock_skew_to_a_known_satellite(client, mock_db, satellite_peer):
    key, peer = satellite_peer
    mock_db.query.return_value.filter.return_value.first.return_value = peer
    then = datetime.now(timezone.utc) - timedelta(hours=1)
    h = sync_crypto.sign_request(key, str(peer.id), "GET", "/sync/hello", b"", now=then)
    with patch("apps.api.routers.sync_peer._nonce_is_fresh", return_value=True):
        resp = client.get("/sync/hello", headers=h)
    assert resp.status_code == 401
    detail = resp.json()["detail"]
    assert detail["code"] == "clock_skew" and abs(detail["server_time"] - datetime.now(timezone.utc).timestamp()) < 5


# ── no sharing from a satellite ─────────────────────────────────────────────

def test_is_satellite_needs_a_real_count():
    from apps.api.services.sync_role import is_satellite
    db = MagicMock()
    assert is_satellite(db) is False  # a test double is never "paired"
    db.query.return_value.filter.return_value.scalar.return_value = 1
    assert is_satellite(db) is True
    db.query.return_value.filter.return_value.scalar.return_value = 0
    assert is_satellite(db) is False


def test_a_satellite_refuses_new_share_links_and_hides_old_ones(client, mock_db):
    from apps.api.services import permissions
    with patch("apps.api.services.sync_role.is_satellite", return_value=True):
        resp = client.post(f"/assets/{uuid.uuid4()}/share", json={"permission": "view"},
                           headers={"Authorization": "Bearer x"})
        assert resp.status_code == 409
        assert resp.json()["detail"]["code"] == "sharing_off_on_satellite"
        link = MagicMock(is_enabled=True, expires_at=None)
        mock_db.query.return_value.filter.return_value.first.return_value = link
        with patch.object(permissions, "share_link_content_is_live", return_value=True):
            with pytest.raises(HTTPException) as e:
                permissions.validate_share_link(mock_db, "tok")
        assert e.value.status_code == 404
