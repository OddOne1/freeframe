"""The SATELLITE's half of server-to-server backup.

A satellite is a FreeFrame server that travels: a small SSD box on a
production that is switched off between shoots and plugged in at night.
Whenever it is on and can reach its primary, the push worker
(tasks/sync_tasks.sync_push_tick, every minute) does this, in order:

1. Pull the primary's decisions on project links (approved / rejected).
2. Queue every original in an approved project that is not queued yet.
3. Check files the primary is still verifying.
4. Send queued files ONE AT A TIME, oldest first, until the queue is empty,
   the run's time budget is spent, or the primary stops answering.

Every step is safe to interrupt at any byte. A file's state lives in
`sync_outgoing_files` and the primary's open multipart upload, so after a
power cut the next run asks the primary which parts it already has and
sends only the rest.

Nothing is ever deleted here. "Safe to wipe" is shown per project once
every file in it is `backed_up` — confirmed by the primary's own SHA-256 of
what it stored.
"""
import logging
import time
import uuid
from datetime import datetime, timezone
from typing import Optional
from urllib.parse import urlparse

import httpx
from fastapi import HTTPException
from sqlalchemy import true
from sqlalchemy.orm import Session

from ..config import settings
from ..models.asset import Asset, AssetType, AssetVersion, MediaFile
from ..models.folder import Folder
from ..models.project import Project
from ..models.sync import (
    SyncLinkStatus, SyncOutgoingFile, SyncOutgoingStatus, SyncPeer, SyncPeerRole,
    SyncPeerStatus, SyncProjectLink,
)
from ..models.user import User
from . import s3_service, sync_crypto

logger = logging.getLogger(__name__)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _err(status: int, code: str, message: str) -> HTTPException:
    return HTTPException(status_code=status, detail={"code": code, "message": message})


class PrimaryUnreachable(Exception):
    """The network or the primary is down. Not the file's fault: stop the
    run, keep every file's attempt count, try again next tick."""


class PrimaryRefused(Exception):
    """The primary answered with an error about this request."""

    def __init__(self, status: int, code: str, message: str):
        super().__init__(f"{status} {code}: {message}")
        self.status = status
        self.code = code
        self.message = message


# ── talking to the primary ──────────────────────────────────────────────────

def normalize_primary_url(url: str) -> str:
    url = (url or "").strip().rstrip("/")
    parsed = urlparse(url)
    if parsed.scheme not in ("https", "http") or not parsed.netloc:
        raise _err(400, "bad_url", "Enter the primary's full address, e.g. https://frame.example.com/api")
    if parsed.scheme == "http" and not settings.sync_allow_insecure_http:
        raise _err(
            400, "https_required",
            "The primary's address must start with https://. (An admin can allow "
            "http for a cable or trusted LAN with SYNC_ALLOW_INSECURE_HTTP.)",
        )
    if parsed.username or parsed.password:
        raise _err(400, "bad_url", "Do not put a user name or password in the address.")
    return url


