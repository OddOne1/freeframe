from fastapi import HTTPException, status
from sqlalchemy.orm import Session
import uuid
from ..models.user import User, UserGlobalRole, UserStatus
from ..models.project import Project, ProjectMember, ProjectRole
from ..models.asset import Asset
from ..models.folder import Folder
from ..models.share import AssetShare, ShareLink, ShareLinkItem, SharePermission, ShareVisibility
from ..services.redis_service import verify_share_session


# ── Project-level ──────────────────────────────────────────────────────────────

def get_project_member(db: Session, project_id: uuid.UUID, user_id: uuid.UUID) -> ProjectMember | None:
    return db.query(ProjectMember).filter(
        ProjectMember.project_id == project_id,
        ProjectMember.user_id == user_id,
        ProjectMember.deleted_at.is_(None),
    ).first()


def require_project_role(
    db: Session,
    project_id: uuid.UUID,
    user: User,
    minimum_role: ProjectRole,
) -> ProjectMember:
    """Require the user to have at least `minimum_role` on the project.

    Role hierarchy (descending): owner == admin > editor > reviewer > viewer.
    admin ("Manager") ranks equal to owner here -- no caller of this helper
    ever requires ProjectRole.owner specifically (verified across
    approvals.py, branding.py, folders.py, assets.py, upload.py,
    metadata.py, share.py: every call site requires editor/reviewer/viewer
    only), so this can't leak an owner-exclusive capability. Delete/transfer
    stay owner-only via the separate _require_true_owner_or_superadmin
    check in routers/projects.py, untouched by this.
    """
    ROLE_RANK = {
        ProjectRole.owner: 4,
        ProjectRole.admin: 4,
        ProjectRole.editor: 3,
        ProjectRole.reviewer: 2,
        ProjectRole.viewer: 1,
    }
    member = get_project_member(db, project_id, user.id)
    if not member:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Not a project member")
    if ROLE_RANK[member.role] < ROLE_RANK[minimum_role]:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"Requires {minimum_role.value} role or higher",
        )
    return member


def can_see_rating_aggregate(db: Session, project_id: uuid.UUID, user: User) -> bool:
    """Whether `user` can see the aggregate rating (average, vote count, and the
    per-voter breakdown) for assets in this project, as opposed to only their
    own vote.

    - Global superadmins: always.
    - Project owner ("Full Access"): always.
    - Editor ("Edit & Share"): only once the owner opts in via
      `Project.ratings_visible_to_all`.
    - Reviewer ("Comment Only") / viewer ("View Only") / non-members: never —
      they only ever see their own vote, regardless of the toggle.
    """
    if user.role == UserGlobalRole.superadmin:
        return True
    member = get_project_member(db, project_id, user.id)
    if member is None:
        return False
    if member.role == ProjectRole.owner:
        return True
    if member.role == ProjectRole.editor:
        project = db.query(Project).filter(Project.id == project_id).first()
        return project is not None and project.ratings_visible_to_all
    return False


# ── Asset-level ────────────────────────────────────────────────────────────────

def is_public_project(db: Session, project_id: uuid.UUID) -> bool:
    """Check if a project is public."""
    project = db.query(Project).filter(
        Project.id == project_id,
        Project.deleted_at.is_(None),
    ).first()
    return project is not None and project.is_public


def can_access_asset(db: Session, asset: Asset, user: User) -> bool:
    """Check if user can access the asset via any path."""
    # 1. Asset creator
    if asset.created_by == user.id:
        return True

    # 2. Project member
    if get_project_member(db, asset.project_id, user.id):
        return True

    # 3. Direct AssetShare with user
    direct = db.query(AssetShare).filter(
        AssetShare.asset_id == asset.id,
        AssetShare.shared_with_user_id == user.id,
        AssetShare.deleted_at.is_(None),
    ).first()
    if direct:
        return True

    # 4. Public project — any authenticated user can view
    if is_public_project(db, asset.project_id):
        return True

    return False


def require_asset_access(db: Session, asset: Asset, user: User) -> None:
    if not can_access_asset(db, asset, user):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Access denied")


