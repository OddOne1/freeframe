"""Settings → Admin → Server sync: what a superadmin sees and does.

The same page works on either kind of server. On a PRIMARY the admin makes
pairing codes, sees satellites, and approves or rejects the projects they
want to back up. On a SATELLITE the admin pairs with a primary, picks where
each local project goes, and watches files go across.
"""
import uuid
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import func
from sqlalchemy.orm import Session

from ..database import get_db
from ..models.project import Project
from ..models.sync import (
    SyncIncomingFile, SyncOutgoingFile, SyncOutgoingStatus,
    SyncPeer, SyncPeerRole, SyncPeerStatus, SyncProjectLink,
)
from ..models.user import User
from ..services import sync_crypto, sync_primary, sync_satellite
from .users import require_admin

router = APIRouter(prefix="/admin/sync", tags=["server-sync"])


def _peer_out(p: SyncPeer) -> dict:
    return {
        "id": str(p.id),
        "role": p.role.value,
        "status": p.status.value,
        "name": p.name,
        "base_url": p.base_url,
        "fingerprint": sync_crypto.fingerprint(p.public_key),
        "created_at": p.created_at.isoformat() if p.created_at else None,
        "last_contact_at": p.last_contact_at.isoformat() if p.last_contact_at else None,
        "last_error": p.last_error,
    }


