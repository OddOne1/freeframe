"""The clip library, for the team (docs/clip-library.md).

Each project has its own library. Reading needs membership of the project (any
role); saving, editing, deleting, and making lists and links need editor and
up there. Anything the caller may not see answers 404. Lists are managed by
whoever made them, client links only by their creator; a superadmin may do
both.
"""
import uuid
from datetime import datetime, timezone
from typing import Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import func
from sqlalchemy.orm import Session

from ..database import get_db
from ..middleware.auth import get_current_user
from ..models.asset import FileType
from ..models.library import (
    LibraryClip, LibraryDownload, LibraryLink, LibraryLinkActivity, LibraryLinkList, LibraryList,
    LibraryListClip,
)
from ..models.project import Project, ProjectRole
from ..models.snippet import Snippet, SnippetStatus
from ..models.user import User, UserGlobalRole
from ..schemas.library import (
    ActivityOut, ClipOut, ClipPatch, ClipsOut, CutIn, CutOut, LinkIn, LinkOut, LinkPatch, ListIn,
    ListOut, ListPatch, ListRef, RateIn, RatingOut, SaveIn,
)
from ..services import library, library_search
from ..services.auth_service import hash_password
from ..services.snippet_admin import SnippetAdminError, clean_text
from ..services.snippet_export import ExportError
from ..services.sync_role import is_satellite, refuse_sharing_on_satellite
from ..tasks.celery_app import send_task_safe
from ..tasks.library_tasks import (
    delete_library_objects, render_library_clip, render_library_download,
)
from .hls_proxy import proxy_url_for
from .snippet import _clean_topics, _duration_ms, _media_file_access
from .snippet_export import _parse_target, _speaker_at

router = APIRouter(prefix="/library", tags=["library"])

Sort = Literal["relevance", "newest", "title", "shortest", "longest"]


def _not_found(what: str) -> HTTPException:
    return HTTPException(status_code=404, detail=f"{what} not found")


def _refuse(message) -> HTTPException:
    return HTTPException(status_code=422, detail=str(message))


def _require_project(db: Session, project_id: uuid.UUID, user: User, *, edit: bool = False) -> None:
    if not library.is_member(db, user, project_id):
        raise _not_found("Project")
    if edit and not library.may_edit(db, user, project_id):
        raise HTTPException(status_code=403, detail="You need to be an editor in this project")


# ── Lists ──────────────────────────────────────────────────────────────────


def _may_manage(row, user: User) -> bool:
    return row.created_by == user.id or user.role == UserGlobalRole.superadmin


def _managed_list(db: Session, list_id: uuid.UUID, user: User) -> LibraryList:
    row = library.visible_lists(db, user).filter(LibraryList.id == list_id).first()
    if row is None:
        raise _not_found("List")
    if not _may_manage(row, user):
        raise HTTPException(status_code=403, detail="Only the person who made this list can change it")
    return row


def _require_lists(db: Session, list_ids, user: User, project_id: uuid.UUID) -> list:
    """The ids, once each, all of them lists of this project the caller can see."""
    wanted = list(dict.fromkeys(list_ids))
    if wanted:
        known = {r.id for r in library.visible_lists(db, user).filter(
            LibraryList.project_id == project_id, LibraryList.id.in_(wanted))}
        if set(wanted) - known:
            raise _not_found("List")
    return wanted


def _lists_out(db: Session, rows, user: User) -> list:
    counts = dict(
        db.query(LibraryListClip.list_id, func.count())
        .filter(LibraryListClip.clip_id.in_(library.visible_clips(db, user).with_entities(LibraryClip.id)))
        .group_by(LibraryListClip.list_id)
        .all()
    )
    now = datetime.now(timezone.utc)
    shared = {
        r[0] for r in
        db.query(LibraryLinkList.list_id)
        .join(LibraryLink, LibraryLink.id == LibraryLinkList.link_id)
        .filter(LibraryLink.is_enabled.is_(True), LibraryLink.created_by.isnot(None),
                (LibraryLink.expires_at.is_(None)) | (LibraryLink.expires_at > now))
        .all()
    }
    return [ListOut(id=r.id, name=r.name, kind=r.kind, clip_count=counts.get(r.id, 0),
                    shared=r.id in shared, can_manage=_may_manage(r, user)) for r in rows]