def can_manage_version(db: Session, asset: Asset, version, user: User) -> bool:
    """May this user act on ONE version of `asset` rather than on the asset?

    The uploader of that version, the project owner, or a superadmin —
    deliberately NOT editors in general. An editor can upload a new version
    and can delete the whole asset, but reaching into a colleague's version
    is a different act: it destroys the review history attached to that
    upload while leaving the file in place.

    Extracted in §239 rather than copied. `retry-processing` had this rule
    inline (routers/assets.py), §239's delete-version route needs exactly
    the same one, and the web computes it a third time for the menu — three
    copies of a four-way condition is how two of them end up disagreeing
    about whether "admin" means the project role or the global one. It is
    the GLOBAL superadmin and the PROJECT owner: a project admin is not
    included, which is the part a re-derivation gets wrong.

    Ordered so the membership query is skipped for the two cases that need
    no lookup, as the original did.
    """
    if version.created_by == user.id:
        return True
    # §240 — the owner/superadmin half is now `is_project_owner_or_superadmin`
    # below, shared with §240's delete and restore rules. Same two roles,
    # same order (no membership query for a superadmin), no behaviour change.
    return is_project_owner_or_superadmin(db, asset.project_id, user)


def get_asset_share_permission(db: Session, asset: Asset, user: User) -> SharePermission:
    """Get the effective share permission for a user on an asset (highest wins)."""
    PERM_RANK = {
        SharePermission.approve: 3,
        SharePermission.comment: 2,
        SharePermission.view: 1,
    }

    best = SharePermission.view

    # Direct share
    direct = db.query(AssetShare).filter(
        AssetShare.asset_id == asset.id,
        AssetShare.shared_with_user_id == user.id,
        AssetShare.deleted_at.is_(None),
    ).first()
    if direct and PERM_RANK[direct.permission] > PERM_RANK[best]:
        best = direct.permission

    return best


# ── Share link validation ──────────────────────────────────────────────────────

#: The one answer every scope failure gets: the same 404 an unknown token
#: gets. §234 — a share endpoint that distinguished "no such asset" from
#: "that asset is not in this link" from "that asset is in the trash" would
#: answer, for any uuid a stranger cares to try, which of the three it is.
#: One shape for all of them, so the only thing a caller learns is that this
#: token does not reach that asset.
SHARE_NOT_FOUND = "Share link not found"


def _share_404() -> HTTPException:
    return HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=SHARE_NOT_FOUND)


def is_descendant_of(db: Session, folder_id: uuid.UUID, ancestor_id: uuid.UUID) -> bool:
    """Check if folder_id is a descendant of ancestor_id via parent chain traversal.

    §234 — moved here from routers/share.py (where it was `_is_descendant_of`)
    so the share routes and the share-comment routes decide "is this asset
    inside the shared folder" with ONE function rather than two that drift.
    Behaviour is unchanged: pure ancestry, trash not considered. Liveness is
    `folder_chain_is_live` below, deliberately separate — the download and
    listing paths ask only the ancestry question (§30/§217) and are not
    changed by §234.
    """
    current_id = folder_id
    visited = set()
    while current_id and current_id not in visited:
        if current_id == ancestor_id:
            return True
        visited.add(current_id)
        folder = db.query(Folder.parent_id).filter(Folder.id == current_id).first()
        current_id = folder.parent_id if folder else None
    return False


def folder_chain_is_live(db: Session, folder_id: uuid.UUID) -> bool:
    """True when the folder exists and neither it nor any folder above it is trashed.

    §234, ported from upstream v1.21.0's helper of the same name (which does
    it as one recursive CTE; this walks `parent_id` in Python like
    `is_descendant_of` above, because that is the shape this file already
    uses and the depth is small). A folder's own `deleted_at` is NULL when an
    ancestor was trashed instead — trashing a folder does not stamp its
    subtree — so "is this content live" cannot be answered by looking at one
    row.

    The `visited` set makes a corrupt parent cycle end the walk rather than
    spin.
    """
    current_id = folder_id
    visited = set()
    while current_id and current_id not in visited:
        visited.add(current_id)
        row = db.query(Folder.parent_id, Folder.deleted_at).filter(
            Folder.id == current_id
        ).first()
        if row is None or row.deleted_at is not None:
            return False
        current_id = row.parent_id
    return True


def _project_is_live(db: Session, project_id: uuid.UUID | None) -> bool:
    if project_id is None:
        return False
    return db.query(Project.id).filter(
        Project.id == project_id,
        Project.deleted_at.is_(None),
    ).first() is not None


