"""Keys, pairing codes and request signatures for server-to-server backup.

── Why signatures, not a shared token ─────────────────────────────────────
A bearer token sent with every request is a password that crosses the
network thousands of times a night, over hotel Wi-Fi. A signature proves
the satellite holds its private key without ever sending it, and binds
each request to its method, path, time and body: a captured request cannot
be replayed (timestamp + nonce) or edited (body hash).

The key pair is ECDSA over P-384 with SHA-384, from `cryptography`, which
the API already pins for Fernet — no new dependency, and open source
(Apache-2.0/BSD). P-384 rather than Ed25519 because it is the curve current
U.S. government guidance (CNSA) names as acceptable until post-quantum
signatures (ML-DSA) are available in the libraries we use; swapping later
only means re-pairing, since keys live in `sync_identity`/`sync_peers`.

── What is signed ─────────────────────────────────────────────────────────
    METHOD \\n PATH?QUERY \\n TIMESTAMP \\n NONCE \\n SHA256(BODY)

with the peer id in its own header. The primary looks up that peer's public
key, checks the signature, refuses a timestamp outside the allowed skew,
and refuses a nonce it has already seen (Redis, kept for twice the skew).
"""
import base64
import hashlib
import hmac
import logging
import secrets
from datetime import datetime, timezone
from typing import Optional

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.ec import (
    EllipticCurvePrivateKey, EllipticCurvePublicKey,
)
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..models.sync import SyncIdentity
from .secrets_service import decrypt_secret, encrypt_secret

logger = logging.getLogger(__name__)

HEADER_PEER = "X-FreeFrame-Sync-Peer"
HEADER_TIMESTAMP = "X-FreeFrame-Sync-Timestamp"
HEADER_NONCE = "X-FreeFrame-Sync-Nonce"
HEADER_SIGNATURE = "X-FreeFrame-Sync-Signature"

# Crockford base32 without the look-alikes (no I, L, O, U): a code that is
# read aloud over the phone or typed from a screen across the room.
_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
PAIRING_CODE_LENGTH = 12  # 60 bits, single use, valid for minutes.


class SyncIdentityUnreadable(Exception):
    """The stored private key cannot be decrypted (JWT_SECRET changed)."""


# ── this server's key ────────────────────────────────────────────────────────

_CURVE = ec.SECP384R1()
_SIG_ALG = ec.ECDSA(hashes.SHA384())


def _raw_public(pub: EllipticCurvePublicKey) -> str:
    """Base64 of the compressed point (49 bytes -> 68 characters)."""
    return base64.b64encode(
        pub.public_bytes(serialization.Encoding.X962, serialization.PublicFormat.CompressedPoint)
    ).decode()