@router.get("/lists", response_model=list[ListOut])
def get_lists(project_id: uuid.UUID, db: Session = Depends(get_db),
              current_user: User = Depends(get_current_user)):
    _require_project(db, project_id, current_user)
    rows = library.visible_lists(db, current_user).filter(LibraryList.project_id == project_id).all()
    return _lists_out(db, sorted(rows, key=lambda r: r.name.casefold()), current_user)


@router.post("/lists", response_model=ListOut, status_code=201)
def create_list(body: ListIn, db: Session = Depends(get_db),
                current_user: User = Depends(get_current_user)):
    _require_project(db, body.project_id, current_user, edit=True)
    row = LibraryList(project_id=body.project_id, name=body.name, kind=body.kind,
                      created_by=current_user.id)
    db.add(row)
    db.commit()
    return _lists_out(db, [row], current_user)[0]


@router.patch("/lists/{list_id}", response_model=ListOut)
def patch_list(list_id: uuid.UUID, body: ListPatch, db: Session = Depends(get_db),
               current_user: User = Depends(get_current_user)):
    row = _managed_list(db, list_id, current_user)
    row.name = body.name or row.name
    row.kind = body.kind or row.kind
    db.commit()
    return _lists_out(db, [row], current_user)[0]


@router.delete("/lists/{list_id}", status_code=204)
def delete_list(list_id: uuid.UUID, db: Session = Depends(get_db),
                current_user: User = Depends(get_current_user)):
    """The clips stay in the library; client links stop showing this list."""
    db.delete(_managed_list(db, list_id, current_user))
    db.commit()


# ── Clips ──────────────────────────────────────────────────────────────────


def _clip(db: Session, clip_id: uuid.UUID, user: User, *, edit: bool = False) -> LibraryClip:
    clip = library.visible_clips(db, user).filter(LibraryClip.id == clip_id).first()
    if clip is None:
        raise _not_found("Clip")
    if edit and not library.may_edit(db, user, clip.project_id):
        raise HTTPException(status_code=403, detail="You need to be an editor in this clip's project")
    return clip


def _clips_out(db: Session, items, lists: dict, user: User) -> list:
    projects = {c.project_id for c, _ in items}
    names = dict(db.query(Project.id, Project.name).filter(Project.id.in_(projects)).all()) if projects else {}
    editable = {p for p in projects if library.may_edit(db, user, p)}
    ids = [c.id for c, _ in items]
    ratings = library.ratings_of(db, ids)
    mine = library.my_stars(db, ids, library.user_voter(user))
    return [
        ClipOut(
            id=c.id, project_id=c.project_id, project_name=names.get(c.project_id, ""),
            title=c.title, speaker=c.speaker_name, topics=list(c.topics or []),
            transcript=c.transcript, source_name=c.source_name,
            source_available=c.media_file_id is not None, status=c.status, error=c.error,
            length_ms=c.length_ms, in_ms=c.in_ms, out_ms=c.out_ms,
            lists=[ListRef(id=i, name=n, kind=k) for i, n, k in lists.get(c.id, [])],
            match=match, can_edit=c.project_id in editable,
            rating=library.average(ratings.get(c.id)), votes=ratings.get(c.id, (0, 0))[1],
            my_stars=mine.get(c.id),
            stream_url=proxy_url_for(c.s3_key) if c.s3_key else None,
            thumbnail_url=proxy_url_for(c.thumb_key) if c.thumb_key else None,
            created_at=c.created_at,
        )
        for c, match in items
    ]


def _one_out(db: Session, clip: LibraryClip, user: User) -> ClipOut:
    mine = library.visible_lists(db, user).with_entities(LibraryList.id)
    return _clips_out(db, [(clip, None)], library.lists_of(db, [clip.id], mine), user)[0]


def _put_in_lists(db: Session, clip: LibraryClip, list_ids, user: User) -> None:
    """Exactly these lists. All of them are of the clip's project."""
    current = {
        r.list_id: r for r in
        db.query(LibraryListClip).filter(LibraryListClip.clip_id == clip.id).all()
    }
    for list_id, row in current.items():
        if list_id not in list_ids:
            db.delete(row)
    for list_id in list_ids:
        if list_id not in current:
            db.add(LibraryListClip(list_id=list_id, clip_id=clip.id, added_by=user.id))


