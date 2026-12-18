"""The PRIMARY's half of server-to-server backup.

Everything a satellite can ask of this server, and what this server's admin
decides about it. The HTTP layer is routers/sync_peer.py (signed requests
from a satellite) and routers/sync_admin.py (this server's admins).

── How a file arrives ─────────────────────────────────────────────────────
1. `begin_file`: the satellite names the file (its own ids, name, size,
   SHA-256, folder path). This server creates — or, on a retry, finds —
   the asset, version and media row, exactly the rows a browser upload
   creates, and opens a multipart upload at the usual key.
2. The satellite asks `presign_parts` for URLs and PUTs the bytes straight
   to this server's storage, the same path a browser upload takes.
3. `complete_file` assembles the parts the STORE holds (never a list the
   satellite claims) and queues `verify_incoming_file`.
4. `verify_incoming_file` (Celery) reads the stored object back, hashes it
   and compares with what the satellite declared. Only a match moves the
   version to `processing` and starts the usual transcode, so previews and
   transcripts are made here and never cross the network. A mismatch
   deletes the object and the satellite sends the file again.

Until step 4 succeeds the version stays `uploading`, which is what every
other part of the app already understands as "not here yet".
"""
import logging
import os
import uuid
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from typing import Optional

from fastapi import HTTPException
from sqlalchemy.orm import Session

from ..config import settings
from ..models.asset import Asset, AssetType, AssetVersion, FileType, MediaFile, ProcessingStatus
from ..models.folder import Folder
from ..models.project import Project, ProjectMember, ProjectRole
from ..models.sync import (
    SyncFolderMap, SyncIncomingFile, SyncIncomingStatus, SyncLinkStatus,
    SyncPairingCode, SyncPeer, SyncPeerRole, SyncPeerStatus, SyncProjectLink,
)
from ..models.user import User
from ..schemas.upload import ALLOWED_MIME_TYPES, mime_to_asset_type
from . import s3_service, sync_crypto
from .asset_versions import add_next_version
from .storage_prefix import lock_storage_prefix, prefix_for_project
from .storage_usage import storage_bytes_query
from .upload_policy import UploadTooLarge, plan_parts

logger = logging.getLogger(__name__)

_FILE_TYPE = {
    AssetType.image: FileType.image,
    AssetType.audio: FileType.audio,
    AssetType.video: FileType.video,
}


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _err(status: int, code: str, message: str) -> HTTPException:
    return HTTPException(status_code=status, detail={"code": code, "message": message})


# ── pairing ─────────────────────────────────────────────────────────────────

def create_pairing_code(db: Session, admin: User) -> tuple[str, datetime]:
    code = sync_crypto.new_pairing_code()
    expires = _now() + timedelta(minutes=settings.sync_pairing_code_minutes)
    db.add(SyncPairingCode(
        code_hash=sync_crypto.hash_pairing_code(code),
        created_by=admin.id,
        expires_at=expires,
    ))
    db.commit()
    return code, expires


def accept_pairing(
    db: Session, code: str, satellite_name: str, satellite_public_key: str,
    satellite_peer_id: uuid.UUID,
) -> SyncPeer:
    """Turn a valid, unused code into a satellite pairing. Single use.

    The code row is locked, so two satellites racing the same code get one
    pairing and one refusal. Every refusal is the same 403 whatever the
    reason (unknown, used, expired), so the endpoint cannot be used to
    learn which codes exist.
    """
    try:
        sync_crypto.public_key_from_b64(satellite_public_key)
    except Exception:  # noqa: BLE001
        raise _err(400, "bad_public_key", "The satellite's public key is not valid.")

    row = (
        db.query(SyncPairingCode)
        .filter(SyncPairingCode.code_hash == sync_crypto.hash_pairing_code(code))
        .with_for_update()
        .first()
    )
    expires = row.expires_at if row else None
    if expires is not None and expires.tzinfo is None:
        expires = expires.replace(tzinfo=timezone.utc)
    if row is None or row.used_at is not None or expires is None or expires < _now():
        raise _err(403, "pairing_code_invalid", "That pairing code is wrong, used or expired.")

    peer = SyncPeer(
        role=SyncPeerRole.satellite,
        status=SyncPeerStatus.active,
        name=(satellite_name or "Satellite").strip()[:255] or "Satellite",
        public_key=satellite_public_key,
        remote_peer_id=satellite_peer_id,
        created_by=row.created_by,
        last_contact_at=_now(),
    )
    db.add(peer)
    db.flush()
    row.used_at = _now()
    row.used_by_peer_id = peer.id
    db.commit()
    db.refresh(peer)
    return peer


