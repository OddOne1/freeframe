"""Endpoints a SATELLITE server calls on its primary.

Every route except `/sync/pair` requires a request signed with the
satellite's key (services/sync_crypto). There is no user and no bearer
token: the satellite authenticates as itself, and only to do the handful of
things below. It can list project names (to offer a target), propose a
link, and send files into projects the primary's admin approved. It cannot
read, list or change anything else.

The signed path is the route path as this app sees it (`/sync/...`), so a
reverse proxy that strips `/api` in front of the API does not break it.
"""
import logging
import uuid
from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from ..config import settings
from ..database import get_db
from ..models.sync import SyncPeer, SyncPeerRole, SyncPeerStatus, SyncProjectLink
from ..services import sync_crypto, sync_primary

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/sync", tags=["server-sync"])


def _unauthorized() -> HTTPException:
    # One answer for every reason, so a prober learns nothing.
    return HTTPException(status_code=401, detail={"code": "sync_unauthorized", "message": "Not a paired satellite."})


def _nonce_is_fresh(peer_id: str, nonce: str) -> bool:
    """True the first time a nonce is seen for this peer, within the window.

    Fails CLOSED: if Redis is unreachable the request is refused, because a
    replay check that silently stops checking is worse than a retry.
    """
    from ..services.redis_service import get_redis
    try:
        ttl = max(60, settings.sync_signature_max_skew_seconds * 2)
        return bool(get_redis().set(f"sync:nonce:{peer_id}:{nonce}", "1", nx=True, ex=ttl))
    except Exception:  # noqa: BLE001
        logger.warning("sync: nonce store unreachable; refusing request", exc_info=True)
        return False


async def signed_satellite(request: Request, db: Session = Depends(get_db)) -> SyncPeer:
    h = request.headers
    peer_id = h.get(sync_crypto.HEADER_PEER)
    try:
        peer_uuid = uuid.UUID(peer_id or "")
    except ValueError:
        raise _unauthorized()
    peer = db.query(SyncPeer).filter(SyncPeer.id == peer_uuid).first()
    if peer is None or peer.role != SyncPeerRole.satellite or peer.status != SyncPeerStatus.active:
        raise _unauthorized()

    body = await request.body()
    path_qs = request.url.path + (f"?{request.url.query}" if request.url.query else "")
    try:
        sync_crypto.verify_request(
            peer.public_key, request.method, path_qs, body,
            h.get(sync_crypto.HEADER_TIMESTAMP, ""), h.get(sync_crypto.HEADER_NONCE, ""),
            h.get(sync_crypto.HEADER_SIGNATURE, ""),
            max_skew_seconds=settings.sync_signature_max_skew_seconds,
        )
    except sync_crypto.ClockSkew as e:
        # Only ever said to a KNOWN peer id, and the server's time is no
        # secret: it is what lets a satellite with a wrong clock heal itself.
        logger.warning("sync: refused request from peer %s: %s", peer.id, e)
        raise HTTPException(status_code=401, detail={
            "code": "clock_skew",
            "message": "This server's clock and the primary's differ by more than "
                       f"{settings.sync_signature_max_skew_seconds} seconds.",
            "server_time": int(datetime.now(timezone.utc).timestamp()),
        })
    except sync_crypto.SignatureRejected as e:
        logger.warning("sync: refused request from peer %s: %s", peer.id, e)
        raise _unauthorized()
    if not _nonce_is_fresh(str(peer.id), h.get(sync_crypto.HEADER_NONCE, "")):
        logger.warning("sync: refused replayed request from peer %s", peer.id)
        raise _unauthorized()

    peer.last_contact_at = datetime.now(timezone.utc)
    db.commit()
    return peer


# ── pairing (the one unsigned route) ─────────────────────────────────────────

class PairRequest(BaseModel):
    code: str = Field(min_length=4, max_length=64)
    satellite_name: str = Field(min_length=1, max_length=255)
    satellite_public_key: str = Field(min_length=10, max_length=128)
    satellite_peer_id: uuid.UUID


@router.post("/pair")
def pair(body: PairRequest, db: Session = Depends(get_db)):
    from ..routers.site_settings import _get_or_create_settings

    peer = sync_primary.accept_pairing(
        db, body.code, body.satellite_name, body.satellite_public_key, body.satellite_peer_id,
    )
    identity = sync_crypto.get_or_create_identity(db)
    name = getattr(_get_or_create_settings(db), "org_name", None) or "FreeFrame"
    logger.info("sync: paired satellite %s (%s)", peer.id, peer.name)
    return {
        "peer_id": str(peer.id),
        "primary_name": name,
        "primary_public_key": identity.public_key,
        "primary_fingerprint": sync_crypto.fingerprint(identity.public_key),
    }