def share_link_content_is_live(db: Session, link: ShareLink) -> bool:
    """Whether what this link points INTO still exists.

    §234 — `validate_share_link` used to check the link row alone: enabled,
    unexpired, not revoked. A link to an asset that was since trashed, or to
    a folder inside a trashed folder, or into a deleted project, kept
    resolving and kept serving. The link row is not touched here, so
    restoring the content brings the link back by itself.
    """
    if link.asset_id:
        asset = db.query(Asset).filter(
            Asset.id == link.asset_id,
            Asset.deleted_at.is_(None),
        ).first()
        if asset is None or not _project_is_live(db, asset.project_id):
            return False
        # An asset under a trashed folder is trashed with it.
        return asset.folder_id is None or folder_chain_is_live(db, asset.folder_id)
    if link.folder_id:
        folder = db.query(Folder).filter(
            Folder.id == link.folder_id,
            Folder.deleted_at.is_(None),
        ).first()
        if folder is None or not _project_is_live(db, folder.project_id):
            return False
        return folder_chain_is_live(db, folder.id)
    return _project_is_live(db, link.project_id)


def asset_is_in_share_scope(db: Session, link: ShareLink, asset: Asset) -> bool:
    """Whether `asset` is inside what `link` shares. Scope only — the caller
    decides what a `False` answers with.

    §234 — THE one implementation of the question. Both the share routes
    (routers/share.py::_validate_asset_in_share, which keeps its own 403
    wording) and `validate_asset_in_share` below read it, so a folder share's
    subtree rule, a single-asset link's identity rule and a multi-share's
    item list cannot come to mean two different things on two routes.
    """
    if link.folder_id:
        if asset.folder_id == link.folder_id:
            return True
        return bool(asset.folder_id) and is_descendant_of(db, asset.folder_id, link.folder_id)
    if link.asset_id:
        return asset.id == link.asset_id
    if link.project_id:
        if asset.project_id != link.project_id:
            return False
        # A multi-share link (ShareLinkItem rows) shares a SELECTION out of
        # the project, not the project. With no rows it is a project share.
        items = db.query(ShareLinkItem).filter(
            ShareLinkItem.share_link_id == link.id
        ).all()
        if not items:
            return True
        if asset.id in {i.asset_id for i in items if i.asset_id}:
            return True
        folder_ids = [i.folder_id for i in items if i.folder_id]
        return any(
            asset.folder_id == fid
            or (asset.folder_id and is_descendant_of(db, asset.folder_id, fid))
            for fid in folder_ids
        )
    return False


def validate_asset_in_share(db: Session, link: ShareLink, asset_id: uuid.UUID) -> Asset:
    """The asset a share-token caller asked for, or 404.

    §234 — for routes that take a client-supplied `asset_id` alongside a
    share token. Holding a token proves the caller holds SOME valid link, not
    that this particular asset is inside it. Four things have to hold, and
    all four answer the same `SHARE_NOT_FOUND`:

      * the asset exists and is not in the trash,
      * its project is not deleted,
      * the folder it sits in, and every folder above that, are live,
      * it is inside the link's own scope (`asset_is_in_share_scope`).

    Returns the asset so the caller does not look it up twice.
    """
    asset = db.query(Asset).filter(
        Asset.id == asset_id,
        Asset.deleted_at.is_(None),
    ).first()
    if asset is None:
        raise _share_404()
    if not _project_is_live(db, asset.project_id):
        raise _share_404()
    if asset.folder_id and not folder_chain_is_live(db, asset.folder_id):
        raise _share_404()
    if not asset_is_in_share_scope(db, link, asset):
        raise _share_404()
    return asset


def validate_share_link(db: Session, token: str) -> ShareLink:
    """Validate a share link token and return the link. Raises 404/410 on failure.

    §234 — a link also resolves only while what it points into is live (see
    `share_link_content_is_live`), checked before the enabled and expiry
    branches so a link into trashed content answers exactly like a token that
    never existed.
    """
    from datetime import datetime, timezone
    link = db.query(ShareLink).filter(
        ShareLink.token == token,
        ShareLink.deleted_at.is_(None),
    ).first()
    if link and not share_link_content_is_live(db, link):
        link = None
    if link:
        # A satellite server shares nothing (docs/server-sync.md); its
        # links answer exactly like a token that never existed.
        from .sync_role import is_satellite
        if is_satellite(db):
            link = None
    if not link:
        raise _share_404()
    if not link.is_enabled:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Share link is disabled")
    if link.expires_at and link.expires_at < datetime.now(timezone.utc):
        raise HTTPException(status_code=status.HTTP_410_GONE, detail="Share link has expired")
    return link