def revoke_peer(db: Session, peer: SyncPeer) -> None:
    peer.status = SyncPeerStatus.revoked
    peer.revoked_at = _now()
    db.commit()


# ── projects and links ──────────────────────────────────────────────────────

def live_projects(db: Session) -> list[Project]:
    return (
        db.query(Project)
        .filter(Project.deleted_at.is_(None), Project.archived_at.is_(None))
        .order_by(Project.name)
        .all()
    )


def _live_project(db: Session, project_id) -> Optional[Project]:
    if not project_id:
        return None
    return (
        db.query(Project)
        .filter(Project.id == project_id, Project.deleted_at.is_(None))
        .first()
    )


def propose_link(
    db: Session, peer: SyncPeer, satellite_project_id: uuid.UUID, satellite_project_name: str,
    target_project_id: Optional[uuid.UUID], new_name: Optional[str],
) -> SyncProjectLink:
    """Record what the satellite asks for. Nothing is sent until approved.

    Re-proposing the SAME target is a no-op (the satellite resends its
    proposals freely). Re-proposing a different target is allowed while
    pending or rejected — it goes back to pending — and refused once
    approved, because files may already have landed in the first target.
    """
    if bool(target_project_id) == bool((new_name or "").strip()):
        raise _err(400, "bad_target", "Choose an existing project or a new project name, not both.")
    if target_project_id and not _live_project(db, target_project_id):
        raise _err(404, "project_not_found", "That project does not exist on the primary.")
    new_name = (new_name or "").strip()[:255] or None

    link = (
        db.query(SyncProjectLink)
        .filter(
            SyncProjectLink.peer_id == peer.id,
            SyncProjectLink.satellite_project_id == satellite_project_id,
        )
        .with_for_update()
        .first()
    )
    if link is None:
        link = SyncProjectLink(
            peer_id=peer.id,
            satellite_project_id=satellite_project_id,
            satellite_project_name=satellite_project_name[:255],
            requested_primary_project_id=target_project_id,
            requested_new_name=new_name,
            status=SyncLinkStatus.pending,
        )
        db.add(link)
        db.commit()
        db.refresh(link)
        return link

    link.satellite_project_name = satellite_project_name[:255]
    same = (
        link.requested_primary_project_id == target_project_id
        and (link.requested_new_name or None) == new_name
    )
    if not same:
        if link.status == SyncLinkStatus.approved:
            raise _err(
                409, "link_already_approved",
                "This project is already backing up to the primary. Remove the "
                "link on the satellite before choosing a different target.",
            )
        link.requested_primary_project_id = target_project_id
        link.requested_new_name = new_name
        link.status = SyncLinkStatus.pending
        link.decided_at = None
        link.decided_by_name = None
    db.commit()
    db.refresh(link)
    return link


def approve_link(
    db: Session, link: SyncProjectLink, admin: User,
    target_project_id: Optional[uuid.UUID] = None, new_name: Optional[str] = None,
) -> SyncProjectLink:
    """The primary admin's yes. May redirect the request to another target.

    "Create new" makes the project here, owned by the approving admin —
    the same rows `POST /projects` creates.
    """
    if link.status == SyncLinkStatus.approved:
        return link
    if target_project_id is None and not (new_name or "").strip():
        target_project_id = link.requested_primary_project_id
        new_name = link.requested_new_name

    if target_project_id:
        project = _live_project(db, target_project_id)
        if project is None:
            raise _err(404, "project_not_found", "That project no longer exists.")
    else:
        name = (new_name or link.satellite_project_name).strip()[:255]
        project = Project(
            name=name,
            created_by=admin.id,
            created_by_name=admin.name,
            created_by_email=admin.email,
        )
        db.add(project)
        db.flush()
        db.add(ProjectMember(project_id=project.id, user_id=admin.id, role=ProjectRole.owner))

    link.primary_project_id = project.id
    link.primary_project_name = project.name
    link.status = SyncLinkStatus.approved
    link.decided_at = _now()
    link.decided_by_name = admin.name
    db.commit()
    db.refresh(link)
    return link


def reject_link(db: Session, link: SyncProjectLink, admin: User) -> SyncProjectLink:
    if link.status == SyncLinkStatus.approved:
        raise _err(409, "link_already_approved", "Approved links are removed from the satellite.")
    link.status = SyncLinkStatus.rejected
    link.decided_at = _now()
    link.decided_by_name = admin.name
    db.commit()
    db.refresh(link)
    return link