# ── signed routes ───────────────────────────────────────────────────────────

@router.get("/hello")
def hello(peer: SyncPeer = Depends(signed_satellite)):
    return {"ok": True, "peer_id": str(peer.id), "name": peer.name}


@router.get("/projects")
def projects(peer: SyncPeer = Depends(signed_satellite), db: Session = Depends(get_db)):
    return [{"id": str(p.id), "name": p.name} for p in sync_primary.live_projects(db)]


def _link_out(link: SyncProjectLink) -> dict:
    return {
        "id": str(link.id),
        "satellite_project_id": str(link.satellite_project_id),
        "satellite_project_name": link.satellite_project_name,
        "requested_primary_project_id": str(link.requested_primary_project_id) if link.requested_primary_project_id else None,
        "requested_new_name": link.requested_new_name,
        "primary_project_id": str(link.primary_project_id) if link.primary_project_id else None,
        "primary_project_name": link.primary_project_name,
        "status": link.status.value,
        "decided_at": link.decided_at.isoformat() if link.decided_at else None,
        "decided_by_name": link.decided_by_name,
    }


class LinkProposal(BaseModel):
    satellite_project_id: uuid.UUID
    satellite_project_name: str = Field(min_length=1, max_length=255)
    target_project_id: Optional[uuid.UUID] = None
    new_name: Optional[str] = Field(default=None, max_length=255)


@router.put("/links")
def put_link(body: LinkProposal, peer: SyncPeer = Depends(signed_satellite), db: Session = Depends(get_db)):
    link = sync_primary.propose_link(
        db, peer, body.satellite_project_id, body.satellite_project_name,
        body.target_project_id, body.new_name,
    )
    return _link_out(link)


@router.get("/links")
def get_links(peer: SyncPeer = Depends(signed_satellite), db: Session = Depends(get_db)):
    links = db.query(SyncProjectLink).filter(SyncProjectLink.peer_id == peer.id).all()
    return [_link_out(l) for l in links]


class FolderEntry(BaseModel):
    id: uuid.UUID
    name: str = Field(max_length=255)


class BeginFile(BaseModel):
    satellite_project_id: uuid.UUID
    satellite_asset_id: uuid.UUID
    satellite_version_id: uuid.UUID
    satellite_media_file_id: uuid.UUID
    asset_name: str = Field(min_length=1, max_length=255)
    asset_type: Optional[str] = Field(default=None, max_length=32)
    original_filename: str = Field(min_length=1, max_length=500)
    mime_type: str = Field(min_length=1, max_length=100)
    size_bytes: int = Field(gt=0)
    sha256: str = Field(min_length=64, max_length=64)
    folder_path: list[FolderEntry] = Field(default_factory=list, max_length=64)


@router.post("/files/begin")
def begin_file(body: BeginFile, peer: SyncPeer = Depends(signed_satellite), db: Session = Depends(get_db)):
    req = body.model_dump()
    req["folder_path"] = [{"id": f.id, "name": f.name} for f in body.folder_path]
    return sync_primary.begin_file(db, peer, req)


class PresignRequest(BaseModel):
    part_numbers: list[int] = Field(min_length=1, max_length=100)


@router.post("/files/{incoming_id}/presign")
def presign(incoming_id: uuid.UUID, body: PresignRequest, peer: SyncPeer = Depends(signed_satellite), db: Session = Depends(get_db)):
    return sync_primary.presign_parts(db, peer, incoming_id, body.part_numbers)


@router.post("/files/{incoming_id}/complete")
def complete(incoming_id: uuid.UUID, peer: SyncPeer = Depends(signed_satellite), db: Session = Depends(get_db)):
    return sync_primary.complete_file(db, peer, incoming_id)


@router.get("/files/{incoming_id}")
def file_status(incoming_id: uuid.UUID, peer: SyncPeer = Depends(signed_satellite), db: Session = Depends(get_db)):
    return sync_primary.get_file(db, peer, incoming_id)


@router.delete("/links/{satellite_project_id}", status_code=204)
def delete_link(satellite_project_id: uuid.UUID, peer: SyncPeer = Depends(signed_satellite), db: Session = Depends(get_db)):
    sync_primary.remove_link(db, peer, satellite_project_id)