def enforce_share_link_visibility(link: ShareLink, current_user: "User | None") -> None:
    """A `secure` link answers only a signed-in, non-deactivated user. 401 otherwise.

    What "secure" has always meant at GET /share/{token}: that route reads
    the caller through `get_optional_user` and, with nobody signed in,
    answers `requires_auth` instead of the link. No role, membership or
    e-mail check is involved — any signed-in account may open a secure
    link. That route was the ONLY reader of `visibility`, though, so every
    other public share endpoint served a secure link to anyone holding the
    token. This is the one place the rule now lives.

    "Signed in" is decided exactly as `get_optional_user` decides it (a
    valid, current access token for an account that is not deactivated);
    the status check is repeated here so a caller that resolved its user
    some other way cannot hand in a deactivated one. Public links are
    untouched.
    """
    if link.visibility != ShareVisibility.secure:
        return
    if current_user is None or current_user.status == UserStatus.deactivated:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Sign in to open this share link",
            headers={"WWW-Authenticate": "Bearer"},
        )


#: Default for `viewer` below: "the same user as `current_user`".
_SAME_AS_CURRENT_USER = object()


def validate_share_link_with_session(
    db: Session,
    token: str,
    share_session: "str | None" = None,
    current_user: "User | None" = None,
    *,
    viewer=_SAME_AS_CURRENT_USER,
    enforce_visibility: bool = True,
) -> ShareLink:
    """Validate a share link and verify password session if link is password-protected.
    Skips password check if the caller is the authenticated link creator.

    Also enforces the link's `visibility` (`enforce_share_link_visibility`),
    before the password: a secure link asks for an account first, exactly
    as GET /share/{token} does.

    `viewer` is the signed-in caller for that visibility check, when it has
    to differ from `current_user`. Two routes (/assets, /thumbnail) never
    passed `current_user`, and passing it now would also switch on the
    creator's password skip for them — a password change this rule is not
    making. They pass `viewer=` instead.

    `enforce_visibility=False` is for exactly one caller: the zip byte-range
    download (`zip_download.authorise_export_download`). Its URL carries a
    signed download token and is opened by the browser with no
    Authorization header, and it is minted only by the zip status route,
    which itself goes through this check with the caller's account.
    """
    link = validate_share_link(db, token)
    if enforce_visibility:
        enforce_share_link_visibility(
            link, current_user if viewer is _SAME_AS_CURRENT_USER else viewer
        )
    if link.password_hash:
        # Skip password for authenticated link creator (e.g. admin settings preview)
        if current_user and link.created_by == current_user.id:
            return link
        if not share_session or not verify_share_session(token, share_session):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Password required",
            )
    return link


# ── Deleting and restoring: ONE rule each (§240) ───────────────────────────────
#
# §240 moved both decisions off `require_project_role(editor)`, which said
# that any editor may delete and restore anything in the project. Four
# routes and one listing flag now ask these functions instead, so there is
# exactly one answer per question:
#
#   delete an asset    `can_delete_asset`    uploader / owner / superadmin
#   delete a folder    `can_delete_folder`   owner / superadmin, or the
#                                            editor who created it AND owns
#                                            everything live inside it
#   delete a version   `can_manage_version`  (§239, unchanged)
#   restore anything   `can_restore_deleted` the deleter / owner / superadmin
#
# "owner" is the PROJECT owner and "admin" is the GLOBAL superadmin,
# matching `can_manage_version`'s own note: a project `admin` ("Manager")
# is NOT included, which is the part a re-derivation gets wrong.


def is_project_owner_or_superadmin(db: Session, project_id: uuid.UUID, user: User) -> bool:
    """The two roles that may act on anybody's content in a project.

    Factored out of `can_manage_version` (which now calls it) so §239's
    version rule, §240's delete rules and §240's restore rule cannot drift
    on what "owner or admin" means.
    """
    if user.role == UserGlobalRole.superadmin:
        return True
    member = get_project_member(db, project_id, user.id)
    return member is not None and member.role == ProjectRole.owner


def can_restore_deleted(
    db: Session,
    project_id: uuid.UUID,
    deleted_by: uuid.UUID | None,
    user: User,
    owner_or_superadmin: bool | None = None,
) -> bool:
    """THE restore rule (§240 C), for all three kinds of trashed row.

    The user named in `deleted_by`, the project owner, or a superadmin —
    and nobody else, editors included: an editor who did not delete it
    cannot undo somebody else's decision.

    `deleted_by IS NULL` is a row deleted before §240 (no backfill was
    possible, see the migration). It falls through to owner/superadmin,
    which is the safe direction: a NULL must never match a caller's id.

    `owner_or_superadmin` lets a caller asking about many rows of ONE
    project pass `is_project_owner_or_superadmin` in, computed once, so a
    list does not repeat the membership lookup per row (§240b). Left
    None, it is looked up here as before.
    """
    if deleted_by is not None and deleted_by == user.id:
        return True
    if owner_or_superadmin is None:
        owner_or_superadmin = is_project_owner_or_superadmin(db, project_id, user)
    return owner_or_superadmin