# ── files ───────────────────────────────────────────────────────────────────

def _approved_link(db: Session, peer: SyncPeer, satellite_project_id) -> SyncProjectLink:
    link = (
        db.query(SyncProjectLink)
        .filter(
            SyncProjectLink.peer_id == peer.id,
            SyncProjectLink.satellite_project_id == satellite_project_id,
        )
        .first()
    )
    if link is None or link.status != SyncLinkStatus.approved:
        raise _err(409, "project_not_approved", "The primary has not approved this project yet.")
    return link


def _ensure_folder_path(db: Session, peer: SyncPeer, project: Project, path: list[dict]) -> Optional[uuid.UUID]:
    """The primary folder for a satellite folder path (root first).

    Each satellite folder maps to one primary folder, remembered in
    `sync_folder_map`, so renaming a folder on the primary later does not
    make the next file create a second one. A mapped folder that was
    deleted here is recreated. A same-named live sibling that is NOT
    mapped (someone made it by hand) is adopted rather than duplicated,
    since folder names are unique per parent.
    """
    parent_id = None
    for entry in path or []:
        sat_id = uuid.UUID(str(entry["id"]))
        name = str(entry.get("name") or "Folder").strip()[:255] or "Folder"
        mapping = (
            db.query(SyncFolderMap)
            .filter(SyncFolderMap.peer_id == peer.id, SyncFolderMap.satellite_folder_id == sat_id)
            .first()
        )
        folder = None
        if mapping is not None:
            folder = (
                db.query(Folder)
                .filter(
                    Folder.id == mapping.folder_id,
                    Folder.deleted_at.is_(None),
                    Folder.project_id == project.id,
                )
                .first()
            )
        if folder is None:
            folder = (
                db.query(Folder)
                .filter(
                    Folder.project_id == project.id,
                    (Folder.parent_id == parent_id) if parent_id else Folder.parent_id.is_(None),
                    Folder.name == name,
                    Folder.deleted_at.is_(None),
                )
                .first()
            )
        if folder is None:
            folder = Folder(project_id=project.id, parent_id=parent_id, name=name)
            db.add(folder)
            db.flush()
        if mapping is None:
            db.add(SyncFolderMap(peer_id=peer.id, satellite_folder_id=sat_id, folder_id=folder.id))
        elif mapping.folder_id != folder.id:
            mapping.folder_id = folder.id
        db.flush()
        parent_id = folder.id
    return parent_id


def _check_storage_limits(db: Session, project: Project, size: int) -> None:
    from ..routers.site_settings import _get_or_create_settings

    if project.storage_limit_bytes is not None:
        used = storage_bytes_query(db).filter(Asset.project_id == project.id).scalar()
        if used + size > project.storage_limit_bytes:
            raise _err(507, "project_storage_full", "The target project on the primary is full.")
    site = _get_or_create_settings(db)
    if site.total_storage_limit_bytes is not None:
        used = storage_bytes_query(db).scalar()
        if used + size > site.total_storage_limit_bytes:
            raise _err(507, "platform_storage_full", "The primary server is out of storage.")


def file_state(row: SyncIncomingFile, parts_done: Optional[list[int]] = None) -> dict:
    return {
        "incoming_id": str(row.id),
        "status": row.status.value,
        "part_size": row.part_size,
        "total_parts": row.total_parts,
        "parts_done": parts_done or [],
        "asset_id": str(row.asset_id) if row.asset_id else None,
        "version_id": str(row.version_id) if row.version_id else None,
        "error": row.error,
    }


def _resumable_parts(row: SyncIncomingFile) -> Optional[list[int]]:
    """Part numbers already stored for this row's open upload, or None if
    there is no open upload to resume (it was aborted, swept or never
    opened) and a fresh one is needed."""
    if not row.upload_id or not row.s3_key:
        return None
    try:
        stored = s3_service.list_multipart_parts(row.s3_key, row.upload_id)
    except s3_service.NoSuchUploadError:
        return None
    return sorted(int(p["PartNumber"]) for p in stored)