@router.get("/clips", response_model=ClipsOut)
def get_clips(
    project_id: uuid.UUID,
    q: str = Query(default="", max_length=200),
    list_id: Optional[uuid.UUID] = None,
    speaker: Optional[str] = Query(default=None, max_length=255),
    topic: Optional[str] = Query(default=None, max_length=255),
    sort: Sort = "relevance",
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=24, ge=1, le=60),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    _require_project(db, project_id, current_user)
    result = library.browse(
        db, library.visible_clips(db, current_user).filter(LibraryClip.project_id == project_id),
        only_lists=library.visible_lists(db, current_user).with_entities(LibraryList.id),
        q=q, list_id=list_id, speaker=speaker, topic=topic, sort=sort, page=page, page_size=page_size,
    )
    return ClipsOut(total=result.total, page=page, page_size=page_size, facets=result.facets,
                    items=_clips_out(db, result.items, result.lists, current_user))


@router.post("/clips", response_model=ClipOut, status_code=201)
def save_clip(body: SaveIn, db: Session = Depends(get_db),
              current_user: User = Depends(get_current_user)):
    """Copy a SocialSnippet clip, or a found moment, into the library.

    `start_ms`/`end_ms` are the in/out on screen, saved or not, as for an
    export; a clip falls back to its stored ones.
    """
    if is_satellite(db):
        raise HTTPException(status_code=409, detail="The clip library is switched off on a satellite server.")
    target = _parse_target(body.source_id)
    snippet = None
    if target[0] == "snippet":
        snippet = Snippet.visible(db).filter(Snippet.id == target[1]).first()
        if snippet is None:
            raise _not_found("Clip")
    media_file, asset = _media_file_access(
        db, snippet.media_file_id if snippet else target[1], current_user, ProjectRole.editor,
    )
    if media_file.file_type == FileType.audio:
        raise _refuse("Audio-only clips cannot be saved to the library yet.")
    start = body.start_ms if body.start_ms is not None else (snippet.start_ms if snippet else target[2])
    end = body.end_ms if body.end_ms is not None else (snippet.end_ms if snippet else None)
    if end is None:
        raise _refuse("end_ms is required for a moment.")
    try:
        source_start, source_end, in_ms, out_ms = library.saved_range(
            start, end, body.extra_ms, _duration_ms(media_file.duration_seconds))
    except ExportError as exc:
        raise _refuse(exc) from None
    list_ids = _require_lists(db, body.list_ids, current_user, asset.project_id)

    transcript = library.spoken_words(db, media_file.id, source_start, source_end)
    title = clean_text(body.title) or (snippet.title if snippet else None) or transcript[:80].strip()
    clip = LibraryClip(
        project_id=asset.project_id, snippet_id=snippet.id if snippet else None,
        media_file_id=media_file.id, source_start_ms=source_start, source_end_ms=source_end,
        in_ms=in_ms, out_ms=out_ms, title=title or "Untitled clip",
        topics=list(snippet.topics or []) if snippet else [],
        speaker_name=(library.speaker_name(db, snippet.speaker_id) if snippet
                      else _speaker_at(db, media_file.id, start)),
        transcript=transcript, source_name=(asset.name or "")[:255], created_by=current_user.id,
        status="rendering",
    )
    db.add(clip)
    db.flush()
    _put_in_lists(db, clip, list_ids, current_user)
    db.commit()
    db.refresh(clip)
    library_search.warm(library.search_doc(clip))
    send_task_safe(render_library_clip, str(clip.id))
    return _one_out(db, clip, current_user)


@router.patch("/clips/{clip_id}", response_model=ClipOut)
def patch_clip(clip_id: uuid.UUID, body: ClipPatch, db: Session = Depends(get_db),
               current_user: User = Depends(get_current_user)):
    clip = _clip(db, clip_id, current_user, edit=True)
    if body.title is not None:
        clip.title = clean_text(body.title) or clip.title
    if body.topics is not None:
        try:
            clip.topics = _clean_topics(body.topics)
        except SnippetAdminError as exc:
            db.rollback()
            raise _refuse(exc) from None
    if body.in_ms is not None or body.out_ms is not None:
        in_ms = body.in_ms if body.in_ms is not None else clip.in_ms
        out_ms = body.out_ms if body.out_ms is not None else clip.out_ms
        try:
            library.snippet_export.check_range(in_ms, out_ms, clip.length_ms)
        except ExportError as exc:
            db.rollback()
            raise _refuse(exc) from None
        clip.in_ms, clip.out_ms = in_ms, out_ms
    if body.list_ids is not None:
        _put_in_lists(
            db, clip, _require_lists(db, body.list_ids, current_user, clip.project_id), current_user)
    db.commit()
    db.refresh(clip)
    if body.title is not None or body.topics is not None:
        library_search.warm(library.search_doc(clip))
    return _one_out(db, clip, current_user)


