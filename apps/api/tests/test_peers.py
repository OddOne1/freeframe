"""Discovery + signaling for direct machine transfers.

The server's whole job is to introduce two desktop apps and carry their
handshake, so what matters here is who it lets claim what: a device id must
be backed by its key, presence must be signed by it, a device can only send
from and read the inbox of a machine its own account announced, and the
envelope's sender is stamped by the server rather than taken from the body.

Runs against fakeredis and a router-only app, with auth overridden: the
subject is this router's rules, not the login flow.
"""

import base64
import hashlib
import hmac
import time
import uuid
from unittest.mock import MagicMock

import pytest

fakeredis = pytest.importorskip("fakeredis")

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives import serialization
from fastapi import FastAPI
from fastapi.testclient import TestClient

from apps.api.config import settings
from apps.api.database import get_db
from apps.api.middleware.auth import get_current_user
from apps.api.routers import peers as peers_router
from apps.api.services import peer_service as ps


def b64u(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


class Device:
    def __init__(self):
        self.key = Ed25519PrivateKey.generate()
        self.pub = self.key.public_key().public_bytes(
            serialization.Encoding.Raw, serialization.PublicFormat.Raw
        )
        self.id = ps.device_id_for(self.pub)

    def presence(self, user_id, ts=None, name="Edit Bay 1"):
        ts = int(ts if ts is not None else time.time())
        sig = self.key.sign(ps.presence_message(str(user_id), self.id, ts))
        return {
            "device_id": self.id,
            "public_key": b64u(self.pub),
            "device_name": name,
            "ts": ts,
            "signature": b64u(sig),
        }


def make_user(first="Ada", last="Editor"):
    from apps.api.models.user import UserStatus

    u = MagicMock()
    u.id = uuid.uuid4()
    u.first_name = first
    u.last_name = last
    u.email = f"{first.lower()}@example.test"
    u.status = UserStatus.active
    u.deleted_at = None
    return u


@pytest.fixture
def env(monkeypatch):
    server = fakeredis.FakeServer()
    r = fakeredis.FakeRedis(server=server, decode_responses=True)
    ar = fakeredis.FakeAsyncRedis(server=server, decode_responses=True)
    monkeypatch.setattr(peers_router, "get_redis", lambda: r)
    monkeypatch.setattr(peers_router, "get_async_redis", lambda: ar)
    monkeypatch.setattr(settings, "peer_transfers_enabled", True)
    monkeypatch.setattr(settings, "peer_stun_urls", "stun:turn.example.test:3478")
    monkeypatch.setattr(settings, "peer_turn_urls", "turn:turn.example.test:3478")
    monkeypatch.setattr(settings, "peer_turn_secret", "s3cret")

    app = FastAPI()
    app.include_router(peers_router.router)
    state = {"user": None, "users": []}
    app.dependency_overrides[get_current_user] = lambda: state["user"]
    app.dependency_overrides[peers_router.current_user_id_released] = lambda: state["user"].id

    db = MagicMock()
    db.query.return_value.filter.return_value.all.side_effect = lambda: list(state["users"])
    app.dependency_overrides[get_db] = lambda: db
    return TestClient(app), state, r


def test_presence_signed_and_listed(env):
    client, state, _ = env
    alice, bob = make_user("Alice"), make_user("Bob")
    state["users"] = [alice, bob]
    da, db_ = Device(), Device()

    state["user"] = alice
    body = da.presence(alice.id)
    body["shared_folders"] = 3
    assert client.post("/peers/presence", json=body).status_code == 200
    state["user"] = bob
    assert client.post("/peers/presence", json=db_.presence(bob.id, name="Bob's\x07 Mac")).status_code == 200

    state["user"] = alice
    peers = client.get("/peers").json()
    assert {p["device_id"] for p in peers} == {da.id, db_.id}
    me = next(p for p in peers if p["device_id"] == da.id)
    assert me["is_self_user"] is True
    assert me["shared_folders"] == 3  # a count only, never names or paths
    other = next(p for p in peers if p["device_id"] == db_.id)
    assert other["device_name"] == "Bob's Mac"  # control char stripped
    assert other["user_name"] == "Bob Editor"


def test_presence_rejects_wrong_key_wrong_user_and_stale(env):
    client, state, _ = env
    alice, mallory = make_user("Alice"), make_user("Mallory")
    d = Device()
    state["user"] = mallory
    # Mallory replays Alice's device's signed presence under her own session:
    # the signature binds the user id, so it does not verify.
    body = d.presence(alice.id)
    assert client.post("/peers/presence", json=body).status_code == 403

    # A device id that is not the hash of the key.
    body = d.presence(mallory.id)
    body["device_id"] = Device().id
    assert client.post("/peers/presence", json=body).status_code == 422

    # Stale timestamp.
    body = d.presence(mallory.id, ts=int(time.time()) - 3600)
    assert client.post("/peers/presence", json=body).status_code == 403


def test_device_cannot_move_between_accounts(env):
    client, state, _ = env
    alice, bob = make_user("Alice"), make_user("Bob")
    d = Device()
    state["user"] = alice
    assert client.post("/peers/presence", json=d.presence(alice.id)).status_code == 200
    state["user"] = bob
    assert client.post("/peers/presence", json=d.presence(bob.id)).status_code == 409


def test_signal_roundtrip_stamps_sender(env):
    client, state, _ = env
    alice, bob = make_user("Alice"), make_user("Bob")
    state["users"] = [alice, bob]
    da, db_ = Device(), Device()
    state["user"] = alice
    client.post("/peers/presence", json=da.presence(alice.id))
    state["user"] = bob
    client.post("/peers/presence", json=db_.presence(bob.id))

    state["user"] = alice
    r = client.post(
        "/peers/signal",
        json={"from_device": da.id, "to_device": db_.id, "payload": {"t": "offer", "from_user": "spoofed"}},
    )
    assert r.status_code == 200

    state["user"] = bob
    msgs = client.get(f"/peers/signals?device_id={db_.id}&wait=0").json()["messages"]
    assert len(msgs) == 1
    assert msgs[0]["from_device"] == da.id
    assert msgs[0]["from_user"] == str(alice.id)
    assert msgs[0]["payload"]["t"] == "offer"
    # Drained.
    assert client.get(f"/peers/signals?device_id={db_.id}&wait=0").json()["messages"] == []


def test_cannot_send_from_or_read_someone_elses_device(env):
    client, state, _ = env
    alice, bob = make_user("Alice"), make_user("Bob")
    da, db_ = Device(), Device()
    state["user"] = alice
    client.post("/peers/presence", json=da.presence(alice.id))
    state["user"] = bob
    client.post("/peers/presence", json=db_.presence(bob.id))

    # Bob sends "from" Alice's machine.
    r = client.post("/peers/signal", json={"from_device": da.id, "to_device": db_.id, "payload": {}})
    assert r.status_code == 404
    # Bob reads Alice's inbox.
    assert client.get(f"/peers/signals?device_id={da.id}&wait=0").status_code == 404


def test_signal_to_offline_and_oversized(env):
    client, state, _ = env
    alice, bob = make_user("Alice"), make_user("Bob")
    da, db_ = Device(), Device()
    state["user"] = alice
    client.post("/peers/presence", json=da.presence(alice.id))
    r = client.post("/peers/signal", json={"from_device": da.id, "to_device": db_.id, "payload": {}})
    assert r.status_code == 404

    state["user"] = bob
    client.post("/peers/presence", json=db_.presence(bob.id))
    state["user"] = alice
    big = "x" * (ps.MAX_SIGNAL_BYTES + 10)
    r = client.post("/peers/signal", json={"from_device": da.id, "to_device": db_.id, "payload": big})
    assert r.status_code == 413


def test_withdraw_and_expiry(env):
    client, state, r = env
    alice = make_user("Alice")
    state["users"] = [alice]
    d = Device()
    state["user"] = alice
    client.post("/peers/presence", json=d.presence(alice.id))
    assert len(client.get("/peers").json()) == 1
    client.post("/peers/presence/withdraw", json={"device_id": d.id})
    assert client.get("/peers").json() == []

    # Expiry: the zset score is the deadline.
    client.post("/peers/presence", json=d.presence(alice.id))
    r.zadd(ps.K_ONLINE, {d.id: int(time.time()) - 1})
    assert client.get("/peers").json() == []


def test_deactivated_user_hidden(env):
    client, state, _ = env
    alice, bob = make_user("Alice"), make_user("Bob")
    da, db_ = Device(), Device()
    state["user"] = alice
    client.post("/peers/presence", json=da.presence(alice.id))
    state["user"] = bob
    client.post("/peers/presence", json=db_.presence(bob.id))
    state["users"] = [bob]  # Alice no longer active
    assert [p["device_id"] for p in client.get("/peers").json()] == [db_.id]


def test_config_turn_credentials_are_coturn_rest_format(env):
    client, state, _ = env
    alice = make_user("Alice")
    state["user"] = alice
    cfg = client.get("/peers/config").json()
    assert cfg["enabled"] and cfg["relay_available"]
    turn = cfg["ice_servers"][1]
    expiry, uid = turn["username"].split(":")
    assert uid == str(alice.id) and int(expiry) > time.time()
    expected = base64.b64encode(hmac.new(b"s3cret", turn["username"].encode(), hashlib.sha1).digest()).decode()
    assert turn["credential"] == expected


def test_disabled_server(env, monkeypatch):
    client, state, _ = env
    state["user"] = make_user()
    monkeypatch.setattr(settings, "peer_transfers_enabled", False)
    assert client.get("/peers/config").json()["enabled"] is False
    assert client.get("/peers").status_code == 404


def test_rate_limit(env, monkeypatch):
    client, state, _ = env
    alice, bob = make_user("Alice"), make_user("Bob")
    da, db_ = Device(), Device()
    state["user"] = bob
    client.post("/peers/presence", json=db_.presence(bob.id))
    state["user"] = alice
    client.post("/peers/presence", json=da.presence(alice.id))
    monkeypatch.setattr(ps, "SIGNAL_RATE_PER_MIN", 3)
    codes = [
        client.post("/peers/signal", json={"from_device": da.id, "to_device": db_.id, "payload": {}}).status_code
        for _ in range(5)
    ]
    assert codes[:3] == [200] * 3 and codes[3:] == [429, 429]
