import secrets
import uuid
from datetime import datetime, timedelta, timezone
from typing import Optional
import bcrypt

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
import sqlalchemy
from sqlalchemy import func as sa_func, case
from sqlalchemy.orm import Session

from ..database import get_db
from ..middleware.auth import get_current_user, get_optional_user
from ..middleware.rate_limit import rate_limit, share_work_rate_limit
from ..models.user import User, UserGlobalRole
from ..models.asset import Asset
from ..models.folder import Folder
from ..models.share import (
    VARIANT_USES_LUT,
    AssetShare,
    DownloadVariant,
    FieldsVisibility,
    ShareLink,
    ShareLinkItem,
    SharePermission,
    ShareLinkActivity,
    ShareActivityAction,
)
from ..models.activity import ActivityLog, ActivityAction
from ..models.branding import ProjectBranding
from ..models.asset import AssetVersion, AssetType, MediaFile, ProcessingStatus
from ..models.sidecar import SidecarFile
from ..models.comment import Comment
from ..services.asset_visibility import usable_asset_filter
from ..services.asset_versions import latest_ready_version, live_version
from ..models.zip_export import ZipExport, ZipExportStatus
from ..services import zip_export_service as zx
from ..services import zip_download, zip_stream
from ..schemas.share import (
    DEFAULT_ZIP_SCOPE,
    DirectShareCreate,
    ZipExportRequest,
    ZipExportStatusResponse,
    ZipExportFile,
    ZipExportOptionsResponse,
    DirectShareResponse,
    FolderShareAssetItem,
    FolderShareAssetsResponse,
    FolderShareSubfolder,
    MultiShareCreate,
    ShareLinkActivityResponse,
    ShareLinkCreate,
    ShareLinkListItem,
    ShareLinkResponse,
    ShareVersionResponse,
    ShareLinkUpdate,
    ShareFieldsResponse,
    ShareLinkValidateResponse,
    variant_values,
)
from ..services.permissions import (
    SHARE_NOT_FOUND,
    asset_is_in_share_scope,
    get_project_member,
    is_descendant_of,
    require_project_role,
    validate_share_link,
    validate_share_link_with_session,
)
from ..services.redis_service import create_share_session
from ..services.share_identity import label_for_name, link_is_password_protected
from ..services.search import LIKE_ESCAPE, like_contains
from ..services import s3_service
from ..services.s3_service import build_download_filename
from ..services.crypto_service import encrypt_password, decrypt_password
from .hls_proxy import alpha_stream_url_for, create_hls_token, proxy_url_for
from ..services.owned_keys import is_owned_project_logo_key
from ..models.project import Project, ProjectRole
from ..tasks.email_tasks import send_share_email
from ..tasks.celery_app import send_task_safe

import logging

logger = logging.getLogger(__name__)
from ..config import settings

async def _no_new_sharing_on_satellite(request: Request, db: Session = Depends(get_db)) -> None:
    """On a satellite server nothing can be shared (docs/server-sync.md):
    every write here except a DELETE (tidying up old links stays allowed) is
    refused, and every existing link stops resolving in
    `validate_share_link`. Reads pass through to their own checks."""
    if request.method in ("POST", "PUT", "PATCH"):
        from ..services.sync_role import refuse_sharing_on_satellite
        refuse_sharing_on_satellite(db)


router = APIRouter(tags=["sharing"], dependencies=[Depends(_no_new_sharing_on_satellite)])


def _reconcile_comment_settings(link: ShareLink) -> None:
    """`permission` and `show_comments` are not allowed to disagree (§189).

    §188 split reading comments from posting them and called every
    combination valid, citing `fields_visibility`'s deliberate independence
    as precedent. That was wrong, and live testing found it: a link with
    `permission=comment` and `show_comments=False` lets a viewer post,
    server-side, into a panel that is not rendered — there is no box. One of
    the four combinations is a dead end, not an asymmetric configuration.

    `fields_visibility` is genuinely independent because it interacts with
    nothing; these two describe the same panel from two sides.

    The combination that DOES stay is the one the feature was built for:
    `permission=view` with `show_comments=True`, so a client reads the
    team's discussion without joining it. Only the reverse is collapsed.

    Applied last, after the caller has written whichever fields the request
    carried, so it reconciles against current values rather than against
    what happened to arrive. Enforced here rather than only in the UI
    because this is what a hand-made PATCH, an older client, or the next
    surface to write these fields will go through.
    """
    if link.permission in (SharePermission.comment, SharePermission.approve):
        # Posting implies a place to post into.
        link.show_comments = True
    elif not link.show_comments:
        # Nothing visible to comment on, so nothing to permit.
        link.permission = SharePermission.view

    # §234b — §234 F1's third setting used to be reconciled here too. It is
    # gone: there is no "show the internal ones" option any more, so there
    # is no pair to keep consistent. The column it wrote is still in the
    # database and is read by nothing, here least of all — writing a dead
    # column would be the one way this rule could come back by accident.


def _require_fields_visibility(link: ShareLink, minimum: FieldsVisibility) -> None:
    """Refuse a metadata level this link does not permit (§33).

    One enforcement point, for the same reason `_require_download_variant`
    is one: the moment two routes each decide independently what a link may
    expose, they eventually disagree, and the disagreement is a leak rather
    than a crash.
    """
    level = link.fields_visibility
    if isinstance(level, str):
        level = FieldsVisibility(level)
    rank = {FieldsVisibility.disabled: 0, FieldsVisibility.basic: 1, FieldsVisibility.full: 2}
    if rank[level] < rank[minimum]:
        raise HTTPException(
            status_code=403,
            detail="This share link does not expose asset fields",
        )


def _available_variants(link: ShareLink, asset) -> list[str]:
    """What this link permits FOR THIS ASSET.

    The link's permission set intersected with what the asset can actually
    produce: a LUT variant is meaningless on an asset with no LUT applied,
    and offering one would produce an export identical to its plain
    counterpart under a label promising otherwise.

    Computed here rather than in the browser on purpose. The client would
    have to re-derive a permission rule to do it, and a second copy of a
    permission rule is how this codebase has repeatedly ended up with two
    that disagree.
    """
    # §143 — the rule itself moved to services/zip_export_service so the
    # zip route and the authenticated bulk route enforce this one rather
    # than each growing a copy.
    from ..services.zip_export_service import available_variants_for

    return available_variants_for(link.allowed_download_variants or [], asset)


def _require_download_variant(link: ShareLink, variant: DownloadVariant) -> None:
    """Refuse a variant this link does not permit (§30).

    The single enforcement point for downloads, deliberately: the old
    boolean was checked in exactly one place, and every new download route
    must keep going through one so the two cannot drift apart.

    A link with no variants is not downloadable at all — that is what every
    pre-§30 link with `allow_download: false` migrated to.
    """
    allowed = link.allowed_download_variants or []
    if variant.value not in allowed:
        raise HTTPException(
            status_code=403,
            detail="This download option is not allowed for this share link",
        )


def _purge_link_zips(share_link_id) -> None:
    """Destroy a link's cached zip archives (§143.5).

    Deactivating or deleting a link revokes access to it, and an archive
    built from it is a copy of its contents — leaving one in storage for
    the remainder of its three-day window would mean the link's own
    deletion did not actually withdraw anything.

    Dispatched rather than done inline: it is S3 work, and the request that
    turned the link off should not wait on it. Best-effort by design — if
    the broker is unreachable the sweep still collects the archive at its
    TTL, so the worst case is late, not never.
    """
    try:
        from ..tasks.zip_tasks import purge_share_link_zips

        send_task_safe(purge_share_link_zips, str(share_link_id))
    except Exception:
        logger.warning("Could not dispatch zip purge for share link %s", share_link_id)


def _get_asset(db: Session, asset_id: uuid.UUID) -> Asset:
    asset = db.query(Asset).filter(Asset.id == asset_id, Asset.deleted_at.is_(None)).first()
    if not asset:
        raise HTTPException(status_code=404, detail="Asset not found")
    return asset


def _get_folder(db: Session, folder_id: uuid.UUID) -> Folder:
    folder = db.query(Folder).filter(Folder.id == folder_id, Folder.deleted_at.is_(None)).first()
    if not folder:
        raise HTTPException(status_code=404, detail="Folder not found")
    return folder


def _validate_asset_in_share(db: Session, link: ShareLink, asset: Asset) -> None:
    """Refuse an asset that is not inside what this link shares.

    §234 — the DECISION lives in one place,
    `services/permissions.asset_is_in_share_scope`, which the share-comment
    routes read too.

    An asset outside the link answers 404 "Share link not found", the same
    as an unknown token and the same as the share-comment routes
    (`validate_asset_in_share`). It used to answer 403 with a reason ("not
    within the shared folder", "not in the shared items"), which told a
    token holder that the uuid they tried is a real asset elsewhere in the
    instance.
    """
    if not (link.folder_id or link.asset_id or link.project_id):
        raise HTTPException(status_code=400, detail="Invalid share link")
    if asset_is_in_share_scope(db, link, asset):
        return
    raise HTTPException(status_code=404, detail=SHARE_NOT_FOUND)


def _get_project_id_from_link(db: Session, link: ShareLink) -> uuid.UUID:
    if link.project_id:
        return link.project_id
    if link.asset_id:
        asset = _get_asset(db, link.asset_id)
        return asset.project_id
    elif link.folder_id:
        folder = db.query(Folder).filter(Folder.id == link.folder_id, Folder.deleted_at.is_(None)).first()
        if not folder:
            raise HTTPException(status_code=404, detail="Shared folder not found")
        return folder.project_id
    raise HTTPException(status_code=400, detail="Invalid share link")


def _log_share_activity(
    db: Session,
    share_link_id: uuid.UUID,
    action: ShareActivityAction,
    actor_email: str,
    actor_name: Optional[str] = None,
    asset_id: Optional[uuid.UUID] = None,
    asset_name: Optional[str] = None,
    dedup_seconds: int = 30,
):
    """Log share activity, skipping duplicates within dedup_seconds window."""
    try:
        cutoff = datetime.now(timezone.utc) - timedelta(seconds=dedup_seconds)
        existing = db.query(ShareLinkActivity).filter(
            ShareLinkActivity.share_link_id == share_link_id,
            ShareLinkActivity.action == action,
            ShareLinkActivity.actor_email == actor_email,
            ShareLinkActivity.asset_id == asset_id,
            ShareLinkActivity.created_at >= cutoff,
        ).first()
        if existing:
            return
        activity = ShareLinkActivity(
            share_link_id=share_link_id,
            action=action,
            actor_email=actor_email,
            actor_name=actor_name,
            asset_id=asset_id,
            asset_name=asset_name,
        )
        db.add(activity)
        db.commit()
    except Exception:
        db.rollback()


def _get_latest_media_file(db: Session, asset_id: uuid.UUID) -> Optional[MediaFile]:
    """Get the first media file from the latest ready version of an asset."""
    version = db.query(AssetVersion).filter(
        AssetVersion.asset_id == asset_id,
        AssetVersion.deleted_at.is_(None),
        AssetVersion.processing_status == ProcessingStatus.ready,
    ).order_by(AssetVersion.version_number.desc()).first()
    if not version:
        return None
    return db.query(MediaFile).filter(MediaFile.version_id == version.id).first()


def _viewable_version(db: Session, link: ShareLink, asset_id: uuid.UUID, version_id: uuid.UUID):
    """The version of `asset_id` a viewer of this link may ask for by id.

    It has to be a live, ready version of this asset, and on a link with
    `show_versions` off only the latest one. Every refusal is the same 404,
    so the answer says nothing about which versions exist.
    """
    version = live_version(db, asset_id, version_id)
    if version and version.processing_status != ProcessingStatus.ready:
        version = None
    if version and not link.show_versions:
        latest = latest_ready_version(db, asset_id)
        if not latest or latest.id != version.id:
            version = None
    if not version:
        raise HTTPException(status_code=404, detail="Version not found")
    return version