@router.put("/clips/{clip_id}/rating", response_model=RatingOut)
def rate_clip(clip_id: uuid.UUID, body: RateIn, db: Session = Depends(get_db),
              current_user: User = Depends(get_current_user)):
    """Every member of the project votes, whatever their role."""
    clip = _clip(db, clip_id, current_user)
    voter = library.user_voter(current_user)
    library.rate(db, clip, voter, current_user.name or current_user.email, body.stars)
    rating = library.ratings_of(db, [clip.id]).get(clip.id)
    return RatingOut(rating=library.average(rating), votes=rating[1] if rating else 0,
                     my_stars=body.stars or None)


@router.post("/clips/{clip_id}/retry", response_model=ClipOut)
def retry_clip(clip_id: uuid.UUID, db: Session = Depends(get_db),
               current_user: User = Depends(get_current_user)):
    """Render again after a failure, or when a worker restart lost the job."""
    clip = _clip(db, clip_id, current_user, edit=True)
    lost = clip.status == "rendering" and library.snippet_export.is_stale(clip.updated_at)
    if clip.status != "failed" and not lost:
        raise HTTPException(status_code=409, detail="This clip does not need another try.")
    clip.status, clip.error, clip.updated_at = "rendering", None, datetime.now(timezone.utc)
    db.commit()
    db.refresh(clip)
    send_task_safe(render_library_clip, str(clip.id))
    return _one_out(db, clip, current_user)


@router.delete("/clips/{clip_id}", status_code=204)
def delete_clip(clip_id: uuid.UUID, db: Session = Depends(get_db),
                current_user: User = Depends(get_current_user)):
    """The saved copy only. The SocialSnippet clip and the source stay."""
    clip = _clip(db, clip_id, current_user, edit=True)
    prefix = library.clip_prefix(clip)
    # Deleted from the library means unticked, or the tick would bring it back.
    if clip.follows_clip and clip.snippet_id:
        snippet = db.query(Snippet).filter(Snippet.id == clip.snippet_id).first()
        if snippet is not None and snippet.status == SnippetStatus.approved:
            snippet.status = SnippetStatus.suggested
    db.delete(clip)
    db.commit()
    send_task_safe(delete_library_objects, prefix)


def _cut_out(clip: LibraryClip, row: LibraryDownload) -> CutOut:
    return CutOut(
        id=row.id, status=row.status, progress=row.progress,
        error="The download failed. Try again." if row.status == "failed" else None,
        download_url=(proxy_url_for(row.s3_key, 72, library.download_name(clip, row.aspect))
                      if row.status == "done" and row.s3_key else None),
    )


@router.post("/clips/{clip_id}/downloads", response_model=CutOut)
def create_download(clip_id: uuid.UUID, body: CutIn, db: Session = Depends(get_db),
                    current_user: User = Depends(get_current_user)):
    clip = _clip(db, clip_id, current_user)
    try:
        library.check_cut(clip, body.start_ms, body.end_ms, body.aspect)
    except library.LibraryError as exc:
        raise _refuse(exc) from None
    if library.is_whole_file(clip, body.start_ms, body.end_ms, body.aspect):
        return CutOut(status="done", progress=1.0, download_url=proxy_url_for(
            clip.s3_key, 72, library.download_name(clip, body.aspect)))
    row, render = library.request_download(db, clip, body.start_ms, body.end_ms, body.aspect)
    if render:
        send_task_safe(render_library_download, str(row.id))
    return _cut_out(clip, row)


@router.get("/downloads/{download_id}", response_model=CutOut)
def get_download(download_id: uuid.UUID, db: Session = Depends(get_db),
                 current_user: User = Depends(get_current_user)):
    row = db.query(LibraryDownload).filter(LibraryDownload.id == download_id).first()
    if row is None:
        raise _not_found("Download")
    return _cut_out(_clip(db, row.clip_id, current_user), row)


# ── Client links ───────────────────────────────────────────────────────────


def _link(db: Session, link_id: uuid.UUID, user: User) -> LibraryLink:
    """Its creator, while still in the project, or a superadmin."""
    row = db.query(LibraryLink).filter(LibraryLink.id == link_id).first()
    if row is None or not _may_manage(row, user) or not (
        user.role == UserGlobalRole.superadmin or library.is_member(db, user, row.project_id)
    ):
        raise _not_found("Link")
    return row