def begin_file(db: Session, peer: SyncPeer, req: dict) -> dict:
    """Accept (or resume) one file from a satellite. Idempotent per file."""
    link = _approved_link(db, peer, req["satellite_project_id"])
    project = _live_project(db, link.primary_project_id)
    if project is None:
        raise _err(409, "target_project_gone", "The target project was deleted on the primary.")

    mime = req["mime_type"]
    if mime not in ALLOWED_MIME_TYPES:
        raise _err(415, "unsupported_type", f"The primary does not accept {mime}.")
    size = int(req["size_bytes"])
    sha = str(req["sha256"]).lower()
    if len(sha) != 64 or any(c not in "0123456789abcdef" for c in sha):
        raise _err(400, "bad_sha256", "sha256 must be 64 hex characters.")
    try:
        plan = plan_parts(size)
    except UploadTooLarge as e:
        raise HTTPException(status_code=413, detail=e.detail)

    sat_media_id = uuid.UUID(str(req["satellite_media_file_id"]))
    row = (
        db.query(SyncIncomingFile)
        .filter(
            SyncIncomingFile.peer_id == peer.id,
            SyncIncomingFile.satellite_media_file_id == sat_media_id,
        )
        .with_for_update()
        .first()
    )

    if row is not None and row.status in (SyncIncomingStatus.verified, SyncIncomingStatus.verifying):
        return file_state(row)

    version = None
    if row is not None and row.version_id:
        version = (
            db.query(AssetVersion)
            .filter(AssetVersion.id == row.version_id, AssetVersion.deleted_at.is_(None))
            .first()
        )
        if version is not None and version.processing_status not in (
            ProcessingStatus.uploading, ProcessingStatus.failed,
        ):
            version = None

    # A live upload for this very row: hand back what is already stored.
    if (
        row is not None
        and row.status == SyncIncomingStatus.uploading
        and version is not None
        and version.processing_status == ProcessingStatus.uploading
        and row.expected_sha256 == sha
        and row.size_bytes == size
    ):
        done = _resumable_parts(row)
        if done is not None:
            return file_state(row, done)

    _check_storage_limits(db, project, size)
    lock_storage_prefix(db, project.id)
    db.commit()
    # The commit released the row lock; take it again for the write.
    if row is not None:
        row = db.query(SyncIncomingFile).filter(SyncIncomingFile.id == row.id).with_for_update().first()

    if version is not None:
        # Reuse the version this row already made (resent after a mismatch,
        # or after the sweeper gave up on a satellite that went quiet for
        # days): no stray failed versions pile up on the primary.
        media = db.query(MediaFile).filter(MediaFile.version_id == version.id).first()
        if media is None:
            version = None
        else:
            try:
                if s3_service.object_exists(media.s3_key_raw):
                    s3_service.delete_object(media.s3_key_raw)
            except Exception:  # noqa: BLE001 — a fresh upload overwrites it anyway
                logger.warning("sync: could not clear %s before resending", media.s3_key_raw, exc_info=True)
            version.processing_status = ProcessingStatus.uploading
            media.file_size_bytes = size
            media.original_filename = req["original_filename"][:500]
            media.mime_type = mime
            s3_key = media.s3_key_raw

    if version is None:
        asset, locked = _asset_for(db, peer, project, req, mime)
        # add_next_version wants "who uploaded this": nobody on this server
        # did, so the version carries no user id and the satellite's name.
        uploader = SimpleNamespace(id=None, name=f"{peer.name} (satellite)"[:255])
        version = add_next_version(db, asset, uploader, locked=locked)
        ext = os.path.splitext(req["original_filename"])[1].lower()
        s3_key = f"raw/{prefix_for_project(project)}/{asset.id}/{version.id}/original{ext}"
        db.add(MediaFile(
            version_id=version.id,
            file_type=_FILE_TYPE.get(asset.asset_type, FileType.video),
            original_filename=req["original_filename"][:500],
            mime_type=mime,
            file_size_bytes=size,
            s3_key_raw=s3_key,
        ))

    upload_id = s3_service.create_multipart_upload(s3_key, mime)

    if row is None:
        row = SyncIncomingFile(peer_id=peer.id, satellite_media_file_id=sat_media_id)
        db.add(row)
    row.link_id = link.id
    row.satellite_asset_id = uuid.UUID(str(req["satellite_asset_id"]))
    row.satellite_version_id = uuid.UUID(str(req["satellite_version_id"]))
    row.original_filename = req["original_filename"][:500]
    row.mime_type = mime
    row.size_bytes = size
    row.expected_sha256 = sha
    row.actual_sha256 = None
    row.asset_id = version.asset_id
    row.version_id = version.id
    row.s3_key = s3_key
    row.upload_id = upload_id
    row.part_size = plan.part_size
    row.total_parts = plan.total_parts
    row.status = SyncIncomingStatus.uploading
    row.error = None
    peer.last_contact_at = _now()
    db.commit()
    db.refresh(row)
    return file_state(row, [])