class PrimaryClient:
    """Signed requests from this satellite to its primary."""

    def __init__(self, peer: SyncPeer, key, http: Optional[httpx.Client] = None):
        self.peer = peer
        self.key = key
        # Never follow redirects: a hotel Wi-Fi login page answers with one,
        # and a redirected signed request would not verify anyway.
        self.http = http or httpx.Client(timeout=settings.sync_http_timeout_seconds, follow_redirects=False)
        # The primary's clock minus ours, in seconds (see ClockSkew).
        self.clock_offset = 0

    def close(self):
        self.http.close()

    def request(self, method: str, path: str, json_body=None, _retried: bool = False):
        import json as _json

        body = b"" if json_body is None else _json.dumps(json_body, separators=(",", ":")).encode()
        headers = sync_crypto.sign_request(
            self.key, str(self.peer.remote_peer_id), method, path, body, clock_offset=self.clock_offset,
        )
        if body:
            headers["Content-Type"] = "application/json"
        try:
            resp = self.http.request(method, self.peer.base_url + path, content=body, headers=headers)
        except httpx.HTTPError as e:
            raise PrimaryUnreachable(str(e)) from e
        if 300 <= resp.status_code < 400:
            raise PrimaryUnreachable(
                f"got a redirect ({resp.status_code}) instead of the primary. On hotel or "
                "venue Wi-Fi this is usually a login page: sign in to the Wi-Fi once from "
                "any browser on this network."
            )
        if resp.status_code >= 500 and resp.status_code not in (507,):
            raise PrimaryUnreachable(f"primary answered {resp.status_code}")
        detail = None
        if resp.status_code >= 400:
            code, message = "error", resp.text[:500]
            try:
                detail = resp.json().get("detail")
                if isinstance(detail, dict):
                    code = detail.get("code") or code
                    message = detail.get("message") or message
                elif isinstance(detail, str):
                    message = detail
            except Exception:  # noqa: BLE001
                pass
            if code == "clock_skew" and isinstance(detail, dict) and not _retried:
                # Learn the primary's time and sign with it from now on.
                try:
                    self.clock_offset = int(detail["server_time"]) - int(time.time())
                except (KeyError, TypeError, ValueError):
                    pass
                else:
                    logger.warning("sync: this server's clock is %+ds off the primary's; compensating",
                                   self.clock_offset)
                    return self.request(method, path, json_body, _retried=True)
            raise PrimaryRefused(resp.status_code, code, message)
        if resp.status_code == 204 or not resp.content:
            return None
        try:
            return resp.json()
        except ValueError:
            raise PrimaryUnreachable(
                "got a web page instead of the primary's answer. On hotel or venue Wi-Fi "
                "this is usually a login page: sign in to the Wi-Fi once from any browser "
                "on this network. Otherwise check the primary's address."
            )

    def put_part(self, url: str, data: bytes) -> None:
        try:
            resp = self.http.put(url, content=data, timeout=settings.sync_part_timeout_seconds)
        except httpx.HTTPError as e:
            raise PrimaryUnreachable(str(e)) from e
        if resp.status_code >= 300:
            raise PrimaryUnreachable(f"storage refused a part: {resp.status_code} {resp.text[:200]}")


def client_for(db: Session, peer: SyncPeer) -> PrimaryClient:
    identity = sync_crypto.get_or_create_identity(db)
    return PrimaryClient(peer, sync_crypto.load_private_key(identity))


def active_primary(db: Session) -> Optional[SyncPeer]:
    return (
        db.query(SyncPeer)
        .filter(SyncPeer.role == SyncPeerRole.primary, SyncPeer.status == SyncPeerStatus.active)
        .order_by(SyncPeer.created_at)
        .first()
    )


# ── pairing ─────────────────────────────────────────────────────────────────

def pair_with_primary(
    db: Session, admin: User, primary_url: str, code: str, satellite_name: str,
    http: Optional[httpx.Client] = None,
) -> SyncPeer:
    """Pair this server, as a satellite, with a primary. Done once.

    One primary per satellite: a satellite's whole point is "where my files
    go", and two would need rules about which file goes where.
    """
    if active_primary(db) is not None:
        raise _err(409, "already_paired", "This server already has a primary. Remove it first.")
    url = normalize_primary_url(primary_url)
    identity = sync_crypto.get_or_create_identity(db)
    local_id = uuid.uuid4()
    client = http or httpx.Client(timeout=settings.sync_http_timeout_seconds, follow_redirects=False)
    try:
        resp = client.post(url + "/sync/pair", json={
            "code": code,
            "satellite_name": satellite_name,
            "satellite_public_key": identity.public_key,
            "satellite_peer_id": str(local_id),
        })
    except httpx.HTTPError as e:
        raise _err(502, "primary_unreachable", f"Could not reach the primary at {url}: {e}")
    finally:
        if http is None:
            client.close()
    if resp.status_code == 403:
        raise _err(403, "pairing_code_invalid", "The primary refused that code: it is wrong, used or expired.")
    if resp.status_code >= 300:
        raise _err(
            502, "pairing_failed",
            f"The primary answered {resp.status_code}. Is the address right? On hotel or "
            "venue Wi-Fi, sign in to the Wi-Fi first.",
        )
    try:
        data = resp.json()
        sync_crypto.public_key_from_b64(data["primary_public_key"])
        remote_id = uuid.UUID(data["peer_id"])
    except Exception:  # noqa: BLE001
        raise _err(502, "pairing_failed", "The primary's answer was not valid.")

    peer = SyncPeer(
        id=local_id,
        role=SyncPeerRole.primary,
        status=SyncPeerStatus.active,
        name=(data.get("primary_name") or "Primary")[:255],
        base_url=url,
        public_key=data["primary_public_key"],
        remote_peer_id=remote_id,
        created_by=admin.id,
        last_contact_at=_now(),
    )
    db.add(peer)
    db.commit()
    db.refresh(peer)
    return peer


