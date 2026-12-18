"""Discovery and signaling for direct machine-to-machine transfers.

The desktop app moves files between two machines over a WebRTC data channel.
This module is everything the SERVER does for that, and on purpose it is
small: it never sees a file byte, and it cannot read or forge the handshake.

What lives here
---------------
* **Presence.** Each running app announces itself every ~20 s with its
  device's Ed25519 public key. An entry lives for `PRESENCE_TTL` seconds, so a
  machine that sleeps or crashes drops out of everyone's list on its own.
* **Signaling inbox.** Offers, answers and ICE candidates are opaque blobs
  queued per device and collected by long-poll. The handshake inside them is
  signed by the sending DEVICE's key and checked by the receiving device —
  this server can drop or delay messages, but swapping in its own DTLS
  fingerprint fails the signature check on the far end.
* **ICE config.** STUN URLs, and short-lived TURN credentials when the
  operator runs a relay (coturn's TURN REST API scheme). Relayed traffic is
  still DTLS end-to-end: the relay forwards ciphertext.

Why device ids are derived, not chosen
--------------------------------------
`device_id = base64url(sha256(public_key))[:22]`. A client cannot claim an id
without the key behind it, and presence must be signed with that key — so no
account can impersonate another account's machine in the list, even though
public keys are, by nature, public.

"Same company" is "same FreeFrame server": there is no org model, one
self-hosted instance is one company. Every active user on it can see every
other user's online machines.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time
import uuid
from dataclasses import dataclass
from typing import Any, Optional

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

PRESENCE_TTL = 60
#: How far a presence timestamp may be from the server clock.
PRESENCE_SKEW = 120
INBOX_TTL = 120
INBOX_MAX = 256
MAX_SIGNAL_BYTES = 64 * 1024
#: Per sending device, per minute. A handshake with trickle ICE is a few dozen
#: messages; this only bites a client that is misbehaving.
SIGNAL_RATE_PER_MIN = 600
MAX_DEVICE_NAME = 80

PRESENCE_DOMAIN = "ff-presence-v1"

K_DEV = "peer:dev:"          # + device_id -> JSON presence entry (TTL)
K_ONLINE = "peer:online"     # zset device_id -> expiry epoch
K_INBOX = "peer:inbox:"      # + device_id -> list of JSON signals
K_RATE = "peer:rate:"        # + device_id + minute -> counter


class PeerError(Exception):
    def __init__(self, status: int, detail: str):
        super().__init__(detail)
        self.status = status
        self.detail = detail


def _b64u(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def _b64u_decode(s: str) -> bytes:
    pad = "=" * (-len(s) % 4)
    return base64.urlsafe_b64decode(s + pad)


def device_id_for(public_key_raw: bytes) -> str:
    return _b64u(hashlib.sha256(public_key_raw).digest())[:22]


def presence_message(user_id: str, device_id: str, ts: int) -> bytes:
    return f"{PRESENCE_DOMAIN}\n{user_id}\n{device_id}\n{ts}".encode()


def parse_public_key(public_key_b64: str) -> bytes:
    try:
        raw = _b64u_decode(public_key_b64)
    except Exception:
        raise PeerError(422, "public_key is not base64url")
    if len(raw) != 32:
        raise PeerError(422, "public_key must be a raw 32-byte Ed25519 key")
    return raw


def verify_presence_signature(
    public_key_raw: bytes, user_id: str, device_id: str, ts: int, signature_b64: str
) -> None:
    try:
        sig = _b64u_decode(signature_b64)
        Ed25519PublicKey.from_public_bytes(public_key_raw).verify(
            sig, presence_message(user_id, device_id, ts)
        )
    except (InvalidSignature, ValueError, Exception):
        raise PeerError(403, "Bad device signature")


def clean_device_name(name: str) -> str:
    # Shown verbatim in other people's apps: strip control characters and
    # bound it, rather than trusting each client to render it safely.
    cleaned = "".join(ch for ch in (name or "") if ch.isprintable()).strip()
    return cleaned[:MAX_DEVICE_NAME] or "Mac"


@dataclass
class Presence:
    device_id: str
    user_id: str
    device_name: str
    public_key: str
    app_version: str
    relay_capable: bool
    seen_at: int
    #: How many folders this machine shares (0 = nothing to browse). A
    #: count only: share names and paths are never sent to the server.
    shared_folders: int = 0

    def to_json(self) -> str:
        return json.dumps(self.__dict__)

    @classmethod
    def from_json(cls, s: str) -> "Presence":
        data = json.loads(s)
        known = {f for f in cls.__dataclass_fields__}
        return cls(**{k: v for k, v in data.items() if k in known})


def announce(
    r,
    *,
    user_id: uuid.UUID,
    public_key_b64: str,
    device_id: str,
    device_name: str,
    ts: int,
    signature: str,
    app_version: str = "",
    relay_capable: bool = False,
    shared_folders: int = 0,
    now: Optional[int] = None,
) -> Presence:
    now = int(now if now is not None else time.time())
    raw = parse_public_key(public_key_b64)
    if device_id_for(raw) != device_id:
        raise PeerError(422, "device_id does not match public_key")
    if abs(now - int(ts)) > PRESENCE_SKEW:
        raise PeerError(403, "Presence timestamp too far from server time")
    verify_presence_signature(raw, str(user_id), device_id, int(ts), signature)

    existing = r.get(K_DEV + device_id)
    if existing:
        prev = Presence.from_json(existing)
        if prev.user_id != str(user_id):
            # Only reachable by someone holding this device's private key
            # under a second account. Refuse rather than let the newer
            # sign-in silently take the machine over.
            raise PeerError(409, "This device is signed in under another account")

    p = Presence(
        device_id=device_id,
        user_id=str(user_id),
        device_name=clean_device_name(device_name),
        public_key=_b64u(raw),
        app_version=(app_version or "")[:32],
        relay_capable=bool(relay_capable),
        seen_at=now,
        shared_folders=max(0, min(int(shared_folders or 0), 1000)),
    )
    pipe = r.pipeline()
    pipe.setex(K_DEV + device_id, PRESENCE_TTL, p.to_json())
    pipe.zadd(K_ONLINE, {device_id: now + PRESENCE_TTL})
    pipe.execute()
    return p


def withdraw(r, *, user_id: uuid.UUID, device_id: str) -> None:
    owned = get_presence(r, device_id)
    if owned and owned.user_id == str(user_id):
        pipe = r.pipeline()
        pipe.delete(K_DEV + device_id)
        pipe.zrem(K_ONLINE, device_id)
        pipe.delete(K_INBOX + device_id)
        pipe.execute()


def get_presence(r, device_id: str) -> Optional[Presence]:
    raw = r.get(K_DEV + device_id)
    return Presence.from_json(raw) if raw else None


def require_owned_device(r, user_id: uuid.UUID, device_id: str) -> Presence:
    p = get_presence(r, device_id)
    if not p or p.user_id != str(user_id):
        # Same answer for "not yours" and "not online": which devices exist
        # under other accounts is not something to probe through this.
        raise PeerError(404, "Device not online for this account")
    return p


def list_online(r, now: Optional[int] = None) -> list[Presence]:
    now = int(now if now is not None else time.time())
    r.zremrangebyscore(K_ONLINE, "-inf", now)
    ids = r.zrange(K_ONLINE, 0, -1)
    if not ids:
        return []
    raws = r.mget([K_DEV + i for i in ids])
    return [Presence.from_json(x) for x in raws if x]


def _rate_check(r, device_id: str, now: int) -> None:
    key = f"{K_RATE}{device_id}:{now // 60}"
    n = r.incr(key)
    if n == 1:
        r.expire(key, 120)
    if n > SIGNAL_RATE_PER_MIN:
        raise PeerError(429, "Too many signaling messages")


def post_signal(
    r,
    *,
    user_id: uuid.UUID,
    from_device: str,
    to_device: str,
    payload: Any,
    now: Optional[int] = None,
) -> None:
    now = int(now if now is not None else time.time())
    sender = require_owned_device(r, user_id, from_device)
    if from_device == to_device:
        raise PeerError(422, "Cannot signal yourself")
    target = get_presence(r, to_device)
    if not target:
        raise PeerError(404, "That machine is offline")
    _rate_check(r, from_device, now)
    envelope = json.dumps(
        {
            # Stamped by the server from the authenticated session, never
            # taken from the client: the receiver uses these to decide whose
            # key the inner signature must verify against.
            "from_device": sender.device_id,
            "from_user": sender.user_id,
            "received_at": now,
            "payload": payload,
        },
        separators=(",", ":"),
    )
    if len(envelope.encode()) > MAX_SIGNAL_BYTES:
        raise PeerError(413, "Signal too large")
    key = K_INBOX + to_device
    pipe = r.pipeline()
    pipe.rpush(key, envelope)
    pipe.ltrim(key, -INBOX_MAX, -1)
    pipe.expire(key, INBOX_TTL)
    pipe.execute()


def turn_credentials(secret: str, user_id: uuid.UUID, ttl: int, now: Optional[int] = None) -> dict:
    """coturn `use-auth-secret`: username = "<expiry>:<anything>",
    password = base64(HMAC-SHA1(secret, username))."""
    now = int(now if now is not None else time.time())
    username = f"{now + ttl}:{user_id}"
    digest = hmac.new(secret.encode(), username.encode(), hashlib.sha1).digest()
    return {"username": username, "credential": base64.b64encode(digest).decode(), "ttl": ttl}


def split_urls(value: str) -> list[str]:
    return [u.strip() for u in (value or "").split(",") if u.strip()]