def _link_out(link: SyncProjectLink, progress: Optional[dict] = None) -> dict:
    out = {
        "id": str(link.id),
        "peer_id": str(link.peer_id),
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
    if progress is not None:
        out["progress"] = progress
    return out


@router.get("")
def status(db: Session = Depends(get_db), admin: User = Depends(require_admin)):
    identity = sync_crypto.get_or_create_identity(db)
    peers = db.query(SyncPeer).filter(SyncPeer.status == SyncPeerStatus.active).order_by(SyncPeer.created_at).all()
    primary = next((p for p in peers if p.role == SyncPeerRole.primary), None)
    satellites = [p for p in peers if p.role == SyncPeerRole.satellite]

    out = {
        "fingerprint": sync_crypto.fingerprint(identity.public_key),
        "primary": None,
        "satellites": [],
    }

    if primary is not None:
        # Queue anything new first, so "safe to wipe" never says yes about a
        # project with a file the worker has not picked up yet.
        sync_satellite.enqueue_new_files(db, primary)
        progress = sync_satellite.project_progress(db, primary)
        links = {l.satellite_project_id: l for l in db.query(SyncProjectLink).filter(SyncProjectLink.peer_id == primary.id).all()}
        projects = (
            db.query(Project)
            .filter(Project.deleted_at.is_(None))
            .order_by(Project.name)
            .all()
        )
        problems = (
            db.query(SyncOutgoingFile)
            .filter(
                SyncOutgoingFile.peer_id == primary.id,
                SyncOutgoingFile.status.in_([SyncOutgoingStatus.failed, SyncOutgoingStatus.skipped]),
            )
            .order_by(SyncOutgoingFile.updated_at.desc())
            .limit(50)
            .all()
        )
        current = (
            db.query(SyncOutgoingFile)
            .filter(SyncOutgoingFile.peer_id == primary.id, SyncOutgoingFile.status == SyncOutgoingStatus.uploading)
            .first()
        )
        out["primary"] = {
            **_peer_out(primary),
            "projects": [
                {
                    "id": str(p.id),
                    "name": p.name,
                    "link": _link_out(links[p.id], progress.get(str(links[p.id].id))) if p.id in links else None,
                }
                for p in projects
            ],
            "current_file": _outgoing_out(db, current) if current else None,
            "problems": [_outgoing_out(db, r) for r in problems],
        }

    for sat in satellites:
        links = db.query(SyncProjectLink).filter(SyncProjectLink.peer_id == sat.id).order_by(SyncProjectLink.created_at).all()
        received = dict(
            db.query(SyncIncomingFile.status, func.count(SyncIncomingFile.id))
            .filter(SyncIncomingFile.peer_id == sat.id)
            .group_by(SyncIncomingFile.status)
            .all()
        )
        out["satellites"].append({
            **_peer_out(sat),
            "links": [_link_out(l) for l in links],
            "files": {k.value: int(v) for k, v in received.items()},
        })
    return out


def _outgoing_out(db: Session, row: SyncOutgoingFile) -> dict:
    from ..models.asset import MediaFile
    media = db.query(MediaFile).filter(MediaFile.id == row.media_file_id).first()
    return {
        "id": str(row.id),
        "link_id": str(row.link_id),
        "filename": media.original_filename if media else None,
        "status": row.status.value,
        "size_bytes": row.size_bytes,
        "bytes_sent": row.bytes_sent,
        "attempts": row.attempts,
        "last_error": row.last_error,
    }


# ── primary side ────────────────────────────────────────────────────────────

@router.post("/pairing-code")
def pairing_code(db: Session = Depends(get_db), admin: User = Depends(require_admin)):
    identity = sync_crypto.get_or_create_identity(db)
    code, expires = sync_primary.create_pairing_code(db, admin)
    return {
        "code": sync_crypto.format_pairing_code(code),
        "expires_at": expires.isoformat(),
        "fingerprint": sync_crypto.fingerprint(identity.public_key),
    }


class LinkDecision(BaseModel):
    target_project_id: Optional[uuid.UUID] = None
    new_name: Optional[str] = Field(default=None, max_length=255)


def _incoming_link(db: Session, link_id: uuid.UUID) -> SyncProjectLink:
    link = (
        db.query(SyncProjectLink)
        .join(SyncPeer, SyncPeer.id == SyncProjectLink.peer_id)
        .filter(SyncProjectLink.id == link_id, SyncPeer.role == SyncPeerRole.satellite)
        .first()
    )
    if link is None:
        raise HTTPException(status_code=404, detail="Link not found")
    return link


@router.post("/links/{link_id}/approve")
def approve(link_id: uuid.UUID, body: LinkDecision, db: Session = Depends(get_db), admin: User = Depends(require_admin)):
    link = _incoming_link(db, link_id)
    return _link_out(sync_primary.approve_link(db, link, admin, body.target_project_id, body.new_name))


@router.post("/links/{link_id}/reject")
def reject(link_id: uuid.UUID, db: Session = Depends(get_db), admin: User = Depends(require_admin)):
    link = _incoming_link(db, link_id)
    return _link_out(sync_primary.reject_link(db, link, admin))


# ── satellite side ──────────────────────────────────────────────────────────

class PairBody(BaseModel):
    primary_url: str = Field(min_length=8, max_length=1024)
    code: str = Field(min_length=4, max_length=64)
    name: str = Field(min_length=1, max_length=255)


@router.post("/pair")
def pair(body: PairBody, db: Session = Depends(get_db), admin: User = Depends(require_admin)):
    peer = sync_satellite.pair_with_primary(db, admin, body.primary_url, body.code, body.name)
    return _peer_out(peer)


def _primary(db: Session) -> SyncPeer:
    peer = sync_satellite.active_primary(db)
    if peer is None:
        raise HTTPException(status_code=409, detail="This server is not paired with a primary.")
    return peer


@router.get("/primary/projects")
def primary_projects(db: Session = Depends(get_db), admin: User = Depends(require_admin)):
    peer = _primary(db)
    client = sync_satellite.client_for(db, peer)
    try:
        return client.request("GET", "/sync/projects")
    except sync_satellite.PrimaryUnreachable as e:
        raise HTTPException(status_code=502, detail={"code": "primary_unreachable", "message": f"Could not reach the primary: {e}"})
    except sync_satellite.PrimaryRefused as e:
        raise HTTPException(status_code=502, detail={"code": e.code, "message": e.message})
    finally:
        client.close()


class ProposeBody(BaseModel):
    satellite_project_id: uuid.UUID
    target_project_id: Optional[uuid.UUID] = None
    new_name: Optional[str] = Field(default=None, max_length=255)


@router.put("/links")
def propose(body: ProposeBody, db: Session = Depends(get_db), admin: User = Depends(require_admin)):
    peer = _primary(db)
    client = sync_satellite.client_for(db, peer)
    try:
        link = sync_satellite.propose_link(db, peer, client, body.satellite_project_id, body.target_project_id, body.new_name)
    finally:
        client.close()
    return _link_out(link)


@router.delete("/links/{link_id}", status_code=204)
def remove(link_id: uuid.UUID, db: Session = Depends(get_db), admin: User = Depends(require_admin)):
    peer = _primary(db)
    link = db.query(SyncProjectLink).filter(SyncProjectLink.id == link_id, SyncProjectLink.peer_id == peer.id).first()
    if link is None:
        raise HTTPException(status_code=404, detail="Link not found")
    client = sync_satellite.client_for(db, peer)
    try:
        sync_satellite.remove_link(db, peer, client, link)
    finally:
        client.close()


@router.post("/run", status_code=202)
def run_now(db: Session = Depends(get_db), admin: User = Depends(require_admin)):
    """Start a push run now instead of within the minute."""
    _primary(db)
    from ..tasks.celery_app import send_task_safe
    from ..tasks.sync_tasks import sync_push_tick
    send_task_safe(sync_push_tick)
    return {"queued": True}


@router.post("/files/{file_id}/retry")
def retry(file_id: uuid.UUID, db: Session = Depends(get_db), admin: User = Depends(require_admin)):
    row = db.query(SyncOutgoingFile).filter(SyncOutgoingFile.id == file_id).first()
    if row is None:
        raise HTTPException(status_code=404, detail="File not found")
    row.status = SyncOutgoingStatus.pending
    row.attempts = 0
    row.last_error = None
    db.commit()
    return _outgoing_out(db, row)


# ── either side ─────────────────────────────────────────────────────────────

@router.delete("/peers/{peer_id}", status_code=204)
def unpair(peer_id: uuid.UUID, db: Session = Depends(get_db), admin: User = Depends(require_admin)):
    """End a pairing. Files already copied stay where they are, on both
    servers. To pair again, make a new code."""
    peer = db.query(SyncPeer).filter(SyncPeer.id == peer_id, SyncPeer.status == SyncPeerStatus.active).first()
    if peer is None:
        raise HTTPException(status_code=404, detail="Pairing not found")
    sync_primary.revoke_peer(db, peer)


@router.get("/projects")
def local_projects(db: Session = Depends(get_db), admin: User = Depends(require_admin)):
    """Every live project on THIS server, for the approve-into picker.
    `/projects` lists only the admin's own memberships."""
    return [{"id": str(p.id), "name": p.name} for p in sync_primary.live_projects(db)]