# ── project links ───────────────────────────────────────────────────────────

def _apply_remote_link(link: SyncProjectLink, data: dict) -> None:
    link.status = SyncLinkStatus(data["status"])
    link.primary_project_id = uuid.UUID(data["primary_project_id"]) if data.get("primary_project_id") else None
    link.primary_project_name = data.get("primary_project_name")
    link.requested_primary_project_id = (
        uuid.UUID(data["requested_primary_project_id"]) if data.get("requested_primary_project_id") else None
    )
    link.requested_new_name = data.get("requested_new_name")
    link.decided_by_name = data.get("decided_by_name")
    link.decided_at = datetime.fromisoformat(data["decided_at"]) if data.get("decided_at") else None


def propose_link(
    db: Session, peer: SyncPeer, client: PrimaryClient, satellite_project_id: uuid.UUID,
    target_project_id: Optional[uuid.UUID], new_name: Optional[str],
) -> SyncProjectLink:
    project = (
        db.query(Project)
        .filter(Project.id == satellite_project_id, Project.deleted_at.is_(None))
        .first()
    )
    if project is None:
        raise _err(404, "project_not_found", "No such project on this server.")
    try:
        data = client.request("PUT", "/sync/links", {
            "satellite_project_id": str(project.id),
            "satellite_project_name": project.name,
            "target_project_id": str(target_project_id) if target_project_id else None,
            "new_name": new_name,
        })
    except PrimaryUnreachable as e:
        raise _err(502, "primary_unreachable", f"Could not reach the primary: {e}")
    except PrimaryRefused as e:
        raise _err(e.status if e.status < 500 else 502, e.code, e.message)

    link = (
        db.query(SyncProjectLink)
        .filter(SyncProjectLink.peer_id == peer.id, SyncProjectLink.satellite_project_id == project.id)
        .first()
    )
    if link is None:
        link = SyncProjectLink(peer_id=peer.id, satellite_project_id=project.id, satellite_project_name=project.name)
        db.add(link)
    link.satellite_project_name = project.name
    _apply_remote_link(link, data)
    db.commit()
    db.refresh(link)
    return link


def remove_link(db: Session, peer: SyncPeer, client: PrimaryClient, link: SyncProjectLink) -> None:
    """Stop backing this project up. Its queue goes; nothing is deleted on
    either server. The primary is told if it can be reached."""
    try:
        client.request("DELETE", f"/sync/links/{link.satellite_project_id}")
    except (PrimaryUnreachable, PrimaryRefused) as e:
        logger.warning("sync: could not tell the primary a link was removed: %s", e)
    db.delete(link)
    db.commit()


def refresh_links(db: Session, peer: SyncPeer, client: PrimaryClient) -> None:
    remote = {d["satellite_project_id"]: d for d in client.request("GET", "/sync/links") or []}
    for link in db.query(SyncProjectLink).filter(SyncProjectLink.peer_id == peer.id).all():
        data = remote.get(str(link.satellite_project_id))
        if data is not None:
            _apply_remote_link(link, data)
    db.commit()


# ── the queue ───────────────────────────────────────────────────────────────

