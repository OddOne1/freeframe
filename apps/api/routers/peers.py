"""Discovery + signaling for direct machine-to-machine transfers.

See services/peer_service.py for the model. The short version: these
endpoints introduce two desktop apps to each other and carry their signed
WebRTC handshake. File bytes never pass through here.
"""

from __future__ import annotations

import json
import uuid
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.security import HTTPAuthorizationCredentials
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from ..config import settings
from ..database import SessionLocal, get_db
from ..middleware.auth import bearer_scheme, get_current_user
from ..models.user import User, UserStatus
from ..services import peer_service as ps
from ..services.redis_service import get_redis

router = APIRouter(prefix="/peers", tags=["peers"])

#: Longest a /signals long-poll is held open. Below the usual 60 s proxy
#: idle timeout (Traefik, Cloudflare) with room to spare.
MAX_WAIT_SECONDS = 25

_async_redis = None


def get_async_redis():
    global _async_redis
    if _async_redis is None:
        import redis.asyncio as aioredis

        _async_redis = aioredis.from_url(settings.redis_url, decode_responses=True)
    return _async_redis


def _raise(e: ps.PeerError):
    raise HTTPException(status_code=e.status, detail=e.detail)


def require_enabled():
    if not settings.peer_transfers_enabled:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Machine transfers are turned off on this server",
        )


def current_user_id_released(
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
) -> uuid.UUID:
    """Authenticate exactly like `get_current_user`, then give the database
    connection back BEFORE the handler runs.

    `/signals` is a 25-second long-poll held by every running app. Going
    through `Depends(get_db)` would pin one pooled connection per online
    machine for the whole wait — a handful of idle desktops would starve the
    API. The checks (token type, deactivation, token_version) are the same
    function, so they cannot drift.
    """
    db = SessionLocal()
    try:
        return get_current_user(credentials=credentials, db=db).id
    finally:
        db.close()


class PresenceIn(BaseModel):
    device_id: str = Field(..., min_length=22, max_length=22)
    public_key: str = Field(..., max_length=64)
    device_name: str = Field("", max_length=200)
    app_version: str = Field("", max_length=64)
    relay_capable: bool = False
    shared_folders: int = Field(0, ge=0, le=1000)
    ts: int
    signature: str = Field(..., max_length=128)


class PeerOut(BaseModel):
    device_id: str
    device_name: str
    public_key: str
    user_id: str
    user_name: str
    user_email: str
    is_self_user: bool
    app_version: str
    relay_capable: bool
    shared_folders: int = 0
    seen_at: int


class SignalIn(BaseModel):
    from_device: str = Field(..., min_length=22, max_length=22)
    to_device: str = Field(..., min_length=22, max_length=22)
    payload: Any


class WithdrawIn(BaseModel):
    device_id: str = Field(..., min_length=22, max_length=22)


@router.get("/config")
def peer_config(
    current_user: User = Depends(get_current_user),
):
    """What the app needs to know before it shows the Machines panel at all,
    and the ICE servers for a connection.

    TURN credentials are minted per request and time-limited; the relay only
    ever forwards DTLS ciphertext between the two apps.
    """
    if not settings.peer_transfers_enabled:
        return {"enabled": False, "ice_servers": [], "relay_available": False}
    servers: list[dict] = []
    stun = ps.split_urls(settings.peer_stun_urls)
    if stun:
        servers.append({"urls": stun})
    turn = ps.split_urls(settings.peer_turn_urls)
    relay_available = bool(turn and settings.peer_turn_secret)
    if relay_available:
        creds = ps.turn_credentials(
            settings.peer_turn_secret, current_user.id, settings.peer_turn_ttl_seconds
        )
        servers.append({"urls": turn, "username": creds["username"], "credential": creds["credential"]})
    return {"enabled": True, "ice_servers": servers, "relay_available": relay_available}


@router.post("/presence", dependencies=[Depends(require_enabled)])
def announce_presence(
    body: PresenceIn,
    current_user: User = Depends(get_current_user),
):
    try:
        p = ps.announce(
            get_redis(),
            user_id=current_user.id,
            public_key_b64=body.public_key,
            device_id=body.device_id,
            device_name=body.device_name,
            ts=body.ts,
            signature=body.signature,
            app_version=body.app_version,
            relay_capable=body.relay_capable,
            shared_folders=body.shared_folders,
        )
    except ps.PeerError as e:
        _raise(e)
    return {"ok": True, "ttl": ps.PRESENCE_TTL, "device_id": p.device_id}


@router.post("/presence/withdraw", dependencies=[Depends(require_enabled)])
def withdraw_presence(
    body: WithdrawIn,
    current_user: User = Depends(get_current_user),
):
    ps.withdraw(get_redis(), user_id=current_user.id, device_id=body.device_id)
    return {"ok": True}


@router.get("", response_model=list[PeerOut], dependencies=[Depends(require_enabled)])
def list_peers(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    online = ps.list_online(get_redis())
    if not online:
        return []
    ids = {uuid.UUID(p.user_id) for p in online}
    users = {
        str(u.id): u
        for u in db.query(User)
        .filter(User.id.in_(ids), User.deleted_at.is_(None), User.status == UserStatus.active)
        .all()
    }
    out = []
    for p in online:
        u = users.get(p.user_id)
        if not u:
            # Deactivated or deleted since its last heartbeat.
            continue
        name = " ".join(x for x in [u.first_name, u.last_name] if x) or u.email
        out.append(
            PeerOut(
                device_id=p.device_id,
                device_name=p.device_name,
                public_key=p.public_key,
                user_id=p.user_id,
                user_name=name,
                user_email=u.email,
                is_self_user=p.user_id == str(current_user.id),
                app_version=p.app_version,
                relay_capable=p.relay_capable,
                shared_folders=p.shared_folders,
                seen_at=p.seen_at,
            )
        )
    out.sort(key=lambda x: (not x.is_self_user, x.user_name.lower(), x.device_name.lower()))
    return out


@router.post("/signal", dependencies=[Depends(require_enabled)])
def send_signal(
    body: SignalIn,
    current_user: User = Depends(get_current_user),
):
    try:
        ps.post_signal(
            get_redis(),
            user_id=current_user.id,
            from_device=body.from_device,
            to_device=body.to_device,
            payload=body.payload,
        )
    except ps.PeerError as e:
        _raise(e)
    return {"ok": True}


@router.get("/signals", dependencies=[Depends(require_enabled)])
async def receive_signals(
    device_id: str = Query(..., min_length=22, max_length=22),
    wait: int = Query(MAX_WAIT_SECONDS, ge=0, le=MAX_WAIT_SECONDS),
    user_id: uuid.UUID = Depends(current_user_id_released),
):
    """Long-poll this device's inbox. Returns as soon as anything is queued,
    or an empty list after `wait` seconds."""
    try:
        ps.require_owned_device(get_redis(), user_id, device_id)
    except ps.PeerError as e:
        _raise(e)
    ar = get_async_redis()
    key = ps.K_INBOX + device_id
    messages: list[Any] = []
    first: Optional[Any] = None
    if wait > 0:
        first = await ar.blpop([key], timeout=wait)
        if first:
            messages.append(json.loads(first[1]))
    # Drain whatever else arrived in the same burst (trickle ICE), bounded.
    for _ in range(ps.INBOX_MAX):
        raw = await ar.lpop(key)
        if raw is None:
            break
        messages.append(json.loads(raw))
    return {"messages": messages}