def _asset_for(db: Session, peer: SyncPeer, project: Project, req: dict, mime: str) -> tuple[Asset, bool]:
    """The primary asset for this satellite asset: the one earlier versions
    landed in, if it is still live in the target project; otherwise new.

    Returns (asset, locked): an existing asset comes back under FOR UPDATE,
    which is what `add_next_version(locked=True)` relies on; a brand-new
    one needs no lock because nothing else can see it yet.
    """
    sat_asset_id = uuid.UUID(str(req["satellite_asset_id"]))
    earlier = (
        db.query(SyncIncomingFile.asset_id)
        .filter(
            SyncIncomingFile.peer_id == peer.id,
            SyncIncomingFile.satellite_asset_id == sat_asset_id,
            SyncIncomingFile.asset_id.isnot(None),
        )
        .all()
    )
    for (asset_id,) in earlier:
        asset = (
            db.query(Asset)
            .filter(Asset.id == asset_id, Asset.deleted_at.is_(None), Asset.project_id == project.id)
            .with_for_update()
            .first()
        )
        if asset is not None:
            return asset, True

    folder_id = _ensure_folder_path(db, peer, project, req.get("folder_path") or [])
    try:
        asset_type = AssetType(req.get("asset_type") or "")
    except ValueError:
        asset_type = mime_to_asset_type(mime)
    if asset_type == AssetType.image_carousel:
        raise _err(415, "unsupported_type", "Carousels are not backed up yet.")

    from .transcription_defaults import default_transcription_enabled
    asset = Asset(
        project_id=project.id,
        name=(req.get("asset_name") or req["original_filename"])[:255],
        asset_type=asset_type,
        created_by=None,
        created_by_name=f"{peer.name} (satellite)"[:255],
        folder_id=folder_id,
        transcription_enabled=default_transcription_enabled(project),
    )
    db.add(asset)
    db.flush()
    return asset, False


def _row_for(db: Session, peer: SyncPeer, incoming_id, lock: bool = False) -> SyncIncomingFile:
    q = db.query(SyncIncomingFile).filter(
        SyncIncomingFile.id == incoming_id, SyncIncomingFile.peer_id == peer.id,
    )
    if lock:
        q = q.with_for_update()
    row = q.first()
    if row is None:
        raise _err(404, "unknown_file", "The primary has no such incoming file.")
    return row


def presign_parts(db: Session, peer: SyncPeer, incoming_id, part_numbers: list[int]) -> dict:
    row = _row_for(db, peer, incoming_id)
    if row.status != SyncIncomingStatus.uploading or not row.upload_id:
        raise _err(409, "not_uploading", "This file is not waiting for data. Begin it again.")
    total = int(row.total_parts or 0)
    urls = {}
    for n in part_numbers[:100]:
        n = int(n)
        if n < 1 or n > total:
            raise _err(400, "bad_part_number", f"Part {n} is outside 1..{total}.")
        urls[str(n)] = s3_service.presign_upload_part(row.s3_key, row.upload_id, n)
    return {"urls": urls}


def complete_file(db: Session, peer: SyncPeer, incoming_id) -> dict:
    """Assemble from the STORE's part list, then hand off to verification."""
    from .upload_completion import PartsIncomplete, parts_for_completion

    row = _row_for(db, peer, incoming_id, lock=True)
    if row.status in (SyncIncomingStatus.verifying, SyncIncomingStatus.verified):
        return file_state(row)
    if row.status != SyncIncomingStatus.uploading or not row.upload_id:
        raise _err(409, "not_uploading", "This file is not waiting for data. Begin it again.")

    try:
        stored = s3_service.list_multipart_parts(row.s3_key, row.upload_id, strict=True)
    except s3_service.NoSuchUploadError:
        # Either it was already assembled and the commit was lost, or the
        # upload was swept. A HEAD of the right size is the former.
        try:
            assembled = s3_service.head_object_size(row.s3_key) == row.size_bytes
        except Exception:  # noqa: BLE001
            assembled = False
        if not assembled:
            row.upload_id = None
            db.commit()
            raise _err(409, "upload_gone", "The upload expired on the primary. Begin it again.")
    else:
        try:
            parts = parts_for_completion(stored, int(row.size_bytes))
        except PartsIncomplete as e:
            raise HTTPException(status_code=409, detail=e.detail)
        s3_service.complete_multipart_upload(row.s3_key, row.upload_id, parts)

    row.status = SyncIncomingStatus.verifying
    row.upload_id = None
    peer.last_contact_at = _now()
    db.commit()

    from ..tasks.celery_app import send_task_safe
    from ..tasks.sync_tasks import verify_incoming_file
    send_task_safe(verify_incoming_file, str(row.id))
    return file_state(row)