def can_restore_asset(db: Session, asset: Asset, user: User) -> bool:
    return can_restore_deleted(db, asset.project_id, asset.deleted_by, user)


def can_restore_folder(db: Session, folder: Folder, user: User) -> bool:
    return can_restore_deleted(db, folder.project_id, folder.deleted_by, user)


def can_restore_version(
    db: Session,
    asset: Asset,
    version,
    user: User,
    owner_or_superadmin: bool | None = None,
) -> bool:
    """Who may restore ONE deleted version (§240 C).

    The same `can_restore_deleted` rule as assets and folders, read off the
    VERSION's own `deleted_by` and the ASSET's project. The route and the
    `can_restore` flag in the version list and the trash listing all call
    this one function — never a second copy of the condition.
    """
    return can_restore_deleted(
        db, asset.project_id, version.deleted_by, user, owner_or_superadmin
    )


def can_delete_asset(db: Session, asset: Asset, user: User) -> bool:
    """Who may move an asset to the trash (§240 C2).

    The uploader, the project owner, or a superadmin. New behaviour: before
    §240 any editor could delete any colleague's upload.

    `created_by IS NULL` (the uploader's account was hard-deleted, or a
    very old row) is nobody's match, so such an asset is owner/superadmin
    territory — same direction as a NULL deleter above.
    """
    if asset.created_by is not None and asset.created_by == user.id:
        return True
    return is_project_owner_or_superadmin(db, asset.project_id, user)


def folder_subtree_is_all_mine(db: Session, folder_id: uuid.UUID, user_id: uuid.UUID) -> bool:
    """Is every live thing inside this folder, at any depth, this user's?

    ONE statement, not a walk: a recursive CTE collects the live subtree
    (the folder itself and every live descendant folder) and the same
    statement counts, over that subtree, the folders somebody else created
    and the live assets somebody else uploaded. Two counts rather than
    two queries so an editor deleting a deep folder costs one round trip
    regardless of depth.

    `IS DISTINCT FROM` and not `!=`: a NULL `created_by` (hard-deleted
    account) is not this user's, and `created_by != :me` would answer NULL
    for it and quietly drop it out of the count.

    Deleted rows are ignored on purpose. A folder whose only foreign
    content is already in the trash is, as far as this delete is
    concerned, empty of other people's work — and the cascade no longer
    touches rows that are already deleted (§240 A).
    """
    from sqlalchemy import and_, func, literal_column, select
    from sqlalchemy.orm import aliased

    roots = (
        select(Folder.id.label("id"), Folder.created_by.label("created_by"))
        .where(Folder.id == folder_id)
        .cte("subtree", recursive=True)
    )
    child = aliased(Folder)
    subtree = roots.union_all(
        select(child.id, child.created_by).where(
            child.parent_id == roots.c.id,
            child.deleted_at.is_(None),
        )
    )

    foreign_folders = func.count(literal_column("1")).filter(
        subtree.c.created_by.is_distinct_from(user_id)
    )
    foreign_assets = func.count(literal_column("1")).filter(
        and_(Asset.id.isnot(None), Asset.created_by.is_distinct_from(user_id))
    )
    row = db.execute(
        select(foreign_folders, foreign_assets).select_from(
            subtree.outerjoin(
                Asset,
                and_(Asset.folder_id == subtree.c.id, Asset.deleted_at.is_(None)),
            )
        )
    ).one()
    return row[0] == 0 and row[1] == 0


def can_delete_folder(db: Session, folder: Folder, user: User) -> bool:
    """Who may move a folder to the trash (§240 C2).

    The project owner or a superadmin always. An editor only if the folder
    is theirs AND everything live inside it, at any depth, is theirs too —
    because deleting a folder deletes other people's files with it, which
    is the one thing §240's delete rule exists to stop.

    The cheap half is checked first: the recursive query only runs for an
    editor who created this folder.
    """
    if is_project_owner_or_superadmin(db, folder.project_id, user):
        return True
    if folder.created_by is None or folder.created_by != user.id:
        return False
    return folder_subtree_is_all_mine(db, folder.id, user.id)