def enqueue_new_files(db: Session, peer: SyncPeer) -> int:
    """Queue every finished original in an approved project not queued yet.

    Only versions whose upload has completed here (`upload_completed_at`),
    so a file still arriving from a card is never sent half-written.
    """
    links = (
        db.query(SyncProjectLink)
        .filter(SyncProjectLink.peer_id == peer.id, SyncProjectLink.status == SyncLinkStatus.approved)
        .all()
    )
    added = 0
    for link in links:
        already = db.query(SyncOutgoingFile.media_file_id).filter(
            SyncOutgoingFile.peer_id == peer.id,
        )
        rows = (
            db.query(MediaFile, AssetVersion)
            .join(AssetVersion, MediaFile.version_id == AssetVersion.id)
            .join(Asset, AssetVersion.asset_id == Asset.id)
            .filter(
                Asset.project_id == link.satellite_project_id,
                Asset.deleted_at.is_(None),
                AssetVersion.deleted_at.is_(None),
                AssetVersion.upload_completed_at.isnot(None),
                MediaFile.s3_key_raw.isnot(None),
                ~MediaFile.id.in_(already),
            )
            .order_by(AssetVersion.upload_completed_at, MediaFile.id)
            .all()
        )
        for media, _version in rows:
            db.add(SyncOutgoingFile(
                peer_id=peer.id,
                link_id=link.id,
                media_file_id=media.id,
                s3_key=media.s3_key_raw,
                size_bytes=media.file_size_bytes,
                status=SyncOutgoingStatus.pending,
            ))
            added += 1
    db.commit()
    return added


def _folder_path(db: Session, folder_id) -> list[dict]:
    path = []
    seen = set()
    while folder_id and folder_id not in seen:
        seen.add(folder_id)
        folder = db.query(Folder).filter(Folder.id == folder_id).first()
        if folder is None:
            break
        path.append({"id": str(folder.id), "name": folder.name})
        folder_id = folder.parent_id
    return list(reversed(path))


def _mark_problem(row: SyncOutgoingFile, message: str) -> None:
    row.attempts = (row.attempts or 0) + 1
    row.last_error = message[:2000]
    row.status = (
        SyncOutgoingStatus.failed if row.attempts >= settings.sync_max_attempts
        else SyncOutgoingStatus.pending
    )


def push_one(db: Session, client: PrimaryClient, row: SyncOutgoingFile, deadline: float) -> str:
    """Send one file as far as it will go. Returns a word for the logs.

    Raises PrimaryUnreachable to stop the whole run.
    """
    media = db.query(MediaFile).filter(MediaFile.id == row.media_file_id).first()
    version = db.query(AssetVersion).filter(AssetVersion.id == media.version_id).first() if media else None
    asset = db.query(Asset).filter(Asset.id == version.asset_id).first() if version else None
    link = db.query(SyncProjectLink).filter(SyncProjectLink.id == row.link_id).first()
    if (
        media is None or version is None or asset is None or link is None
        or asset.deleted_at is not None or version.deleted_at is not None
    ):
        row.status = SyncOutgoingStatus.skipped
        row.last_error = "Deleted on this server before it was sent."
        db.commit()
        return "skipped (deleted)"
    if link.status != SyncLinkStatus.approved:
        return "waiting for approval"
    if asset.asset_type == AssetType.image_carousel:
        row.status = SyncOutgoingStatus.skipped
        row.last_error = "Carousels are not backed up yet."
        db.commit()
        return "skipped (carousel)"

    # 1. Our own hash of what we are about to send. Computed once.
    if not row.sha256:
        try:
            digest, size = sync_crypto.sha256_of_object(media.s3_key_raw)
        except Exception as e:  # noqa: BLE001
            row.status = SyncOutgoingStatus.skipped
            row.last_error = f"Could not read the original on this server: {e}"[:2000]
            db.commit()
            return "skipped (unreadable)"
        row.sha256 = digest
        row.size_bytes = size
        row.s3_key = media.s3_key_raw
        db.commit()

    # 2. Begin (or resume) on the primary.
    try:
        state = client.request("POST", "/sync/files/begin", {
            "satellite_project_id": str(asset.project_id),
            "satellite_asset_id": str(asset.id),
            "satellite_version_id": str(version.id),
            "satellite_media_file_id": str(media.id),
            "asset_name": asset.name,
            "asset_type": asset.asset_type.value,
            "original_filename": media.original_filename,
            "mime_type": media.mime_type,
            "size_bytes": int(row.size_bytes),
            "sha256": row.sha256,
            "folder_path": _folder_path(db, asset.folder_id),
        })
    except PrimaryRefused as e:
        return _refused(db, row, e)

    row.remote_file_id = uuid.UUID(state["incoming_id"])
    if state["status"] in ("verifying", "verified"):
        return _apply_remote_state(db, row, state)

    row.status = SyncOutgoingStatus.uploading
    db.commit()

    # 3. Send the parts the primary does not have yet, in order.
    part_size = int(state["part_size"])
    total = int(state["total_parts"])
    done = set(int(n) for n in state.get("parts_done") or [])
    row.bytes_sent = sum(min(part_size, row.size_bytes - (n - 1) * part_size) for n in done)
    db.commit()
    missing = [n for n in range(1, total + 1) if n not in done]
    s3 = s3_service.get_s3_client()
    # One part at a time, its URL fetched just before it is sent. Presigned
    # URLs expire (an hour), and on a slow uplink a batch of large parts can
    # outlast that; one extra small request per part costs nothing next to
    # the part itself.
    for n in missing:
        if time.monotonic() > deadline:
            return "paused (run budget spent)"
        try:
            urls = client.request("POST", f"/sync/files/{row.remote_file_id}/presign", {"part_numbers": [n]})["urls"]
        except PrimaryRefused as e:
            return _refused(db, row, e)
        start = (n - 1) * part_size
        end = min(start + part_size, int(row.size_bytes)) - 1
        obj = s3.get_object(Bucket=settings.s3_bucket, Key=row.s3_key, Range=f"bytes={start}-{end}")
        try:
            data = obj["Body"].read()
        finally:
            obj["Body"].close()
        if len(data) != end - start + 1:
            row.status = SyncOutgoingStatus.pending
            row.sha256 = None  # the original changed under us: hash again
            row.last_error = "The original changed while it was being sent."
            db.commit()
            return "restart (original changed)"
        client.put_part(urls[str(n)], data)
        row.bytes_sent = (row.bytes_sent or 0) + len(data)
        db.commit()

    # 4. Assemble and hand over to the primary's own verification.
    try:
        state = client.request("POST", f"/sync/files/{row.remote_file_id}/complete")
    except PrimaryRefused as e:
        return _refused(db, row, e)
    return _apply_remote_state(db, row, state)