def _raw_private(key: EllipticCurvePrivateKey) -> str:
    return base64.b64encode(
        key.private_bytes(
            serialization.Encoding.DER,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    ).decode()


def generate_private_key() -> EllipticCurvePrivateKey:
    return ec.generate_private_key(_CURVE)


def public_key_b64(key: EllipticCurvePrivateKey) -> str:
    return _raw_public(key.public_key())


def get_or_create_identity(db: Session) -> SyncIdentity:
    """This server's signing identity, created the first time it is needed.

    Race-safe: two first requests at once both try to insert id=1, one
    wins, the other re-reads the winner's row.
    """
    row = db.get(SyncIdentity, 1)
    if row is not None:
        return row
    key = generate_private_key()
    row = SyncIdentity(
        id=1,
        private_key_enc=encrypt_secret(_raw_private(key)),
        public_key=_raw_public(key.public_key()),
    )
    db.add(row)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        row = db.get(SyncIdentity, 1)
    return row


def load_private_key(identity: SyncIdentity) -> EllipticCurvePrivateKey:
    raw = decrypt_secret(identity.private_key_enc)
    if not raw:
        raise SyncIdentityUnreadable(
            "This server's sync key cannot be decrypted. JWT_SECRET has probably "
            "changed since pairing; remove the pairing and pair again."
        )
    return serialization.load_der_private_key(base64.b64decode(raw), password=None)


def public_key_from_b64(value: str) -> EllipticCurvePublicKey:
    """Parse a peer's key, refusing anything that is not a P-384 point."""
    raw = base64.b64decode(value, validate=True)
    if len(raw) != 49:
        raise ValueError("a compressed P-384 public key is 49 bytes")
    return EllipticCurvePublicKey.from_encoded_point(_CURVE, raw)


def fingerprint(public_key_b64: str) -> str:
    """A short, human-comparable form of a public key: 4 groups of 4.

    Shown on both servers after pairing so an admin can check they match.
    """
    digest = hashlib.sha256(base64.b64decode(public_key_b64)).hexdigest().upper()
    return "-".join(digest[i:i + 4] for i in range(0, 16, 4))


# ── pairing codes ───────────────────────────────────────────────────────────

def new_pairing_code() -> str:
    return "".join(secrets.choice(_CODE_ALPHABET) for _ in range(PAIRING_CODE_LENGTH))


def normalize_pairing_code(code: str) -> str:
    """Forgiving about how a person typed it: case, dashes, spaces, O/0, I/1."""
    cleaned = "".join(ch for ch in (code or "").upper() if ch.isalnum())
    return cleaned.replace("O", "0").replace("I", "1").replace("L", "1")


def hash_pairing_code(code: str) -> str:
    return hashlib.sha256(normalize_pairing_code(code).encode()).hexdigest()


def format_pairing_code(code: str) -> str:
    return "-".join(code[i:i + 4] for i in range(0, len(code), 4))


# ── request signatures ──────────────────────────────────────────────────────

def body_digest(body: bytes) -> str:
    return hashlib.sha256(body or b"").hexdigest()


def signing_string(method: str, path_qs: str, timestamp: str, nonce: str, body: bytes) -> bytes:
    return "\n".join([method.upper(), path_qs, timestamp, nonce, body_digest(body)]).encode()


def sign_request(
    key: EllipticCurvePrivateKey,
    peer_id: str,
    method: str,
    path_qs: str,
    body: bytes,
    now: Optional[datetime] = None,
    clock_offset: int = 0,
) -> dict:
    """The four headers that authenticate one request.

    `clock_offset` (seconds) is added to this server's clock: the primary's
    time minus ours, learned from a `clock_skew` refusal.
    """
    ts = str(int((now or datetime.now(timezone.utc)).timestamp()) + int(clock_offset))
    nonce = secrets.token_hex(16)
    sig = key.sign(signing_string(method, path_qs, ts, nonce, body), _SIG_ALG)
    return {
        HEADER_PEER: peer_id,
        HEADER_TIMESTAMP: ts,
        HEADER_NONCE: nonce,
        HEADER_SIGNATURE: base64.b64encode(sig).decode(),
    }


class SignatureRejected(Exception):
    """Why a signed request was refused. The message is for logs only."""


class ClockSkew(SignatureRejected):
    """The request is outside the allowed time window.

    Its own type because it has a fix the satellite can apply by itself: a
    travelling box with a flat clock battery, or on hotel Wi-Fi that blocks
    NTP, can learn the primary's time and sign with that instead.
    """


def verify_request(
    public_key_b64: str,
    method: str,
    path_qs: str,
    body: bytes,
    timestamp: str,
    nonce: str,
    signature_b64: str,
    max_skew_seconds: int,
    now: Optional[datetime] = None,
) -> None:
    """Raise SignatureRejected unless the request is authentic and fresh.

    Replay (a nonce seen before) is the caller's check, because it needs
    shared state; everything that only needs the request itself is here.
    """
    try:
        ts = int(timestamp)
    except (TypeError, ValueError):
        raise SignatureRejected("bad timestamp")
    current = int((now or datetime.now(timezone.utc)).timestamp())
    if abs(current - ts) > max_skew_seconds:
        raise ClockSkew(f"timestamp outside allowed skew ({current - ts}s)")
    if not nonce or len(nonce) > 64:
        raise SignatureRejected("bad nonce")
    try:
        sig = base64.b64decode(signature_b64 or "", validate=True)
        public_key_from_b64(public_key_b64).verify(
            sig, signing_string(method, path_qs, timestamp, nonce, body), _SIG_ALG
        )
    except (InvalidSignature, ValueError, TypeError):
        raise SignatureRejected("signature does not verify")


def constant_time_equal(a: str, b: str) -> bool:
    return hmac.compare_digest((a or "").encode(), (b or "").encode())


# ── file hashes ─────────────────────────────────────────────────────────────

def sha256_of_body(body, *, chunk_bytes: int) -> tuple[str, int]:
    """(hex SHA-256, bytes read) of a streaming body, read to the end.

    Both servers use exactly this over what is in THEIR OWN storage: the
    satellite over the original it is about to send, the primary over the
    object it ended up storing. Equal digests of equal length are the only
    thing that marks a file backed up.
    """
    h = hashlib.sha256()
    total = 0
    while True:
        chunk = body.read(chunk_bytes)
        if not chunk:
            break
        h.update(chunk)
        total += len(chunk)
    return h.hexdigest(), total


def sha256_of_object(s3_key: str) -> tuple[str, int]:
    """SHA-256 of one stored object, streamed; never holds it in memory."""
    from ..config import settings
    from . import s3_service

    client = s3_service.get_s3_client()
    obj = client.get_object(Bucket=settings.s3_bucket, Key=s3_key)
    body = obj["Body"]
    try:
        digest, read = sha256_of_body(body, chunk_bytes=settings.sync_hash_chunk_bytes)
    finally:
        try:
            body.close()
        except Exception:  # noqa: BLE001
            pass
    length = obj.get("ContentLength")
    if length is not None and int(length) != read:
        raise IOError(f"read {read} bytes of {s3_key} but the store says {length}")
    return digest, read