def get_file(db: Session, peer: SyncPeer, incoming_id) -> dict:
    row = _row_for(db, peer, incoming_id)
    return file_state(row)


def verify(db: Session, incoming_id) -> str:
    """Hash what this server stored and compare. Called from Celery.

    Match: the version becomes `processing` and the usual transcode and
    CRC jobs are dispatched, exactly as after a browser upload.
    Mismatch: the object is deleted and the row says so; the satellite
    sees `mismatch` on its next poll and sends the file again.
    """
    row = db.query(SyncIncomingFile).filter(SyncIncomingFile.id == incoming_id).with_for_update().first()
    if row is None or row.status != SyncIncomingStatus.verifying:
        return "nothing to verify"

    try:
        digest, read = sync_crypto.sha256_of_object(row.s3_key)
    except Exception as exc:  # noqa: BLE001
        row.status = SyncIncomingStatus.mismatch
        row.error = f"could not read the stored file back: {exc}"[:2000]
        db.commit()
        logger.warning("sync verify %s: unreadable (%s)", row.id, exc)
        return "unreadable"

    row.actual_sha256 = digest
    if digest != row.expected_sha256 or read != row.size_bytes:
        row.status = SyncIncomingStatus.mismatch
        row.error = (
            f"stored {read} bytes with SHA-256 {digest}; the satellite sent "
            f"{row.size_bytes} bytes with SHA-256 {row.expected_sha256}"
        )
        db.commit()
        try:
            s3_service.delete_object(row.s3_key)
        except Exception:  # noqa: BLE001 — the resend overwrites it anyway
            logger.warning("sync verify %s: could not delete the bad copy", row.id, exc_info=True)
        logger.error("sync verify %s: MISMATCH %s", row.id, row.error)
        return "mismatch"

    version = db.query(AssetVersion).filter(AssetVersion.id == row.version_id).first()
    media = db.query(MediaFile).filter(MediaFile.version_id == row.version_id).first() if version else None
    row.status = SyncIncomingStatus.verified
    row.verified_at = _now()
    row.error = None
    if version is not None and version.deleted_at is None:
        version.processing_status = ProcessingStatus.processing
        version.upload_completed_at = _now()
        version.processing_started_at = None
        if media is not None:
            media.file_size_bytes = read
            media.size_verified_at = _now()
    db.commit()

    if version is not None and version.deleted_at is None:
        from ..tasks.celery_app import send_task_safe
        from ..tasks.crc_tasks import compute_object_crc32
        from ..tasks.transcode_tasks import process_asset
        send_task_safe(process_asset, str(version.asset_id), str(version.id))
        send_task_safe(compute_object_crc32, row.s3_key, int(read))
    logger.info("sync verify %s: verified %s bytes", row.id, read)
    return "verified"


def remove_link(db: Session, peer: SyncPeer, satellite_project_id) -> None:
    """The satellite stopped backing this project up. Files already here
    stay; the asset mapping survives in sync_incoming_files."""
    link = (
        db.query(SyncProjectLink)
        .filter(
            SyncProjectLink.peer_id == peer.id,
            SyncProjectLink.satellite_project_id == satellite_project_id,
        )
        .first()
    )
    if link is not None:
        db.delete(link)
        db.commit()


def redispatch_stale_verifications(db: Session, older_than: timedelta = timedelta(hours=7)) -> int:
    """Re-queue a verification whose task was lost (a broker blip, a worker
    restart). Older than the task's own hard time limit, so a slow but live
    hash of a huge file is never doubled."""
    cutoff = _now() - older_than
    rows = (
        db.query(SyncIncomingFile)
        .filter(SyncIncomingFile.status == SyncIncomingStatus.verifying, SyncIncomingFile.updated_at < cutoff)
        .all()
    )
    if not rows:
        return 0
    from ..tasks.celery_app import send_task_safe
    from ..tasks.sync_tasks import verify_incoming_file
    for row in rows:
        row.updated_at = _now()
    db.commit()
    for row in rows:
        send_task_safe(verify_incoming_file, str(row.id))
    return len(rows)