def _apply_remote_state(db: Session, row: SyncOutgoingFile, state: dict) -> str:
    status = state.get("status")
    if status == "verified":
        row.status = SyncOutgoingStatus.backed_up
        row.backed_up_at = _now()
        row.last_error = None
        row.bytes_sent = row.size_bytes or row.bytes_sent
    elif status == "verifying":
        row.status = SyncOutgoingStatus.verifying
    elif status == "mismatch":
        _mark_problem(row, "Checksum mismatch on the primary; sending again. " + (state.get("error") or ""))
    else:
        row.status = SyncOutgoingStatus.pending
    db.commit()
    return status or "unknown"


def _refused(db: Session, row: SyncOutgoingFile, e: PrimaryRefused) -> str:
    if e.code == "project_not_approved":
        row.status = SyncOutgoingStatus.pending
        row.last_error = "Waiting for the primary to approve this project."
    elif e.code in ("unsupported_type",) or e.status == 413:
        row.status = SyncOutgoingStatus.skipped
        row.last_error = e.message
    elif e.status == 507:
        row.status = SyncOutgoingStatus.pending
        row.last_error = e.message
        db.commit()
        # Storage full on the primary: nothing else will fit either.
        raise PrimaryUnreachable(e.message)
    elif e.code in ("not_uploading", "upload_gone", "unknown_file"):
        row.status = SyncOutgoingStatus.pending  # begin again next time
        row.last_error = e.message
    else:
        _mark_problem(row, e.message)
    db.commit()
    return f"refused ({e.code})"


def check_verifying(db: Session, peer: SyncPeer, client: PrimaryClient) -> None:
    rows = (
        db.query(SyncOutgoingFile)
        .filter(SyncOutgoingFile.peer_id == peer.id, SyncOutgoingFile.status == SyncOutgoingStatus.verifying)
        .all()
    )
    for row in rows:
        try:
            state = client.request("GET", f"/sync/files/{row.remote_file_id}")
        except PrimaryRefused as e:
            _refused(db, row, e)
            continue
        _apply_remote_state(db, row, state)