def _media_file_for(db: Session, link: ShareLink, asset_id: uuid.UUID, version_id: Optional[uuid.UUID]) -> Optional[MediaFile]:
    """The media file to serve: the requested version's, else the latest ready one."""
    if version_id is None:
        return _get_latest_media_file(db, asset_id)
    version = _viewable_version(db, link, asset_id, version_id)
    return db.query(MediaFile).filter(MediaFile.version_id == version.id).first()


# ── Share links ───────────────────────────────────────────────────────────────

@router.post("/assets/{asset_id}/share", response_model=ShareLinkResponse, status_code=status.HTTP_201_CREATED)
def create_share_link(
    asset_id: uuid.UUID,
    body: ShareLinkCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    asset = _get_asset(db, asset_id)
    require_project_role(db, asset.project_id, current_user, ProjectRole.editor)

    token = secrets.token_urlsafe(32)
    if body.password:
        pwd_bytes = body.password[:72].encode('utf-8')
        salt = bcrypt.gensalt()
        password_hash = bcrypt.hashpw(pwd_bytes, salt).decode('utf-8')
        password_encrypted = encrypt_password(body.password)
    else:
        password_hash = None
        password_encrypted = None

    link = ShareLink(
        asset_id=asset_id,
        token=token,
        created_by=current_user.id,
        title=body.title if body.title else asset.name,
        description=body.description,
        expires_at=body.expires_at,
        password_hash=password_hash,
        password_encrypted=password_encrypted,
        permission=body.permission,
        allowed_download_variants=variant_values(body.allowed_download_variants),
        fields_visibility=body.fields_visibility,
        show_versions=body.show_versions,
        show_comments=body.show_comments,
        show_watermark=body.show_watermark,
        appearance=body.appearance.model_dump(),
    )
    # §189 — a create request can hand-construct the same contradiction in
    # one shot, with no PATCH involved.
    _reconcile_comment_settings(link)
    db.add(link)
    db.add(ActivityLog(user_id=current_user.id, asset_id=asset_id, action=ActivityAction.shared))
    db.commit()
    db.refresh(link)
    return link


@router.get("/assets/{asset_id}/shares", response_model=list[ShareLinkResponse])
def list_share_links(
    asset_id: uuid.UUID,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    asset = _get_asset(db, asset_id)
    require_project_role(db, asset.project_id, current_user, ProjectRole.editor)
    return db.query(ShareLink).filter(
        ShareLink.asset_id == asset_id,
        ShareLink.deleted_at.is_(None),
    ).all()


@router.get("/share/{token}", response_model=ShareLinkValidateResponse, dependencies=[Depends(rate_limit("share_validate", 30, 60))])
def validate_share_link_endpoint(
    token: str,
    password: Optional[str] = None,
    log_open: bool = False,
    db: Session = Depends(get_db),
    current_user: Optional[User] = Depends(get_optional_user),
):
    """Public endpoint — optional auth. For secure links, requires authenticated user."""
    link = validate_share_link(db, token)

    # Check secure visibility — requires authenticated user
    if link.visibility == "secure":
        if not current_user:
            return ShareLinkValidateResponse(
                requires_auth=True,
                requires_password=False,
                title=link.title,
                permission=link.permission,
                visibility=link.visibility,
            )

    # Resolve folder name if this is a folder share
    folder_name = None
    project_name = None
    if link.folder_id:
        folder = db.query(Folder).filter(Folder.id == link.folder_id, Folder.deleted_at.is_(None)).first()
        if folder:
            folder_name = folder.name
    if link.project_id:
        project = db.query(Project).filter(Project.id == link.project_id, Project.deleted_at.is_(None)).first()
        if project:
            project_name = project.name

    session_id = None
    if link.password_hash:
        if not password:
            return ShareLinkValidateResponse(
                requires_password=True,
                title=link.title,
                permission=link.permission,
            )
        try:
            plain_bytes = password[:72].encode('utf-8')
            hashed_bytes = link.password_hash.encode('utf-8')
            if not bcrypt.checkpw(plain_bytes, hashed_bytes):
                raise HTTPException(status_code=403, detail="Incorrect password")
        except ValueError:
            raise HTTPException(status_code=403, detail="Incorrect password")
        # Password verified — create a session so subsequent requests skip re-verification
        session_id = secrets.token_urlsafe(32)
        create_share_session(token, session_id)

    if log_open:
        actor_email = current_user.email if current_user else "anonymous"
        actor_name = current_user.name if current_user else None
        _log_share_activity(db, link.id, ShareActivityAction.opened, actor_email=actor_email, actor_name=actor_name)

    # Build asset details for asset shares
    asset_data = None
    branding_data = None
    if link.asset_id:
        asset = _get_asset(db, link.asset_id)
        # Get thumbnail URL
        media_file = _get_latest_media_file(db, asset.id)
        thumbnail_url = None
        if media_file and media_file.s3_key_thumbnail:
            thumbnail_url = proxy_url_for(media_file.s3_key_thumbnail)
        # Get stream URL
        stream_url = None
        alpha_stream_url = None
        if media_file:
            if media_file.s3_key_processed:
                if asset.asset_type == AssetType.video:
                    # Route through /stream/hls so S3 can stay private (#51)
                    hls_token = create_hls_token(media_file.s3_key_processed)
                    stream_url = f"/stream/hls/master.m3u8?token={hls_token}"
                    alpha_stream_url = alpha_stream_url_for(media_file)
                else:
                    stream_url = proxy_url_for(media_file.s3_key_processed)
            elif media_file.s3_key_raw:
                stream_url = proxy_url_for(media_file.s3_key_raw)

        asset_data = {
            "id": str(asset.id),
            "name": asset.name,
            "asset_type": asset.asset_type.value if hasattr(asset.asset_type, 'value') else str(asset.asset_type),
            "description": asset.description,
            "thumbnail_url": thumbnail_url,
            "stream_url": stream_url,
            "alpha_stream_url": alpha_stream_url,
            "applied_lut_id": str(asset.applied_lut_id) if asset.applied_lut_id else None,
            "download_variants": _available_variants(link, asset),
        }
        # Get project branding
        branding = db.query(ProjectBranding).filter(
            ProjectBranding.project_id == asset.project_id
        ).first()
        if branding:
            branding_data = {
                # §235 — a key this project does not own is not passed on,
                # the same rule routers/branding.py applies when it signs
                # one. Note this field hands out the raw S3 KEY, not a
                # signed URL, despite its name — nothing here signs
                # anything, so an unowned value was never a token leak; it
                # was an arbitrary internal path echoed to an anonymous
                # share visitor. (That mismatch is also why the share
                # viewer's logo has never rendered: the browser resolves
                # this against the API origin and gets a 404. Left alone —
                # fixing it is a frontend/response-shape change, not this
                # task.)
                "logo_url": (
                    branding.logo_s3_key
                    if is_owned_project_logo_key(branding.project_id, branding.logo_s3_key)
                    else None
                ),
                "primary_color": branding.primary_color,
                "custom_title": branding.custom_title,
                "custom_footer": branding.custom_footer,
            }

    # Resolve creator name
    creator = db.query(User).filter(User.id == link.created_by).first()
    created_by_name = creator.name if creator else None

    return ShareLinkValidateResponse(
        asset_id=link.asset_id,
        folder_id=link.folder_id,
        project_id=link.project_id,
        folder_name=folder_name,
        project_name=project_name,
        title=link.title,
        description=link.description,
        permission=link.permission,
        visibility=link.visibility,
        allowed_download_variants=link.allowed_download_variants or [],
        fields_visibility=link.fields_visibility,
        show_versions=link.show_versions,
        show_comments=link.show_comments,
        show_watermark=link.show_watermark,
        appearance=link.appearance,
        requires_password=False,
        created_by_name=created_by_name,
        viewer_name=current_user.name if current_user else None,
        viewer_email=current_user.email if current_user else None,
        asset=asset_data,
        branding=branding_data,
        share_session=session_id,
        # §209 — the browser needs this to cap how long it remembers a
        # guest's name for this link; see the field's own note.
        expires_at=link.expires_at,
    )


def _may_read_link_password(
    db: Session, link: ShareLink, project_id: uuid.UUID, user: User
) -> bool:
    """Who may see a link's passphrase in clear: the link's creator, the
    project's owner or admin ("Manager"), or a superadmin.

    The passphrase is stored reversibly (`password_encrypted`) so the
    settings panel can show it back to the people who manage the link.
    `/details` itself only requires a project VIEWER, and it used to decrypt
    the passphrase for every one of them — so anyone who could open the
    settings panel could read the secret of a password-protected link.
    Editors are deliberately not included: they may still SET or clear the
    passphrase (PATCH requires editor), they just are not shown the current
    one unless they created the link.
    """
    if link.created_by is not None and link.created_by == user.id:
        return True
    if user.role == UserGlobalRole.superadmin:
        return True
    member = get_project_member(db, project_id, user.id)
    return member is not None and member.role in (ProjectRole.owner, ProjectRole.admin)


def _share_link_response(link: ShareLink, *, reveal_password: bool) -> ShareLinkResponse:
    """Build ShareLinkResponse from the ORM row.

    `has_password` is always computed. `password_value` (the decrypted
    passphrase) is filled only when `reveal_password` is True, which the
    caller decides with `_may_read_link_password` — keyword-only with no
    default, so a new caller has to make that decision explicitly.
    """
    response = ShareLinkResponse.model_validate(link)
    response.has_password = link.password_hash is not None and link.password_hash != ''
    response.password_value = None
    if reveal_password and link.password_encrypted:
        try:
            response.password_value = decrypt_password(link.password_encrypted)
        except Exception:
            response.password_value = None
    return response


# ── Authenticated share link details (for settings panel) ────────────────────

@router.get("/share/{token}/details", response_model=ShareLinkResponse)
def get_share_link_details(
    token: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Authenticated endpoint returning full share link details for the settings panel."""
    link = db.query(ShareLink).filter(
        ShareLink.token == token,
        ShareLink.deleted_at.is_(None),
    ).first()
    if not link:
        raise HTTPException(status_code=404, detail="Share link not found")
    project_id = _get_project_id_from_link(db, link)
    require_project_role(db, project_id, current_user, ProjectRole.viewer)
    return _share_link_response(
        link,
        reveal_password=_may_read_link_password(db, link, project_id, current_user),
    )


# ── PATCH share link ─────────────────────────────────────────────────────────

@router.patch("/share/{token}", response_model=ShareLinkResponse)
def update_share_link(
    token: str,
    body: ShareLinkUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    link = db.query(ShareLink).filter(ShareLink.token == token, ShareLink.deleted_at.is_(None)).first()
    if not link:
        raise HTTPException(status_code=404, detail="Share link not found")
    project_id = _get_project_id_from_link(db, link)
    require_project_role(db, project_id, current_user, ProjectRole.editor)

    updates = body.model_dump(exclude_unset=True)

    # Handle password separately — hash + encrypt for reversible admin display
    if "password" in updates:
        raw_password = updates.pop("password")
        if raw_password:
            pwd_bytes = raw_password[:72].encode('utf-8')
            salt = bcrypt.gensalt()
            link.password_hash = bcrypt.hashpw(pwd_bytes, salt).decode('utf-8')
            link.password_encrypted = encrypt_password(raw_password)
        else:
            link.password_hash = None
            link.password_encrypted = None

    # Convert appearance Pydantic model to dict
    if "appearance" in updates and updates["appearance"] is not None:
        updates["appearance"] = body.appearance.model_dump()

    # Same reason as appearance above: the setattr loop below would put raw
    # enum members into a JSON column. Note this deliberately runs for an
    # EMPTY list too — clearing every variant is how downloads get turned
    # off, so it must not be mistaken for "unset".
    if "allowed_download_variants" in updates and updates["allowed_download_variants"] is not None:
        updates["allowed_download_variants"] = variant_values(updates["allowed_download_variants"])

    # §143 — a deactivated link's cached archives must go with it, not sit
    # in storage for the rest of their three days. Captured BEFORE the
    # setattr loop because afterwards there is no way to tell an
    # already-disabled link from one being disabled now.
    was_enabled = link.is_enabled
    turning_off = (
        "is_enabled" in updates and not updates["is_enabled"] and was_enabled
    )
    # Clearing every download variant is the other way downloads get turned
    # off (§30), and it has the same consequence for an archive already
    # built: nobody may fetch it any more, so it should not be kept.
    downloads_revoked = (
        "allowed_download_variants" in updates
        and not updates["allowed_download_variants"]
        and bool(link.allowed_download_variants)
    )

    # An archive built while versions were on may hold older ones.
    versions_hidden = updates.get("show_versions") is False and bool(link.show_versions)

    for key, value in updates.items():
        setattr(link, key, value)

    # AFTER the loop: whichever of the two arrived is now on `link`, so this
    # reconciles the pair rather than guessing which one the caller meant.
    _reconcile_comment_settings(link)

    db.commit()
    db.refresh(link)

    if turning_off or downloads_revoked or versions_hidden:
        _purge_link_zips(link.id)

    # Same rule as /details: an editor may change the passphrase but is not
    # handed back the current one unless they may read it there too.
    return _share_link_response(
        link,
        reveal_password=_may_read_link_password(db, link, project_id, current_user),
    )


@router.delete("/share/{token}", status_code=status.HTTP_204_NO_CONTENT)
def revoke_share_link(
    token: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    link = db.query(ShareLink).filter(ShareLink.token == token, ShareLink.deleted_at.is_(None)).first()
    if not link:
        raise HTTPException(status_code=404, detail="Share link not found")
    project_id = _get_project_id_from_link(db, link)
    require_project_role(db, project_id, current_user, ProjectRole.editor)
    link.deleted_at = datetime.now(timezone.utc)
    db.commit()
    _purge_link_zips(link.id)


# ── Folder share links ───────────────────────────────────────────────────────

@router.post("/folders/{folder_id}/share", response_model=ShareLinkResponse, status_code=status.HTTP_201_CREATED)
def create_folder_share_link(
    folder_id: uuid.UUID,
    body: ShareLinkCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    folder = _get_folder(db, folder_id)
    require_project_role(db, folder.project_id, current_user, ProjectRole.editor)

    token = secrets.token_urlsafe(32)
    if body.password:
        pwd_bytes = body.password[:72].encode('utf-8')
        salt = bcrypt.gensalt()
        password_hash = bcrypt.hashpw(pwd_bytes, salt).decode('utf-8')
        password_encrypted = encrypt_password(body.password)
    else:
        password_hash = None
        password_encrypted = None

    link = ShareLink(
        folder_id=folder_id,
        token=token,
        created_by=current_user.id,
        title=body.title if body.title else folder.name,
        description=body.description,
        expires_at=body.expires_at,
        password_hash=password_hash,
        password_encrypted=password_encrypted,
        permission=body.permission,
        allowed_download_variants=variant_values(body.allowed_download_variants),
        fields_visibility=body.fields_visibility,
        show_versions=body.show_versions,
        show_comments=body.show_comments,
        show_watermark=body.show_watermark,
        appearance=body.appearance.model_dump(),
    )
    # §189 — a create request can hand-construct the same contradiction in
    # one shot, with no PATCH involved.
    _reconcile_comment_settings(link)
    db.add(link)
    db.commit()
    db.refresh(link)
    return link


@router.post("/projects/{project_id}/share", response_model=ShareLinkResponse, status_code=status.HTTP_201_CREATED)
def create_project_share_link(
    project_id: uuid.UUID,
    body: ShareLinkCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Create a share link for the project root (all root-level folders and assets)."""
    project = db.query(Project).filter(Project.id == project_id, Project.deleted_at.is_(None)).first()
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    require_project_role(db, project_id, current_user, ProjectRole.editor)

    token = secrets.token_urlsafe(32)
    if body.password:
        pwd_bytes = body.password[:72].encode('utf-8')
        salt = bcrypt.gensalt()
        password_hash = bcrypt.hashpw(pwd_bytes, salt).decode('utf-8')
        password_encrypted = encrypt_password(body.password)
    else:
        password_hash = None
        password_encrypted = None

    link = ShareLink(
        project_id=project_id,
        token=token,
        created_by=current_user.id,
        title=body.title if body.title else project.name,
        description=body.description,
        expires_at=body.expires_at,
        password_hash=password_hash,
        password_encrypted=password_encrypted,
        permission=body.permission,
        allowed_download_variants=variant_values(body.allowed_download_variants),
        fields_visibility=body.fields_visibility,
        show_versions=body.show_versions,
        show_comments=body.show_comments,
        show_watermark=body.show_watermark,
        appearance=body.appearance.model_dump(),
    )
    # §189 — a create request can hand-construct the same contradiction in
    # one shot, with no PATCH involved.
    _reconcile_comment_settings(link)
    db.add(link)
    db.commit()
    db.refresh(link)
    return link


@router.post("/projects/{project_id}/share/user", response_model=DirectShareResponse, status_code=status.HTTP_201_CREATED)
def share_project_with_user(
    project_id: uuid.UUID,
    body: DirectShareCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Share entire project with a user by email or user_id. Sends notification email."""
    user_id = body.user_id
    if not user_id and body.email:
        from ..services.auth_service import get_user_by_email
        user = get_user_by_email(db, body.email)
        if user:
            user_id = user.id
        else:
            raise HTTPException(status_code=404, detail="User not found with that email")
    if not user_id:
        raise HTTPException(status_code=400, detail="user_id or email required")

    project = db.query(Project).filter(Project.id == project_id, Project.deleted_at.is_(None)).first()
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    require_project_role(db, project_id, current_user, ProjectRole.editor)

    # For project shares, we store as an AssetShare with project_id context
    # Use the first root folder or create a project-level share
    # Send notification email
    shared_user = db.query(User).filter(User.id == user_id).first()
    if shared_user:
        if body.share_token:
            project_link = f"{settings.frontend_url}/share/{body.share_token}"
        else:
            project_link = f"{settings.frontend_url}/projects/{project_id}"
        send_task_safe(send_share_email,
            to_email=shared_user.email,
            sharer_name=current_user.name or current_user.email,
            asset_name=project.name,
            asset_link=project_link,
            permission=body.permission.value if body.permission else None,
        )

    return DirectShareResponse(
        id=uuid.uuid4(),
        asset_id=None,
        folder_id=None,
        shared_with_user_id=user_id,
        shared_with_team_id=None,
        permission=body.permission or "view",
        shared_by=current_user.id,
        created_at=datetime.now(timezone.utc),
    )


@router.get("/folders/{folder_id}/shares", response_model=list[ShareLinkResponse])
def list_folder_share_links(
    folder_id: uuid.UUID,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    folder = _get_folder(db, folder_id)
    require_project_role(db, folder.project_id, current_user, ProjectRole.viewer)
    return db.query(ShareLink).filter(
        ShareLink.folder_id == folder_id,
        ShareLink.deleted_at.is_(None),
    ).all()


# ── Folder direct user/team sharing ──────────────────────────────────────────

@router.post("/folders/{folder_id}/share/user", response_model=DirectShareResponse, status_code=status.HTTP_201_CREATED)
def share_folder_with_user(
    folder_id: uuid.UUID,
    body: DirectShareCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    # Resolve user_id from email if not provided
    user_id = body.user_id
    if not user_id and body.email:
        from ..services.auth_service import get_user_by_email
        user = get_user_by_email(db, body.email)
        if user:
            user_id = user.id
        else:
            raise HTTPException(status_code=404, detail="User not found with that email")
    if not user_id:
        raise HTTPException(status_code=400, detail="user_id or email required")

    folder = _get_folder(db, folder_id)
    require_project_role(db, folder.project_id, current_user, ProjectRole.editor)

    # Upsert: reactivate if soft-deleted
    existing = db.query(AssetShare).filter(
        AssetShare.folder_id == folder_id,
        AssetShare.shared_with_user_id == user_id,
    ).first()
    if existing:
        if existing.deleted_at is None:
            existing.permission = body.permission
        else:
            existing.deleted_at = None
            existing.permission = body.permission
        db.commit()
        db.refresh(existing)
        return existing

    share = AssetShare(
        folder_id=folder_id,
        shared_with_user_id=user_id,
        permission=body.permission,
        shared_by=current_user.id,
    )
    db.add(share)
    db.commit()
    db.refresh(share)

    # Send share email
    shared_user = db.query(User).filter(User.id == user_id).first()
    if shared_user:
        if body.share_token:
            folder_link = f"{settings.frontend_url}/share/{body.share_token}"
        else:
            folder_link = f"{settings.frontend_url}/projects/{folder.project_id}?folder={folder_id}"
        send_task_safe(send_share_email,
            to_email=shared_user.email,
            sharer_name=current_user.name or current_user.email,
            asset_name=folder.name,
            asset_link=folder_link,
            permission=body.permission.value if body.permission else None,
        )

    return share


@router.post("/folders/{folder_id}/share/team", response_model=DirectShareResponse, status_code=status.HTTP_201_CREATED)
def share_folder_with_team(
    folder_id: uuid.UUID,
    body: DirectShareCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    if not body.team_id:
        raise HTTPException(status_code=400, detail="team_id required")
    folder = _get_folder(db, folder_id)
    require_project_role(db, folder.project_id, current_user, ProjectRole.editor)

    existing = db.query(AssetShare).filter(
        AssetShare.folder_id == folder_id,
        AssetShare.shared_with_team_id == body.team_id,
    ).first()
    if existing:
        if existing.deleted_at is None:
            existing.permission = body.permission
        else:
            existing.deleted_at = None
            existing.permission = body.permission
        db.commit()
        db.refresh(existing)
        return existing

    share = AssetShare(
        folder_id=folder_id,
        shared_with_team_id=body.team_id,
        permission=body.permission,
        shared_by=current_user.id,
    )
    db.add(share)
    db.commit()
    db.refresh(share)
    return share


# ── Delete folder share ──────────────────────────────────────────────────────

@router.get("/folders/{folder_id}/direct-shares")
def list_folder_direct_shares(
    folder_id: uuid.UUID,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """List direct user shares for a folder."""
    folder = _get_folder(db, folder_id)
    require_project_role(db, folder.project_id, current_user, ProjectRole.viewer)
    shares = db.query(AssetShare).filter(
        AssetShare.folder_id == folder_id,
        AssetShare.deleted_at.is_(None),
        AssetShare.shared_with_user_id.isnot(None),
    ).all()
    return [{"id": str(s.id), "shared_with_user_id": str(s.shared_with_user_id), "permission": s.permission.value} for s in shares]


@router.get("/assets/{asset_id}/direct-shares")
def list_asset_direct_shares(
    asset_id: uuid.UUID,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """List direct user shares for an asset."""
    asset = _get_asset(db, asset_id)
    require_project_role(db, asset.project_id, current_user, ProjectRole.viewer)
    shares = db.query(AssetShare).filter(
        AssetShare.asset_id == asset_id,
        AssetShare.deleted_at.is_(None),
        AssetShare.shared_with_user_id.isnot(None),
    ).all()
    return [{"id": str(s.id), "shared_with_user_id": str(s.shared_with_user_id), "permission": s.permission.value} for s in shares]


@router.delete("/folders/{folder_id}/shares/{share_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_folder_share(
    folder_id: uuid.UUID,
    share_id: uuid.UUID,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    folder = _get_folder(db, folder_id)
    require_project_role(db, folder.project_id, current_user, ProjectRole.editor)

    share = db.query(AssetShare).filter(
        AssetShare.id == share_id,
        AssetShare.folder_id == folder_id,
        AssetShare.deleted_at.is_(None),
    ).first()
    if not share:
        raise HTTPException(status_code=404, detail="Share not found")

    share.deleted_at = datetime.now(timezone.utc)
    db.commit()


# ── Direct user/team sharing (assets) ────────────────────────────────────────

@router.post("/assets/{asset_id}/share/user", response_model=DirectShareResponse, status_code=status.HTTP_201_CREATED)
def share_with_user(
    asset_id: uuid.UUID,
    body: DirectShareCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    # Resolve user_id from email if not provided
    user_id = body.user_id
    if not user_id and body.email:
        from ..services.auth_service import get_user_by_email
        user = get_user_by_email(db, body.email)
        if user:
            user_id = user.id
        else:
            raise HTTPException(status_code=404, detail="User not found with that email")
    if not user_id:
        raise HTTPException(status_code=400, detail="user_id or email required")

    asset = _get_asset(db, asset_id)
    require_project_role(db, asset.project_id, current_user, ProjectRole.editor)

    # Upsert: reactivate if soft-deleted
    existing = db.query(AssetShare).filter(
        AssetShare.asset_id == asset_id,
        AssetShare.shared_with_user_id == user_id,
    ).first()
    if existing:
        if existing.deleted_at is None:
            existing.permission = body.permission
        else:
            existing.deleted_at = None
            existing.permission = body.permission
        db.commit()
        db.refresh(existing)
        return existing

    share = AssetShare(
        asset_id=asset_id,
        shared_with_user_id=user_id,
        permission=body.permission,
        shared_by=current_user.id,
    )
    db.add(share)
    db.add(ActivityLog(user_id=current_user.id, asset_id=asset_id, action=ActivityAction.shared))
    db.commit()
    db.refresh(share)

    # Send share email
    shared_user = db.query(User).filter(User.id == user_id).first()
    if shared_user:
        # Use share link URL if token provided, otherwise internal URL
        if body.share_token:
            asset_link = f"{settings.frontend_url}/share/{body.share_token}"
        else:
            asset_link = f"{settings.frontend_url}/projects/{asset.project_id}/assets/{asset_id}"
        send_task_safe(send_share_email,
            to_email=shared_user.email,
            sharer_name=current_user.name or current_user.email,
            asset_name=asset.name,
            asset_link=asset_link,
            permission=body.permission.value if body.permission else None,
        )

    return share


@router.post("/assets/{asset_id}/share/team", response_model=DirectShareResponse, status_code=status.HTTP_201_CREATED)
def share_with_team(
    asset_id: uuid.UUID,
    body: DirectShareCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    if not body.team_id:
        raise HTTPException(status_code=400, detail="team_id required")
    asset = _get_asset(db, asset_id)
    require_project_role(db, asset.project_id, current_user, ProjectRole.editor)

    existing = db.query(AssetShare).filter(
        AssetShare.asset_id == asset_id,
        AssetShare.shared_with_team_id == body.team_id,
    ).first()
    if existing:
        if existing.deleted_at is None:
            existing.permission = body.permission
        else:
            existing.deleted_at = None
            existing.permission = body.permission
        db.commit()
        db.refresh(existing)
        return existing

    share = AssetShare(
        asset_id=asset_id,
        shared_with_team_id=body.team_id,
        permission=body.permission,
        shared_by=current_user.id,
    )
    db.add(share)
    db.add(ActivityLog(user_id=current_user.id, asset_id=asset_id, action=ActivityAction.shared))
    db.commit()
    db.refresh(share)
    return share


# ── Project-level share link listing ──────────────────────────────────────────

@router.get("/projects/{project_id}/share-links", response_model=list[ShareLinkListItem])
def list_project_share_links(
    project_id: uuid.UUID,
    search: Optional[str] = Query(default=None),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    require_project_role(db, project_id, current_user, ProjectRole.viewer)

    # Subquery for view_count and last_viewed_at
    activity_stats = db.query(
        ShareLinkActivity.share_link_id,
        sa_func.count(case((ShareLinkActivity.action == ShareActivityAction.opened, 1))).label("view_count"),
        sa_func.max(ShareLinkActivity.created_at).label("last_viewed_at"),
    ).group_by(ShareLinkActivity.share_link_id).subquery()

    # Asset share links
    asset_query = (
        db.query(
            ShareLink.id,
            ShareLink.token,
            ShareLink.title,
            ShareLink.description,
            ShareLink.is_enabled,
            ShareLink.permission,
            sqlalchemy.literal("asset").label("share_type"),
            Asset.name.label("target_name"),
            sa_func.coalesce(activity_stats.c.view_count, 0).label("view_count"),
            activity_stats.c.last_viewed_at,
        )
        .join(Asset, ShareLink.asset_id == Asset.id)
        .outerjoin(activity_stats, ShareLink.id == activity_stats.c.share_link_id)
        .filter(
            Asset.project_id == project_id,
            ShareLink.deleted_at.is_(None),
            Asset.deleted_at.is_(None),
        )
    )

    # Folder share links
    folder_query = (
        db.query(
            ShareLink.id,
            ShareLink.token,
            ShareLink.title,
            ShareLink.description,
            ShareLink.is_enabled,
            ShareLink.permission,
            sqlalchemy.literal("folder").label("share_type"),
            Folder.name.label("target_name"),
            sa_func.coalesce(activity_stats.c.view_count, 0).label("view_count"),
            activity_stats.c.last_viewed_at,
        )
        .join(Folder, ShareLink.folder_id == Folder.id)
        .outerjoin(activity_stats, ShareLink.id == activity_stats.c.share_link_id)
        .filter(
            Folder.project_id == project_id,
            ShareLink.deleted_at.is_(None),
            Folder.deleted_at.is_(None),
        )
    )

    # Project root share links
    project_query = (
        db.query(
            ShareLink.id,
            ShareLink.token,
            ShareLink.title,
            ShareLink.description,
            ShareLink.is_enabled,
            ShareLink.permission,
            sqlalchemy.literal("folder").label("share_type"),
            # Project.name, NOT ShareLink.title again. Selecting title twice made
            # it a duplicate column in the compound SELECT below, and the two
            # collapsed to one under the union's keying -- so row.title returned
            # the target's name for EVERY branch, not just this one.
            Project.name.label("target_name"),
            sa_func.coalesce(activity_stats.c.view_count, 0).label("view_count"),
            activity_stats.c.last_viewed_at,
        )
        .join(Project, ShareLink.project_id == Project.id)
        .outerjoin(activity_stats, ShareLink.id == activity_stats.c.share_link_id)
        .filter(
            ShareLink.project_id == project_id,
            ShareLink.deleted_at.is_(None),
        )
    )

    if search:
        # §233 — the helper moved to services/search.py, which is now the one
        # place that knows this. The `escape=` argument is new: this site
        # escaped the characters and then never told the database what the
        # escape character was, which works only because PostgreSQL's default
        # happens to be a backslash.
        pattern = like_contains(search)
        asset_query = asset_query.filter(
            ShareLink.title.ilike(pattern, escape=LIKE_ESCAPE)
        )
        folder_query = folder_query.filter(
            ShareLink.title.ilike(pattern, escape=LIKE_ESCAPE)
        )
        project_query = project_query.filter(
            ShareLink.title.ilike(pattern, escape=LIKE_ESCAPE)
        )

    results = asset_query.union_all(folder_query).union_all(project_query).all()

    return [
        ShareLinkListItem(
            id=row.id,
            token=row.token,
            title=row.title,
            description=row.description,
            is_enabled=row.is_enabled,
            permission=row.permission,
            share_type=row.share_type,
            target_name=row.target_name,
            view_count=row.view_count,
            last_viewed_at=row.last_viewed_at,
        )
        for row in results
    ]


# ── Share link activity ───────────────────────────────────────────────────────

@router.get("/share/{token}/activity", response_model=list[ShareLinkActivityResponse])
def get_share_link_activity(
    token: str,
    page: int = 1,
    per_page: int = 50,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    link = db.query(ShareLink).filter(ShareLink.token == token, ShareLink.deleted_at.is_(None)).first()
    if not link:
        raise HTTPException(status_code=404, detail="Share link not found")
    project_id = _get_project_id_from_link(db, link)
    require_project_role(db, project_id, current_user, ProjectRole.viewer)

    offset = (page - 1) * per_page
    activities = db.query(ShareLinkActivity).filter(
        ShareLinkActivity.share_link_id == link.id,
    ).order_by(ShareLinkActivity.created_at.desc()).offset(offset).limit(per_page).all()
    return activities


# ── Add asset to existing share link ──────────────────────────────────────────

@router.post("/share/{token}/add-asset/{asset_id}", status_code=status.HTTP_200_OK)
def add_asset_to_share_link(
    token: str,
    asset_id: uuid.UUID,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Add an asset to an existing share link. Converts single-asset links to project-level."""
    link = db.query(ShareLink).filter(
        ShareLink.token == token,
        ShareLink.deleted_at.is_(None),
    ).first()
    if not link:
        raise HTTPException(status_code=404, detail="Share link not found")

    asset = db.query(Asset).filter(Asset.id == asset_id, Asset.deleted_at.is_(None)).first()
    if not asset:
        raise HTTPException(status_code=404, detail="Asset not found")

    # Determine the share link's project
    link_project_id = _get_project_id_from_link(db, link)

    # Ensure caller has editor role
    if link_project_id:
        require_project_role(db, link_project_id, current_user, ProjectRole.editor)

    # Ensure the asset belongs to the same project
    if link_project_id and asset.project_id != link_project_id:
        raise HTTPException(status_code=403, detail="Asset does not belong to this share link's project")

    # Check if asset is already the direct target
    if link.asset_id == asset_id:
        return {"detail": "Asset already included in this share link"}

    # Check if asset is already in share_link_items
    existing_item = db.query(ShareLinkItem).filter(
        ShareLinkItem.share_link_id == link.id,
        ShareLinkItem.asset_id == asset_id,
    ).first()
    if existing_item:
        return {"detail": "Asset already included in this share link"}

    # If this is a single-asset share link, migrate to multi-item mode
    if link.asset_id and not link.project_id:
        old_asset_id = link.asset_id
        link.project_id = link_project_id
        link.asset_id = None
        db.flush()
        # Add the original asset as a ShareLinkItem
        db.add(ShareLinkItem(share_link_id=link.id, asset_id=old_asset_id))

    # If this is a folder-only share, migrate to multi-item mode
    if link.folder_id and not link.project_id:
        old_folder_id = link.folder_id
        link.project_id = link_project_id
        link.folder_id = None
        db.flush()
        # Add the original folder as a ShareLinkItem
        db.add(ShareLinkItem(share_link_id=link.id, folder_id=old_folder_id))

    # Set project_id if not yet set
    if not link.project_id:
        link.project_id = link_project_id or asset.project_id
        db.flush()

    # Add the new asset
    db.add(ShareLinkItem(share_link_id=link.id, asset_id=asset_id))
    db.commit()
    return {"detail": "Asset added to share link"}


@router.post("/projects/{project_id}/share/multi", response_model=ShareLinkResponse, status_code=status.HTTP_201_CREATED)
def create_multi_share_link(
    project_id: uuid.UUID,
    body: MultiShareCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Create a single share link containing multiple selected assets and/or folders."""
    project = db.query(Project).filter(Project.id == project_id, Project.deleted_at.is_(None)).first()
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    require_project_role(db, project_id, current_user, ProjectRole.editor)

    if not body.asset_ids and not body.folder_ids:
        raise HTTPException(status_code=400, detail="At least one asset or folder is required")

    # Validate all assets belong to this project
    for aid in body.asset_ids:
        asset = db.query(Asset).filter(Asset.id == aid, Asset.deleted_at.is_(None)).first()
        if not asset or asset.project_id != project_id:
            raise HTTPException(status_code=400, detail=f"Asset {aid} not found in this project")

    # Validate all folders belong to this project
    for fid in body.folder_ids:
        folder = db.query(Folder).filter(Folder.id == fid, Folder.deleted_at.is_(None)).first()
        if not folder or folder.project_id != project_id:
            raise HTTPException(status_code=400, detail=f"Folder {fid} not found in this project")

    # Determine title
    title = body.title
    if not title:
        count = len(body.asset_ids) + len(body.folder_ids)
        title = f"{count} items"

    token = secrets.token_urlsafe(32)
    password_hash = None
    password_encrypted = None
    if body.password:
        plain_bytes = body.password[:72].encode("utf-8")
        password_hash = bcrypt.hashpw(plain_bytes, bcrypt.gensalt()).decode("utf-8")
        try:
            password_encrypted = encrypt_password(body.password)
        except Exception:
            pass

    link = ShareLink(
        project_id=project_id,
        token=token,
        title=title,
        description=None,
        is_enabled=True,
        permission=body.permission,
        visibility=body.visibility,
        allowed_download_variants=variant_values(body.allowed_download_variants),
        fields_visibility=body.fields_visibility,
        show_versions=body.show_versions,
        show_comments=body.show_comments,
        show_watermark=body.show_watermark,
        password_hash=password_hash,
        password_encrypted=password_encrypted,
        expires_at=body.expires_at,
        appearance=body.appearance.model_dump(),
        created_by=current_user.id,
    )
    # §189 — a create request can hand-construct the same contradiction in
    # one shot, with no PATCH involved.
    _reconcile_comment_settings(link)
    db.add(link)
    db.flush()

    # Insert share_link_items
    for aid in body.asset_ids:
        db.add(ShareLinkItem(share_link_id=link.id, asset_id=aid))
    for fid in body.folder_ids:
        db.add(ShareLinkItem(share_link_id=link.id, folder_id=fid))

    db.commit()
    db.refresh(link)
    return link


# ── Folder share public endpoints ─────────────────────────────────────────────

def _latest_ready_size():
    """Correlated scalar subquery: the byte size this listing shows for an asset.

    Must match `_get_latest_media_file` exactly — latest **ready** version
    (not merely "not failed"), then its media file — because that is what
    populates each row's `file_size`. If the aggregate used a looser
    definition, the footer's total would not equal the sum of the sizes on
    screen, which is the bug this replaces, wearing a different hat.

    A correlated subquery rather than a join: an asset has one row per
    version, and joining multiplies it, which would corrupt the COUNT and
    the page slice sitting next to this in the same query.
    """
    latest_ready = (
        sqlalchemy.select(AssetVersion.id)
        .where(
            AssetVersion.asset_id == Asset.id,
            AssetVersion.deleted_at.is_(None),
            AssetVersion.processing_status == ProcessingStatus.ready,
        )
        .order_by(AssetVersion.version_number.desc())
        .limit(1)
        .correlate(Asset)
        .scalar_subquery()
    )
    return (
        sqlalchemy.select(sa_func.coalesce(MediaFile.file_size_bytes, 0))
        .where(MediaFile.version_id == latest_ready)
        .order_by(MediaFile.id.asc())
        .limit(1)
        .correlate(Asset)
        .scalar_subquery()
    )


def _sum_asset_bytes(db: Session, asset_filter) -> int:
    """Total bytes across every asset matching `asset_filter`.

    Exists because the viewer's footer previously summed only the assets it
    had loaded, so a 2-page link under-reported its own size by whatever sat
    on page 2.
    """
    total = db.query(
        sa_func.coalesce(sa_func.sum(_latest_ready_size()), 0)
    ).select_from(Asset).filter(asset_filter).scalar()
    return int(total or 0)


#: Sort keys accepted by the folder-share listing. Deliberately the same three
#: values as `ShareLinkAppearance["sort_by"]` on the frontend — the viewer
#: passes its configured appearance straight through, so a fourth key here
#: that the appearance cannot express would be unreachable, and a missing one
#: would silently fall back to a different order than the UI promises.
SHARE_SORT_KEYS = ("name", "created_at", "file_size")


def _apply_share_sort(query, sort: str):
    """Order an `Asset` query by one of :data:`SHARE_SORT_KEYS`.

    `file_size` sorts on :func:`_latest_ready_size`, the same expression the
    byte total uses and the same value each row displays.

    Every branch ends with a tiebreak on `Asset.id`. Without it, two assets
    sharing a name (or a byte count, or a timestamp) can come back in a
    different relative order on page 2 than they did on page 1, which is the
    same "load-more reorders the list" symptom this sort exists to fix — just
    rarer and much harder to reproduce.
    """
    if sort == "name":
        return query.order_by(Asset.name.asc(), Asset.id.asc())
    if sort == "file_size":
        # Largest first, matching the frontend's own `file_size` comparator,
        # and reading the same size the row itself displays.
        return query.order_by(
            sa_func.coalesce(_latest_ready_size(), 0).desc(), Asset.id.asc()
        )
    return query.order_by(Asset.created_at.desc(), Asset.id.asc())


@router.get("/share/{token}/assets", response_model=FolderShareAssetsResponse)
def get_folder_share_assets(
    token: str,
    folder_id: Optional[uuid.UUID] = None,
    page: int = 1,
    per_page: int = 50,
    sort: str = Query(
        "created_at",
        description="Sort order for assets: name, created_at (default) or file_size.",
    ),
    share_session: Optional[str] = Query(None, alias="share_session"),
    db: Session = Depends(get_db),
    current_user: Optional[User] = Depends(get_optional_user),
):
    """Public endpoint — optional auth (required for a `secure` link). Returns assets and subfolders for a folder or project share link."""
    # `viewer=`, not `current_user=`: see validate_share_link_with_session.
    link = validate_share_link_with_session(
        db, token, share_session=share_session, viewer=current_user
    )

    # An unknown sort key falls back to the default rather than 400-ing: this
    # is a public viewer, and a link whose stored appearance predates a key
    # should still render, just in the default order.
    if sort not in SHARE_SORT_KEYS:
        sort = "created_at"

    is_project_share = link.project_id is not None
    if not link.folder_id and not is_project_share:
        raise HTTPException(status_code=400, detail="This share link is not a folder or project share")

    # Check if this is a multi-share (project_id set with items in share_link_items)
    multi_share_items = db.query(ShareLinkItem).filter(ShareLinkItem.share_link_id == link.id).all() if is_project_share else []
    is_multi_share = len(multi_share_items) > 0

    # For multi-share links at the root level, return only the selected items
    if is_multi_share and not folder_id:
        multi_asset_ids = [item.asset_id for item in multi_share_items if item.asset_id]
        multi_folder_ids = [item.folder_id for item in multi_share_items if item.folder_id]

        # Get shared folders
        subfolder_items = []
        if multi_folder_ids:
            shared_folders = db.query(Folder).filter(
                Folder.id.in_(multi_folder_ids),
                Folder.deleted_at.is_(None),
            ).order_by(Folder.name).all()
            for sf in shared_folders:
                asset_count = db.query(sa_func.count(Asset.id)).filter(
                    Asset.folder_id == sf.id, Asset.deleted_at.is_(None),
                    usable_asset_filter(),
                ).scalar() or 0
                child_folder_count = db.query(sa_func.count(Folder.id)).filter(
                    Folder.parent_id == sf.id, Folder.deleted_at.is_(None),
                ).scalar() or 0
                thumb_urls: list[str] = []
                preview_assets = db.query(Asset).filter(
                    Asset.folder_id == sf.id, Asset.deleted_at.is_(None),
                    usable_asset_filter(),
                ).order_by(Asset.created_at.desc()).limit(4).all()
                for pa in preview_assets:
                    mf = _get_latest_media_file(db, pa.id)
                    if mf and mf.s3_key_thumbnail:
                        thumb_urls.append(proxy_url_for(mf.s3_key_thumbnail))
                subfolder_items.append(FolderShareSubfolder(
                    id=sf.id, name=sf.name, item_count=asset_count + child_folder_count, thumbnail_urls=thumb_urls,
                ))

        # Get shared assets
        asset_items = []
        if multi_asset_ids:
            multi_filter = sqlalchemy.and_(
                Asset.id.in_(multi_asset_ids),
                Asset.deleted_at.is_(None),
                usable_asset_filter(),
            )
            # `total` was `len(multi_asset_ids)` — the number of rows SELECTED
            # into the link, not the number a viewer can see. A selection
            # containing a since-deleted or never-finished upload reported a
            # total the listing could never reach, so "load more" stayed
            # visible forever.
            total = db.query(sa_func.count(Asset.id)).filter(multi_filter).scalar() or 0
            total_size_bytes = _sum_asset_bytes(db, multi_filter)
            offset = (page - 1) * per_page
            shared_assets = _apply_share_sort(
                db.query(Asset).filter(multi_filter), sort
            ).offset(offset).limit(per_page).all()
            for a in shared_assets:
                mf = _get_latest_media_file(db, a.id)
                thumbnail_url = proxy_url_for(mf.s3_key_thumbnail) if mf and mf.s3_key_thumbnail else None
                comment_count = db.query(sa_func.count(Comment.id)).filter(
                    Comment.asset_id == a.id, Comment.deleted_at.is_(None),
                ).scalar() or 0
                asset_items.append(FolderShareAssetItem(
                    id=a.id, name=a.name, asset_type=a.asset_type.value if hasattr(a.asset_type, 'value') else str(a.asset_type),
                    thumbnail_url=thumbnail_url, created_at=a.created_at.isoformat() if a.created_at else "",
                    file_size_bytes=mf.file_size_bytes if mf else 0, comment_count=comment_count,
                    download_variants=_available_variants(link, a),
                ))
        else:
            total = 0
            total_size_bytes = 0

        return FolderShareAssetsResponse(
            subfolders=subfolder_items, assets=asset_items, total=total,
            total_size_bytes=total_size_bytes, page=page, per_page=per_page,
        )

    # Determine which folder to list contents from
    # For project shares, target_folder_id=None means project root
    target_folder_id = link.folder_id  # None for project root shares
    if folder_id:
        if is_project_share:
            # Project share: validate folder belongs to this project
            # A folder outside the link answers like an unknown token (404,
            # SHARE_NOT_FOUND) — see `_validate_asset_in_share`.
            f = db.query(Folder).filter(Folder.id == folder_id, Folder.deleted_at.is_(None)).first()
            if not f or f.project_id != link.project_id:
                raise HTTPException(status_code=404, detail=SHARE_NOT_FOUND)
            # §234 A — and, for a multi-share, that it is one of the SELECTED
            # folders or inside one. The project check alone let an items
            # link list any folder of the project by naming it: the root
            # branch above honours the selection, this branch did not.
            if is_multi_share:
                item_folder_ids = [i.folder_id for i in multi_share_items if i.folder_id]
                if not any(
                    folder_id == fid or is_descendant_of(db, folder_id, fid)
                    for fid in item_folder_ids
                ):
                    raise HTTPException(status_code=404, detail=SHARE_NOT_FOUND)
        elif folder_id != link.folder_id and not is_descendant_of(db, folder_id, link.folder_id):
            raise HTTPException(status_code=404, detail=SHARE_NOT_FOUND)
        target_folder_id = folder_id

    # Get subfolders
    if target_folder_id:
        subfolder_filter = Folder.parent_id == target_folder_id
    else:
        # Project root: folders with no parent in this project
        subfolder_filter = sqlalchemy.and_(
            Folder.parent_id.is_(None),
            Folder.project_id == link.project_id,
        )
    subfolders_query = db.query(Folder).filter(
        subfolder_filter,
        Folder.deleted_at.is_(None),
    ).order_by(Folder.name).all()

    subfolder_items = []
    for sf in subfolders_query:
        # Count assets + direct child folders in this subfolder
        asset_count = db.query(sa_func.count(Asset.id)).filter(
            Asset.folder_id == sf.id,
            Asset.deleted_at.is_(None),
            usable_asset_filter(),
        ).scalar() or 0
        child_folder_count = db.query(sa_func.count(Folder.id)).filter(
            Folder.parent_id == sf.id,
            Folder.deleted_at.is_(None),
        ).scalar() or 0

        # Fetch up to 4 thumbnail previews from assets inside this subfolder
        thumb_urls: list[str] = []
        preview_assets = db.query(Asset).filter(
            Asset.folder_id == sf.id,
            Asset.deleted_at.is_(None),
            usable_asset_filter(),
        ).order_by(Asset.created_at.desc()).limit(4).all()
        for pa in preview_assets:
            mf = _get_latest_media_file(db, pa.id)
            if mf and mf.s3_key_thumbnail:
                thumb_urls.append(proxy_url_for(mf.s3_key_thumbnail))
            if len(thumb_urls) >= 4:
                break

        subfolder_items.append(FolderShareSubfolder(
            id=sf.id,
            name=sf.name,
            item_count=asset_count + child_folder_count,
            thumbnail_urls=thumb_urls,
        ))

    # Get assets in this folder (or project root if target_folder_id is None)
    if target_folder_id:
        asset_filter = Asset.folder_id == target_folder_id
    else:
        # Project root: assets with no folder in this project
        asset_filter = sqlalchemy.and_(
            Asset.folder_id.is_(None),
            Asset.project_id == link.project_id,
        )
    # One filter object for the count, the byte total and the page, so the
    # three can never disagree about what the link contains.
    visible_filter = sqlalchemy.and_(
        asset_filter,
        Asset.deleted_at.is_(None),
        usable_asset_filter(),
    )
    total = db.query(sa_func.count(Asset.id)).filter(visible_filter).scalar() or 0
    total_size_bytes = _sum_asset_bytes(db, visible_filter)

    offset = (page - 1) * per_page
    assets = _apply_share_sort(
        db.query(Asset).filter(visible_filter), sort
    ).offset(offset).limit(per_page).all()

    asset_items = []
    for asset in assets:
        thumbnail_url = None
        file_size = None
        duration_seconds = None
        media_file = _get_latest_media_file(db, asset.id)
        if media_file:
            if media_file.s3_key_thumbnail:
                thumbnail_url = proxy_url_for(media_file.s3_key_thumbnail)
            file_size = media_file.file_size_bytes
            duration_seconds = media_file.duration_seconds

        # §234 F1/§234b — the count has to mean the same list the viewer can
        # actually open, which since §234b is the PUBLIC comments and only
        # those, on every link. It counted internal comments too, so a card
        # advertised a discussion the panel then refused to show, and the
        # number itself told a link holder that an internal thread exists.
        comment_count = db.query(sa_func.count(Comment.id)).filter(
            Comment.asset_id == asset.id,
            Comment.deleted_at.is_(None),
            Comment.visibility == "public",
        ).scalar() or 0

        # §234 F2 — the uploader, as a label only: initials, or a first name
        # on a password-protected link. `creator.name` itself stays here.
        creator = db.query(User).filter(User.id == asset.created_by).first() if asset.created_by else None
        uploader_label = label_for_name(
            creator.name if creator else None,
            password_protected=link_is_password_protected(link),
        ) if creator else None

        asset_items.append(FolderShareAssetItem(
            id=asset.id,
            name=asset.name,
            asset_type=asset.asset_type.value,
            thumbnail_url=thumbnail_url,
            file_size=file_size,
            duration_seconds=duration_seconds,
            comment_count=comment_count,
            uploader_label=uploader_label,
            created_at=asset.created_at,
            download_variants=_available_variants(link, asset),
        ))

    return FolderShareAssetsResponse(
        assets=asset_items,
        subfolders=subfolder_items,
        total=total,
        total_size_bytes=total_size_bytes,
        page=page,
        per_page=per_page,
    )


@router.get("/share/{token}/stream/{asset_id}")
def get_share_stream_url(
    token: str,
    asset_id: uuid.UUID,
    share_session: Optional[str] = Query(None, alias="share_session"),
    download: bool = Query(default=False),
    variant: DownloadVariant = Query(default=DownloadVariant.raw),
    version_id: Optional[uuid.UUID] = None,
    db: Session = Depends(get_db),
    current_user: Optional[User] = Depends(get_optional_user),
):
    """Public endpoint — optional auth. Returns presigned stream URL for an asset in a share link."""
    link = validate_share_link_with_session(db, token, share_session=share_session, current_user=current_user)

    # §30 — gate on the requested variant, not a single boolean. An empty
    # permission list means nothing is downloadable, exactly as the old
    # boolean's False did.
    if download:
        _require_download_variant(link, variant)
        if variant is not DownloadVariant.raw:
            # This endpoint hands back the stored object. Anything else is a
            # render that has to be produced first — see the export endpoint.
            # Serving the raw file here would silently deliver a file that is
            # not what its label says, which is the whole thing §30 exists to
            # stop.
            raise HTTPException(
                status_code=400,
                detail="This variant must be requested via the export endpoint",
            )

    asset = _get_asset(db, asset_id)

    # Validate asset belongs to this share
    _validate_asset_in_share(db, link, asset)

    media_file = _media_file_for(db, link, asset.id, version_id)
    if not media_file:
        raise HTTPException(status_code=404, detail="No ready media file found")

    alpha_url = None
    if asset.asset_type == AssetType.video and media_file.s3_key_processed:
        if download:
            s3_key = media_file.s3_key_raw or media_file.s3_key_processed
            filename = build_download_filename(asset.name, media_file.original_filename or s3_key)
            url = proxy_url_for(
                s3_key,
                # §217 — DOWNLOAD_LINK_HOURS (72), not proxy_url_for's
                # 24 h default. This is an ORIGINAL: at the owner's
                # sizes one is a multi-hour resumable transfer, and a
                # link that dies mid-download cannot be resumed at all.
                # Playback URLs below keep the 24 h default.
                expires_hours=settings.download_link_hours,
                download_filename=filename,
            )
        else:
            # Route through /stream/hls so S3 can stay private (#51)
            hls_token = create_hls_token(media_file.s3_key_processed)
            url = f"/stream/hls/master.m3u8?token={hls_token}"
            alpha_url = alpha_stream_url_for(media_file)
    else:
        if download:
            # §141 — a download hands back the ORIGINAL, exactly as the video
            # branch above already did. `s3_key_processed` for an image is the
            # WebP the viewer displays and for audio the transcoded mp3: both
            # are display derivatives, so serving them here silently handed
            # someone a different file than the one they uploaded, under a
            # filename claiming otherwise.
            s3_key = media_file.s3_key_raw or media_file.s3_key_processed
            filename = build_download_filename(asset.name, media_file.original_filename or s3_key)
            url = proxy_url_for(
                s3_key,
                # §217 — DOWNLOAD_LINK_HOURS (72), not proxy_url_for's
                # 24 h default. This is an ORIGINAL: at the owner's
                # sizes one is a multi-hour resumable transfer, and a
                # link that dies mid-download cannot be resumed at all.
                # Playback URLs below keep the 24 h default.
                expires_hours=settings.download_link_hours,
                download_filename=filename,
            )
        else:
            # Viewing still prefers the processed derivative — that is what it
            # exists for.
            s3_key = media_file.s3_key_processed or media_file.s3_key_raw
            url = proxy_url_for(s3_key)

    # Log activity
    activity_action = ShareActivityAction.downloaded if download else ShareActivityAction.viewed_asset
    _log_share_activity(
        db, link.id, activity_action,
        actor_email=current_user.email if current_user else "anonymous",
        actor_name=current_user.name if current_user else None,
        asset_id=asset.id,
        asset_name=asset.name,
    )

    # Get thumbnail URL
    thumb_url = None
    if media_file.s3_key_thumbnail:
        thumb_url = proxy_url_for(media_file.s3_key_thumbnail)

    return {
        "url": url,
        "alpha_url": alpha_url,
        "asset_type": asset.asset_type.value,
        "name": asset.name,
        "version_id": str(media_file.version_id) if media_file.version_id else None,
        "thumbnail_url": thumb_url,
        "duration_seconds": media_file.duration_seconds,
    }


@router.get("/share/{token}/versions/{asset_id}", response_model=list[ShareVersionResponse])
def list_share_versions(
    token: str,
    asset_id: uuid.UUID,
    share_session: Optional[str] = Query(None, alias="share_session"),
    db: Session = Depends(get_db),
    current_user: Optional[User] = Depends(get_optional_user),
):
    """The versions of one asset a viewer may switch between, newest first.

    Empty when the link has `show_versions` off or there is only one ready
    version: in both cases there is nothing to switch to.
    """
    link = validate_share_link_with_session(db, token, share_session=share_session, current_user=current_user)
    asset = _get_asset(db, asset_id)
    _validate_asset_in_share(db, link, asset)

    result = []
    for version in zx.selectable_versions(db, asset.id, allowed=bool(link.show_versions)):
        media_file = db.query(MediaFile).filter(MediaFile.version_id == version.id).first()
        result.append(ShareVersionResponse(
            id=version.id,
            version_number=version.version_number,
            created_at=version.created_at,
            fps=media_file.fps if media_file else None,
            duration_seconds=media_file.duration_seconds if media_file else None,
        ))
    return result


@router.get("/share/{token}/thumbnail/{asset_id}")
def get_share_thumbnail_url(
    token: str,
    asset_id: uuid.UUID,
    share_session: Optional[str] = Query(None, alias="share_session"),
    db: Session = Depends(get_db),
    current_user: Optional[User] = Depends(get_optional_user),
):
    """Public endpoint — optional auth (required for a `secure` link). Returns presigned thumbnail URL for an asset in a share link."""
    # `viewer=`, not `current_user=`: see validate_share_link_with_session.
    link = validate_share_link_with_session(
        db, token, share_session=share_session, viewer=current_user
    )

    asset = _get_asset(db, asset_id)

    # Validate asset belongs to this share
    _validate_asset_in_share(db, link, asset)

    media_file = _get_latest_media_file(db, asset.id)
    if not media_file or not media_file.s3_key_thumbnail:
        raise HTTPException(status_code=404, detail="Thumbnail not found")

    url = proxy_url_for(media_file.s3_key_thumbnail)
    return {"url": url}


# ── Variant exports for share links (§30) ────────────────────────────────────

@router.post(
    "/share/{token}/export/{asset_id}",
    dependencies=[Depends(share_work_rate_limit("export"))],
)
def request_share_export(
    token: str,
    asset_id: uuid.UUID,
    variant: DownloadVariant = Query(...),
    version_id: Optional[uuid.UUID] = None,
    share_session: Optional[str] = Query(None, alias="share_session"),
    db: Session = Depends(get_db),
    current_user: Optional[User] = Depends(get_optional_user),
):
    """Kick off a rendered download for a share-link viewer.

    Same one-off lifecycle as the authenticated graded export: the file
    lands under `lut-exports/` and is deleted an hour later. Only the
    original is ever kept.
    """
    link = validate_share_link_with_session(
        db, token, share_session=share_session, current_user=current_user
    )
    _require_download_variant(link, variant)

    if variant is DownloadVariant.raw:
        raise HTTPException(
            status_code=400,
            detail="The original is served directly, not exported",
        )

    asset = _get_asset(db, asset_id)
    _validate_asset_in_share(db, link, asset)

    # The link may permit a LUT variant in general while THIS asset has no
    # LUT — rendering it would produce a file identical to its plain
    # counterpart under a label promising otherwise.
    if variant.value not in _available_variants(link, asset):
        raise HTTPException(
            status_code=400,
            detail="This asset has no LUT applied",
        )

    if asset.asset_type != AssetType.video:
        raise HTTPException(
            status_code=400,
            detail="Rendered downloads are only available for video",
        )

    media_file = _media_file_for(db, link, asset.id, version_id)
    if not media_file or not media_file.s3_key_raw:
        raise HTTPException(status_code=404, detail="No source file found")

    export_id = uuid.uuid4()
    from ..tasks.lut_tasks import burn_lut_export

    send_task_safe(
        burn_lut_export,
        str(asset.id),
        str(media_file.version_id),
        str(asset.applied_lut_id) if asset.applied_lut_id else "",
        str(export_id),
        variant.value,
    )

    _log_share_activity(
        db, link.id, ShareActivityAction.downloaded,
        actor_email=current_user.email if current_user else "anonymous",
        actor_name=current_user.name if current_user else None,
        asset_id=asset.id,
        asset_name=asset.name,
    )

    return {
        "export_id": str(export_id),
        "version_id": str(media_file.version_id),
        "variant": variant.value,
    }


@router.get("/share/{token}/export/{asset_id}/{export_id}")
def get_share_export_status(
    token: str,
    asset_id: uuid.UUID,
    export_id: uuid.UUID,
    version_id: uuid.UUID = Query(...),
    variant: DownloadVariant = Query(...),
    share_session: Optional[str] = Query(None, alias="share_session"),
    db: Session = Depends(get_db),
    current_user: Optional[User] = Depends(get_optional_user),
):
    """Poll for a finished export.

    A share viewer is unauthenticated, so it cannot subscribe to the
    project SSE channel the in-app export flow uses — polling is the honest
    mechanism here rather than a second event system.

    Re-checks the permission on every poll: a link whose downloads were
    turned off mid-render must not still hand back the finished file.
    """
    link = validate_share_link_with_session(
        db, token, share_session=share_session, current_user=current_user
    )
    _require_download_variant(link, variant)

    asset = _get_asset(db, asset_id)
    _validate_asset_in_share(db, link, asset)

    # §239 — same check as the signed-in twin (routers/luts.py): the
    # `version_id` in this URL names the version whose footage was graded,
    # and the rendered object outlives a soft delete. Without this, a
    # visitor holding a poll URL from before the delete keeps getting the
    # finished export of a version that is no longer in the link.
    if not live_version(db, asset_id, version_id):
        raise HTTPException(status_code=404, detail="Not found")
    if not link.show_versions:
        _viewable_version(db, link, asset_id, version_id)

    export_key = f"lut-exports/{asset.project_id}/{asset_id}/{version_id}/{export_id}.mp4"
    try:
        s3_service.get_s3_client().head_object(
            Bucket=settings.s3_bucket, Key=export_key
        )
    except Exception:
        # Still rendering, or it failed. The client keeps polling until its
        # own timeout — the object appearing is the only success signal
        # available without the SSE channel.
        return {"ready": False}

    filename = build_download_filename(asset.name, export_key)
    return {
        "ready": True,
        "url": proxy_url_for(export_key, expires_hours=1, download_filename=filename),
    }


# ── Batch (zip) downloads for share links (§143) ─────────────────────────────

def _resolve_zip_selection(db, *, items, variant, link, root_folder_id, allowed_variants):
    """Turn a requested selection into a build plan.

    Shared by the share route and the authenticated one; the only thing
    that differs between them is `allowed_variants` (a link's permission
    set, or every variant for a signed-in member) and the asset-access
    check the caller has already done.

    Every permission decision is made HERE and written into the manifest,
    so the worker never re-derives one.
    """
    resolved = zx.ResolvedSelection()
    taken: set[str] = set()
    plan: list[dict] = []

    for item in items:
        asset = _get_asset(db, item.asset_id)
        if link is not None:
            _validate_asset_in_share(db, link, asset)

        version = None
        if item.version_id:
            version = (
                db.query(AssetVersion)
                .filter(
                    AssetVersion.id == item.version_id,
                    AssetVersion.asset_id == asset.id,
                    AssetVersion.deleted_at.is_(None),
                )
                .first()
            )
            # A link with versions off packs the latest version only; an older
            # id is answered like any other the viewer may not have.
            if version is not None and link is not None and not link.show_versions:
                latest = zx.latest_ready_version(db, asset.id)
                if latest is None or latest.id != version.id:
                    version = None
            if version is None:
                # A version that does not belong to this asset is a
                # mismatched request, not a reason to silently serve a
                # different file.
                raise HTTPException(
                    status_code=400,
                    detail=f"Unknown version for asset {asset.id}",
                )
        if version is None:
            version = zx.latest_ready_version(db, asset.id)
        if version is None:
            continue  # nothing downloadable for this asset yet

        media_file = db.query(MediaFile).filter(MediaFile.version_id == version.id).first()
        if not media_file:
            continue

        stored = zx.stored_variants_for(allowed_variants, asset, media_file)
        chosen, reason = zx.resolve_variant(
            variant.value, stored, is_video=asset.asset_type == AssetType.video
        )
        if not chosen:
            continue  # nothing this viewer may download for this file

        chain = zx.folder_chain(db, asset.folder_id, root_folder_id)
        filename = build_download_filename(asset.name, media_file.original_filename or "")
        path = zx.zip_entry_path(chain, filename, taken)

        rf = zx.ResolvedFile(
            asset_id=str(asset.id),
            version_id=str(version.id),
            path=path,
            variant=chosen,
            fallback_reason=reason,
            applied_lut_id=str(asset.applied_lut_id) if asset.applied_lut_id else None,
        )
        resolved.files.append(rf)
        # §217 — the ASSET's created_at, so the DOS timestamp frozen into
        # every header is the same on every request and every resume. "Now"
        # is the one input guaranteed to differ between them, and two bytes
        # of difference inside a header is enough to make a spliced
        # download extract to garbage.
        plan.append(
            zx.build_manifest_entry(rf, media_file, asset.name, asset.created_at)
        )

    return resolved, plan


def _normalise_zip_scope(scope) -> str:
    """One spelling reaches the database.

    §175 called a subset "selection"; §177 calls it "selected" and adds the
    folder shapes. The old spelling is still ACCEPTED — a browser tab open
    across the deploy is still sending it — but it is folded here so the
    column, the tests and the filename logic only ever deal with one name
    for one thing.
    """
    if scope == "selection":
        return "selected"
    return scope or DEFAULT_ZIP_SCOPE


def _resolve_if_stale(db: Session, export: ZipExport) -> None:
    """Turn a wedged build into a real failure, in the DATABASE (§146).

    Before this, the status route echoed `ZipExport.status` verbatim, so a
    row stuck at `building` answered 200 {"status":"building"} on every poll
    forever — the client's own 30-minute deadline was the only ceiling, and
    it reported "taking longer than expected" rather than an error.

    Done on read as well as in the sweep because the poller is the one who
    needs the answer NOW; the sweep exists for rows nobody is watching. The
    write is what matters: this resolves the row rather than changing what a
    single request happens to say.
    """
    if not zx.is_stale(export):
        return
    export.status = ZipExportStatus.failed
    export.error = (
        "Preparing this download stopped unexpectedly. Try again, or select fewer files."
    )
    try:
        db.commit()
    except Exception:
        db.rollback()
        logger.exception("could not mark stale zip export %s failed", export.id)


def _zip_download_name(db, export: ZipExport) -> str:
    """The filename for one archive, resolved at SERVE time (§175).

    Read live rather than stored, so re-titling a share link renames its
    download immediately — `cache_key` deliberately ignores the title, so a
    re-title reuses the build, and a name baked in at build time would stay
    stale until the contents happened to change.

    Falls back through link title -> project name -> "share". The in-app
    batch download has no share link at all (`share_link_id` is None), and
    its project's name is the closest thing to what the user asked for.
    """
    name = None
    if export.share_link_id:
        link = (
            db.query(ShareLink)
            .filter(ShareLink.id == export.share_link_id)
            .first()
        )
        name = link.title if link else None
    if not (name or "").strip():
        project = (
            db.query(Project).filter(Project.id == export.project_id).first()
        )
        name = project.name if project else None
    return zx.zip_download_filename(
        name, export.scope, export.s3_key, getattr(export, "folder_name", None)
    )


def _advance_preparation(db: Session, export: ZipExport) -> None:
    """Move a streamed export's freeze forward, in the DATABASE (§217).

    Called on creation and again on every status poll, which is the same
    instinct as `_resolve_if_stale`: the poller is the one who needs the
    answer NOW, and the write is what matters — this RESOLVES the row
    rather than changing what one request happens to say.

    Three things happen here, in order:

      1. CRCs and verified sizes that have arrived since the last look are
         copied out of `object_checksums` into the manifest, and an entry
         whose object has given up being readable is marked `skipped` with
         the store's reason — so one missing file cannot hold the other
         ninety-nine at `preparing` forever.
      2. Anything still missing is RE-DISPATCHED. Deliberate, not
         belt-and-braces: a CRC task lost to the worker restart that every
         deploy performs would otherwise leave the export at `preparing`
         with nothing running and no way to notice. `compute_object_crc32`
         is idempotent and lease-capped, so asking again is cheap.
      3. Once every entry is settled, the layout is computed and the row
         becomes `ready` with its `archive_size` and `etag`. `ready` here
         means "the archive's bytes are determinable", NOT that a file was
         written anywhere.
    """
    if not export.is_streamed or export.status not in (
        ZipExportStatus.preparing,
        ZipExportStatus.pending,
    ):
        return

    from ..services import checksum_service
    from ..tasks.crc_tasks import compute_object_crc32

    keys = [
        e["s3_key"]
        for e in (export.manifest or [])
        if e.get("s3_key") and e.get("path") and not e.get("needs_render")
    ]
    checksums = checksum_service.get_checksums(db, keys)
    manifest, changed = zx.apply_checksums(
        export.manifest, checksums, given_up=checksum_service.has_given_up
    )
    if changed:
        export.manifest = manifest
        export.progress_at = datetime.now(timezone.utc)

    if zx.manifest_is_complete(manifest):
        entries = zx.streamable_entries(manifest)
        if not entries:
            export.status = ZipExportStatus.failed
            export.error = "None of these files could be read."
        else:
            layout = zip_stream.layout(entries)
            export.archive_size = layout.total_size
            export.etag = zip_stream.archive_etag(entries)
            export.total_bytes = layout.total_size
            export.files_done = len(entries)
            export.status = ZipExportStatus.ready
            export.phase = None
            export.expires_at = datetime.now(timezone.utc) + timedelta(
                seconds=zx.STREAMED_ZIP_TTL_SECONDS
            )
        try:
            db.commit()
        except Exception:
            db.rollback()
            logger.exception("could not finalise zip export %s", export.id)
        return

    export.status = ZipExportStatus.preparing
    try:
        db.commit()
    except Exception:
        db.rollback()
        logger.exception("could not record preparation progress for %s", export.id)

    sizes = {
        e["s3_key"]: e.get("declared_size")
        for e in (manifest or [])
        if e.get("s3_key")
    }
    try:
        for key in checksum_service.needs_checksum(db, keys):
            send_task_safe(compute_object_crc32, key, int(sizes.get(key) or 0))
    except Exception:
        # A dispatch failure must never fail the poll that is only
        # reporting progress; the next poll asks again.
        logger.warning("could not dispatch CRC work for %s", export.id, exc_info=True)


def _zip_status_payload(
    db, export: ZipExport, *, reused: bool = False, share_session: Optional[str] = None
) -> ZipExportStatusResponse:
    files = [
        ZipExportFile(
            asset_id=e["asset_id"],
            asset_name=e.get("asset_name") or "",
            path=e["path"],
            version_id=e["version_id"],
            variant=e["variant"],
            fallback_reason=e.get("fallback_reason"),
            skipped=e.get("skipped"),
        )
        for e in (export.manifest or [])
    ]
    ready = export.status == ZipExportStatus.ready
    url = None
    if ready:
        if getattr(export, "is_streamed", False):
            # §217 — the streamed route. One export id, re-authorised on
            # every request, valid for DOWNLOAD_LINK_HOURS rather than the
            # hour the built archive's link used to get: the thing it now
            # has to outlive is a resumable multi-hour transfer, not a
            # click.
            url = zip_download.download_url_for(
                export,
                filename=_zip_download_name(db, export),
                share_session=share_session,
            )
        else:
            # A pre-§217 row, whose real archive in `zip-exports/` keeps
            # downloading until its own 3-day TTL. Still an hour, because
            # that is what this object's link has always been and nothing
            # about an already-built archive changed.
            url = proxy_url_for(
                export.s3_key,
                expires_hours=1,
                download_filename=_zip_download_name(db, export),
            )
    progress = zx.freeze_progress(export.manifest)
    return ZipExportStatusResponse(
        export_id=export.id,
        status=export.status.value if hasattr(export.status, "value") else str(export.status),
        reused=reused,
        ready=ready,
        url=url,
        file_count=export.file_count,
        files_done=export.files_done,
        total_bytes=export.total_bytes,
        phase=export.phase,
        bytes_done=export.bytes_done,
        error=export.error,
        files=files,
        # §217 — so a `preparing` export can say "preparing, 3 of 9 files"
        # with a byte-based estimate beside it, instead of looking hung
        # while a 105 GB original is read through zlib.crc32.
        streamed=bool(getattr(export, "is_streamed", False)),
        archive_size=export.archive_size,
        etag=export.etag,
        files_prepared=progress["files_prepared"],
        files_total=progress["files_total"],
        bytes_prepared=progress["bytes_prepared"],
        bytes_total=progress["bytes_total"],
    )


def _start_or_reuse_zip(
    db, *, plan, resolved, scope_kind, scope_id, project_id, share_link_id,
    created_by, scope=DEFAULT_ZIP_SCOPE, folder_name=None,
):
    """Reuse an identical archive if one is still alive, else start a build.

    "Identical" is `compute_cache_key`'s definition, documented on the
    model. A `failed` row is deliberately NOT reused — retrying should
    retry.
    """
    scope = _normalise_zip_scope(scope)
    cache_key = zx.compute_cache_key(scope_id, resolved)
    existing = (
        db.query(ZipExport)
        .filter(
            ZipExport.cache_key == cache_key,
            ZipExport.status.in_([
                ZipExportStatus.pending,
                ZipExportStatus.building,
                # §217 — `preparing` is reusable, and this is the state most
                # second requests now land on. Two viewers asking for the
                # same selection must share one frozen manifest and one set
                # of CRC reads; leaving it out would freeze a second
                # identical manifest and queue the same 105 GB read again.
                ZipExportStatus.preparing,
                ZipExportStatus.ready,
            ]),
        )
        .order_by(ZipExport.created_at.desc())
        .first()
    )
    if existing:
        logger.info("zip export cache HIT for %s (export %s)", cache_key[:12], existing.id)
        # §177 — the reused row takes THIS request's shape, not the shape of
        # whichever request happened to build it. `scope` is deliberately not
        # in `cache_key` (an "all" and a "selected" request over the same
        # files are byte-identical and should share one object), which used
        # to mean the first request's label stuck forever: a genuine
        # "Download All" over an already-built selection came back named
        # `{link}_selection.zip`. The filename resolves at serve time, so the
        # row has to carry what the caller asked for now.
        if existing.scope != scope or (existing.folder_name or None) != (folder_name or None):
            existing.scope = scope
            existing.folder_name = folder_name
            try:
                db.commit()
            except Exception:
                # A rename is not worth failing the download over — the
                # archive itself is ready and correct either way.
                db.rollback()
                logger.exception("could not update scope on reused zip export %s", existing.id)
        return existing, True

    export_id = uuid.uuid4()
    export = ZipExport(
        id=export_id,
        cache_key=cache_key,
        share_link_id=share_link_id,
        project_id=project_id,
        created_by=created_by,
        # §217 — still written, and now purely a NAME. No object is ever
        # put at this key for a streamed export; `_zip_download_name` reads
        # it through `build_download_filename` to settle the extension, and
        # keeping it means the sweep, the purge and their prefix guards all
        # keep working unchanged for the rows that do have an archive.
        s3_key=zx.zip_object_key(str(project_id), scope_kind, str(scope_id), str(export_id)),
        # `preparing`, not `pending`: nothing is queued to BUILD this.
        # What it is waiting for is the CRC of each entry, which is what
        # makes the archive's byte layout computable at all.
        status=ZipExportStatus.preparing,
        is_streamed=True,
        file_count=len(plan),
        files_done=0,
        manifest=plan,
        # §175/§177 — affects only the served filename, which is why it is
        # NOT in `cache_key`: an "all" and a "selected" request over the same
        # files produce the same bytes and should share one object. A reused
        # row is re-labelled above rather than rebuilt.
        scope=scope,
        folder_name=folder_name,
    )
    db.add(export)
    db.commit()
    db.refresh(export)
    logger.info("zip export cache MISS for %s — freezing %s", cache_key[:12], export.id)

    # §217 — NO BUILD IS DISPATCHED. `build_zip_export` copied every
    # selected object to the worker's temp disk, wrote the archive there and
    # uploaded it back; at the owner's sizes that could not finish (21-minute
    # ceiling, 641 GiB selections) and it needed the archive's own size in
    # free temp disk plus a second copy in the bucket for three days. The
    # task is kept — rows created before this still have archives that must
    # keep downloading and being swept — but nothing reaches it any more.
    #
    # Instead the freeze is advanced immediately: anything whose CRC is
    # already known is filled in on the spot, so a selection of
    # already-checksummed files goes straight to `ready` inside this
    # request, and the rest asks for the reads it needs.
    _advance_preparation(db, export)
    return export, False


@router.post(
    "/share/{token}/zip/options",
    response_model=ZipExportOptionsResponse,
    dependencies=[Depends(share_work_rate_limit("zip_options"))],
)
def get_share_zip_options(
    token: str,
    body: ZipExportRequest,
    share_session: Optional[str] = Query(None, alias="share_session"),
    db: Session = Depends(get_db),
    current_user: Optional[User] = Depends(get_optional_user),
):
    """Which variants the batch picker may offer for this selection.

    Computed server-side for the same reason `_available_variants` is: the
    browser would have to re-derive both a permission rule and a
    what-is-stored rule to work it out.
    """
    link = validate_share_link_with_session(
        db, token, share_session=share_session, current_user=current_user
    )
    pairs = []
    for item in body.items:
        asset = _get_asset(db, item.asset_id)
        _validate_asset_in_share(db, link, asset)
        # §239 — `live_version`, the same fix as the signed-in twin of this
        # route in routers/assets.py. A share visitor's selection is
        # client input: an unqualified lookup by id resolved a DELETED
        # version, and a version of an asset outside this link entirely,
        # and then reported ITS downloadable variants.
        version = (
            zx.latest_ready_version(db, asset.id)
            if not item.version_id
            else live_version(db, asset.id, item.version_id)
        )
        if version and item.version_id and not link.show_versions:
            latest = zx.latest_ready_version(db, asset.id)
            if not latest or latest.id != version.id:
                version = None
        if not version:
            continue
        mf = db.query(MediaFile).filter(MediaFile.version_id == version.id).first()
        if mf:
            pairs.append((asset, mf))
    from ..schemas.share import ZipExportAssetOptions, ZipExportVersionOption

    assets_out = []
    for asset, _mf in pairs:
        versions = zx.selectable_versions(db, asset.id, allowed=bool(link.show_versions))
        assets_out.append(ZipExportAssetOptions(
            asset_id=asset.id,
            asset_name=asset.name,
            versions=[
                ZipExportVersionOption(
                    version_id=v.id, version_number=v.version_number,
                    created_at=v.created_at, is_latest=(i == 0),
                )
                for i, v in enumerate(versions)
            ],
        ))
    return ZipExportOptionsResponse(
        variants=zx.batch_variant_options(link.allowed_download_variants or [], pairs),
        assets=assets_out,
    )


@router.post(
    "/share/{token}/zip",
    response_model=ZipExportStatusResponse,
    dependencies=[Depends(share_work_rate_limit("zip_start"))],
)
def request_share_zip(
    token: str,
    body: ZipExportRequest,
    share_session: Optional[str] = Query(None, alias="share_session"),
    db: Session = Depends(get_db),
    current_user: Optional[User] = Depends(get_optional_user),
):
    """Start (or reuse) a zip of several files from this link."""
    link = validate_share_link_with_session(
        db, token, share_session=share_session, current_user=current_user
    )
    _require_download_variant(link, body.variant)
    if not body.items:
        raise HTTPException(status_code=400, detail="Nothing selected")

    resolved, plan = _resolve_zip_selection(
        db,
        items=body.items,
        variant=body.variant,
        link=link,
        root_folder_id=link.folder_id,
        allowed_variants=link.allowed_download_variants or [],
    )
    if not plan:
        raise HTTPException(
            status_code=400, detail="None of these files are available to download"
        )

    export, reused = _start_or_reuse_zip(
        db,
        plan=plan,
        resolved=resolved,
        scope_kind="link",
        scope_id=link.id,
        project_id=_get_project_id_from_link(db, link),
        share_link_id=link.id,
        created_by=current_user.id if current_user else None,
        scope=body.scope,
        folder_name=body.folder_name,
    )
    _log_share_activity(
        db, link.id, ShareActivityAction.downloaded,
        actor_email=current_user.email if current_user else "anonymous",
        actor_name=current_user.name if current_user else None,
    )
    return _zip_status_payload(db, export, reused=reused, share_session=share_session)


@router.get("/share/{token}/zip/{export_id}", response_model=ZipExportStatusResponse)
def get_share_zip_status(
    token: str,
    export_id: uuid.UUID,
    share_session: Optional[str] = Query(None, alias="share_session"),
    db: Session = Depends(get_db),
    current_user: Optional[User] = Depends(get_optional_user),
):
    """Poll a build.

    Re-validates the link on every poll, like get_share_export_status: a
    link whose downloads were switched off mid-build must not still hand
    back the finished archive.
    """
    link = validate_share_link_with_session(
        db, token, share_session=share_session, current_user=current_user
    )
    if not (link.allowed_download_variants or []):
        raise HTTPException(status_code=403, detail="Downloads are not allowed for this share link")

    export = db.query(ZipExport).filter(ZipExport.id == export_id).first()
    if not export or export.share_link_id != link.id:
        raise HTTPException(status_code=404, detail="Export not found")
    _resolve_if_stale(db, export)
    # §217 — the poll is where a streamed export's freeze moves forward:
    # CRCs that have arrived are folded in, missing ones are re-asked for,
    # and the row becomes `ready` the moment the layout is computable.
    _advance_preparation(db, export)
    return _zip_status_payload(db, export, share_session=share_session)


@router.get("/share/{token}/fields/{asset_id}", response_model=ShareFieldsResponse)
def get_share_asset_fields(
    token: str,
    asset_id: uuid.UUID,
    share_session: Optional[str] = Query(None, alias="share_session"),
    db: Session = Depends(get_db),
    current_user: Optional[User] = Depends(get_optional_user),
):
    """Asset metadata for a share-link viewer, at the level the link permits.

    The logged-in app reads this from `/assets/{id}` and
    `/assets/{id}/sidecars`, both of which require auth. A share viewer is
    anonymous, so it needs its own route — which is the right place for the
    gate anyway.

    Deliberately absent at every level: the project's custom metadata field
    values, and the rating voter breakdown. Both describe the team rather
    than the asset (§33), and "full technical detail" is not consent to
    publish who rated what to whoever holds the link.
    """
    link = validate_share_link_with_session(
        db, token, share_session=share_session, current_user=current_user
    )
    _require_fields_visibility(link, FieldsVisibility.basic)

    asset = _get_asset(db, asset_id)
    _validate_asset_in_share(db, link, asset)

    level = link.fields_visibility
    if isinstance(level, str):
        level = FieldsVisibility(level)

    technical_metadata = None
    sidecars = None
    if level is FieldsVisibility.full:
        media_file = _get_latest_media_file(db, asset.id)
        technical_metadata = (media_file.technical_metadata if media_file else None) or {}
        rows = db.query(SidecarFile).filter(
            SidecarFile.asset_id == asset.id,
            SidecarFile.deleted_at.is_(None),
        ).order_by(SidecarFile.created_at.desc()).all()
        sidecars = [
            {
                "id": str(r.id),
                "asset_id": str(r.asset_id),
                "sidecar_type": r.sidecar_type.value if hasattr(r.sidecar_type, "value") else str(r.sidecar_type),
                "original_filename": r.original_filename,
                "parsed_metadata": r.parsed_metadata or {},
                "created_at": r.created_at.isoformat() if r.created_at else "",
            }
            for r in rows
        ]

    return ShareFieldsResponse(
        level=level,
        name=asset.name,
        asset_type=asset.asset_type.value if hasattr(asset.asset_type, "value") else str(asset.asset_type),
        description=asset.description,
        rating=asset.rating,
        due_date=asset.due_date,
        keywords=asset.keywords or [],
        technical_metadata=technical_metadata,
        sidecars=sidecars,
    )