def _link_out(db: Session, link: LibraryLink) -> LinkOut:
    lists = (
        db.query(LibraryList)
        .join(LibraryLinkList, LibraryLinkList.list_id == LibraryList.id)
        .filter(LibraryLinkList.link_id == link.id)
        .order_by(LibraryList.name)
        .all()
    )
    return LinkOut(
        id=link.id, token=link.token, name=link.name, is_enabled=link.is_enabled,
        expires_at=link.expires_at, allow_download=link.allow_download, allow_trim=link.allow_trim,
        lists=[ListRef(id=r.id, name=r.name, kind=r.kind) for r in lists],
        clip_count=library.link_clips(db, link).count() if link.created_by else 0,
        created_at=link.created_at, last_opened_at=link.last_opened_at,
    )


@router.get("/links", response_model=list[LinkOut])
def get_links(project_id: uuid.UUID, db: Session = Depends(get_db),
              current_user: User = Depends(get_current_user)):
    rows = db.query(LibraryLink).filter(LibraryLink.project_id == project_id)
    if current_user.role != UserGlobalRole.superadmin:
        _require_project(db, project_id, current_user)
        rows = rows.filter(LibraryLink.created_by == current_user.id)
    return [_link_out(db, r) for r in rows.order_by(LibraryLink.created_at.desc()).all()]


@router.post("/links", response_model=LinkOut, status_code=201)
def create_link(body: LinkIn, db: Session = Depends(get_db),
                current_user: User = Depends(get_current_user)):
    """The password is stored only as a hash, so it cannot be shown again."""
    refuse_sharing_on_satellite(db)
    _require_project(db, body.project_id, current_user, edit=True)
    list_ids = _require_lists(db, body.list_ids, current_user, body.project_id)
    link = LibraryLink(
        project_id=body.project_id, token=library.new_token(), name=body.name, password_hash=hash_password(body.password),
        expires_at=body.expires_at, allow_download=body.allow_download, allow_trim=body.allow_trim,
        created_by=current_user.id, session_version=1, is_enabled=True,
    )
    db.add(link)
    db.flush()
    db.add_all([LibraryLinkList(link_id=link.id, list_id=i) for i in list_ids])
    db.commit()
    db.refresh(link)
    return _link_out(db, link)


@router.patch("/links/{link_id}", response_model=LinkOut)
def patch_link(link_id: uuid.UUID, body: LinkPatch, db: Session = Depends(get_db),
               current_user: User = Depends(get_current_user)):
    """A new password, or switching the link off, signs every client out."""
    refuse_sharing_on_satellite(db)
    link = _link(db, link_id, current_user)
    given = body.model_fields_set
    for field in ("name", "allow_download", "allow_trim"):
        if getattr(body, field) is not None:
            setattr(link, field, getattr(body, field))
    if "expires_at" in given:
        link.expires_at = body.expires_at
    if body.password is not None:
        link.password_hash = hash_password(body.password)
        link.session_version += 1
    if body.is_enabled is not None:
        if link.is_enabled and not body.is_enabled:
            link.session_version += 1
        link.is_enabled = body.is_enabled
    if body.list_ids is not None:
        had = {r.list_id for r in db.query(LibraryLinkList).filter(LibraryLinkList.link_id == link.id)}
        wanted = set(body.list_ids)
        # What it already shows may stay even if this person lost sight of it.
        _require_lists(db, wanted - had, current_user, link.project_id)
        db.query(LibraryLinkList).filter(
            LibraryLinkList.link_id == link.id, LibraryLinkList.list_id.in_(had - wanted)
        ).delete(synchronize_session=False)
        db.add_all([LibraryLinkList(link_id=link.id, list_id=i) for i in wanted - had])
    db.commit()
    db.refresh(link)
    return _link_out(db, link)


@router.delete("/links/{link_id}", status_code=204)
def delete_link(link_id: uuid.UUID, db: Session = Depends(get_db),
                current_user: User = Depends(get_current_user)):
    db.delete(_link(db, link_id, current_user))
    db.commit()


@router.get("/links/{link_id}/activity", response_model=list[ActivityOut])
def get_link_activity(link_id: uuid.UUID, db: Session = Depends(get_db),
                      current_user: User = Depends(get_current_user)):
    link = _link(db, link_id, current_user)
    rows = (
        db.query(LibraryLinkActivity)
        .filter(LibraryLinkActivity.link_id == link.id)
        .order_by(LibraryLinkActivity.created_at.desc())
        .limit(200)
        .all()
    )
    return [ActivityOut(action=r.action, clip_title=r.clip_title, detail=r.detail,
                        created_at=r.created_at) for r in rows]