def run_push(db: Session, budget_seconds: Optional[int] = None, client: Optional[PrimaryClient] = None) -> str:
    """One push run. Returns a short summary for the logs."""
    peer = active_primary(db)
    if peer is None:
        return "no primary"
    deadline = time.monotonic() + (budget_seconds or settings.sync_push_run_seconds)
    own_client = client is None
    try:
        client = client or client_for(db, peer)
    except sync_crypto.SyncIdentityUnreadable as e:
        peer.last_error = str(e)
        db.commit()
        return "identity unreadable"

    sent = 0
    try:
        client.request("GET", "/sync/hello")
        peer.last_contact_at = _now()
        peer.last_error = None
        db.commit()
        refresh_links(db, peer, client)
        enqueue_new_files(db, peer)
        check_verifying(db, peer, client)
        tried = set()
        while time.monotonic() < deadline:
            row = (
                db.query(SyncOutgoingFile)
                .filter(
                    SyncOutgoingFile.peer_id == peer.id,
                    SyncOutgoingFile.status.in_([SyncOutgoingStatus.pending, SyncOutgoingStatus.uploading]),
                    ~SyncOutgoingFile.id.in_(tried) if tried else true(),
                )
                .order_by(SyncOutgoingFile.queued_at, SyncOutgoingFile.id)
                .first()
            )
            if row is None:
                break
            tried.add(row.id)
            row_id = row.id
            try:
                outcome = push_one(db, client, row, deadline)
            except (PrimaryUnreachable, PrimaryRefused):
                raise
            except Exception as e:  # noqa: BLE001 — this file's problem, not the run's
                db.rollback()
                logger.warning("sync push %s failed", row_id, exc_info=True)
                row = db.query(SyncOutgoingFile).filter(SyncOutgoingFile.id == row_id).first()
                if row is not None:
                    _mark_problem(row, f"{type(e).__name__}: {e}")
                    db.commit()
                outcome = "error"
                row = None
            logger.info("sync push %s: %s", row_id, outcome)
            sent += 1
        check_verifying(db, peer, client)
    except PrimaryUnreachable as e:
        db.rollback()
        peer = db.query(SyncPeer).filter(SyncPeer.id == peer.id).first()
        peer.last_error = str(e)[:2000]
        db.commit()
        return f"stopped: {e}"
    except PrimaryRefused as e:
        db.rollback()
        peer = db.query(SyncPeer).filter(SyncPeer.id == peer.id).first()
        peer.last_error = e.message[:2000]
        db.commit()
        return f"refused: {e}"
    finally:
        if own_client:
            client.close()
    return f"processed {sent} file(s)"


# ── what the admin page shows ───────────────────────────────────────────────

def project_progress(db: Session, peer: SyncPeer) -> dict:
    """{satellite_project_id: counts and bytes per status, plus safe_to_wipe}."""
    from sqlalchemy import func

    out: dict = {}
    rows = (
        db.query(
            SyncOutgoingFile.link_id, SyncOutgoingFile.status,
            func.count(SyncOutgoingFile.id), func.coalesce(func.sum(SyncOutgoingFile.size_bytes), 0),
            func.coalesce(func.sum(SyncOutgoingFile.bytes_sent), 0),
        )
        .filter(SyncOutgoingFile.peer_id == peer.id)
        .group_by(SyncOutgoingFile.link_id, SyncOutgoingFile.status)
        .all()
    )
    for link_id, status, count, size, sent in rows:
        entry = out.setdefault(str(link_id), {"files": {}, "bytes_total": 0, "bytes_backed_up": 0, "bytes_sent": 0})
        entry["files"][status.value] = int(count)
        entry["bytes_total"] += int(size)
        entry["bytes_sent"] += int(sent)
        if status == SyncOutgoingStatus.backed_up:
            entry["bytes_backed_up"] += int(size)
    for entry in out.values():
        files = entry["files"]
        total = sum(files.values())
        entry["safe_to_wipe"] = total > 0 and files.get("backed_up", 0) == total
    return out
