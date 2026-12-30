"""Client links into the clip library. No account; a password, always.

The rules, in full in docs/clip-library.md:

* A link that does not work, for any reason, is one and the same 404, given
  before a password is asked for.
* Every request looks the link up again, media included. Switching a link
  off, changing its password or letting it expire takes effect on the next
  request, not when some token runs out.
* Every clip comes out of `library.link_clips`. Nothing here reads the
  team's clips, transcripts, files or projects, and nothing here writes to a
  saved clip: a client's trim exists only as a LibraryDownload row.
"""
import uuid
from datetime import datetime, timezone
from typing import Literal, Optional
from urllib.parse import unquote

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Response
from sqlalchemy.orm import Session

from ..database import get_db
from ..middleware.rate_limit import library_rate_limit
from ..models.library import (
    LibraryClip, LibraryDownload, LibraryLink, LibraryLinkActivity, LibraryLinkList,
)
from ..schemas.library import (
    ClientClip, ClientClipsOut, ClientInfo, ClientRateIn, CutIn, CutOut, ListRef, RatingOut,
    UnlockIn, UnlockOut,
)
from ..services import library
from ..services.auth_service import verify_password
from ..services.s3_service import get_s3_client
from ..tasks.celery_app import send_task_safe
from ..tasks.library_tasks import render_library_download
from .hls_proxy import stream_object
from .library import Sort

router = APIRouter(prefix="/library/shared/{token}", tags=["library-client"])

#: The files must not outlive the link in a browser or proxy cache.
NO_STORE = "private, no-store"


def _gone() -> HTTPException:
    return HTTPException(status_code=404, detail="This link does not work any more.")


def _working_link(token: str, db: Session = Depends(get_db)) -> LibraryLink:
    link = library.find_link(db, token)
    if link is None:
        raise _gone()
    return link


def _open_link(
    response: Response,
    link: LibraryLink = Depends(_working_link),
    session: Optional[str] = Header(default=None, alias="X-Library-Session"),
) -> LibraryLink:
    if not library.session_is_valid(link, session):
        raise HTTPException(status_code=401, detail="Enter the password to open this link.")
    response.headers["Cache-Control"] = NO_STORE
    return link


def _clip(db: Session, link: LibraryLink, clip_id: uuid.UUID) -> LibraryClip:
    clip = library.link_clips(db, link).filter(LibraryClip.id == clip_id).first()
    if clip is None:
        raise HTTPException(status_code=404, detail="Clip not found")
    return clip


def _log(db: Session, link: LibraryLink, action: str, clip: Optional[LibraryClip] = None,
         detail: Optional[dict] = None) -> None:
    db.add(LibraryLinkActivity(link_id=link.id, action=action, clip_id=clip.id if clip else None,
                               clip_title=clip.title if clip else None, detail=detail))
    db.commit()


def _url(link: LibraryLink, kind: str, object_id) -> str:
    return (f"/library/shared/{link.token}/media/{kind}/{object_id}"
            f"?m={library.media_token(link, kind, object_id)}")


@router.get("")
def link_works(link: LibraryLink = Depends(_working_link)):
    """Says only that a password will be asked for. Not even the link's name."""
    return {"requires_password": True}


@router.post("/unlock", response_model=UnlockOut,
             dependencies=[Depends(library_rate_limit("unlock"))])
def unlock(body: UnlockIn, link: LibraryLink = Depends(_working_link), db: Session = Depends(get_db)):
    if not verify_password(body.password, link.password_hash):
        raise HTTPException(status_code=403, detail="That password is not right.")
    link.last_opened_at = datetime.now(timezone.utc)
    _log(db, link, "opened")
    return UnlockOut(session=library.new_session(link))


@router.get("/info", response_model=ClientInfo)
def info(link: LibraryLink = Depends(_open_link)):
    return ClientInfo(name=link.name, allow_download=link.allow_download, allow_trim=link.allow_trim)


@router.get("/clips", response_model=ClientClipsOut)
def clips(
    q: str = Query(default="", max_length=200),
    list_id: Optional[uuid.UUID] = None,
    speaker: Optional[str] = Query(default=None, max_length=255),
    topic: Optional[str] = Query(default=None, max_length=255),
    sort: Sort = "relevance",
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=24, ge=1, le=60),
    #: The name the client votes under, URL-encoded (headers are ASCII).
    voter: Optional[str] = Header(default=None, alias="X-Library-Voter", max_length=800),
    link: LibraryLink = Depends(_open_link),
    db: Session = Depends(get_db),
):
    result = library.browse(
        db, library.link_clips(db, link),
        only_lists=db.query(LibraryLinkList.list_id).filter(LibraryLinkList.link_id == link.id),
        q=q, list_id=list_id, speaker=speaker, topic=topic, sort=sort, page=page, page_size=page_size,
    )
    name = unquote(voter or "").strip()
    mine = library.my_stars(db, [c.id for c, _ in result.items],
                            library.link_voter(link, name) if name else None)
    return ClientClipsOut(
        total=result.total, page=page, page_size=page_size, facets=result.facets,
        items=[
            ClientClip(
                id=c.id, title=c.title, speaker=c.speaker_name, topics=list(c.topics or []),
                transcript=c.transcript, length_ms=c.length_ms, in_ms=c.in_ms, out_ms=c.out_ms,
                lists=[ListRef(id=i, name=n, kind=k) for i, n, k in result.lists.get(c.id, [])],
                match=match, stream_url=_url(link, "clip", c.id),
                thumbnail_url=_url(link, "thumb", c.id) if c.thumb_key else None,
                rating=library.average(result.ratings.get(c.id)),
                votes=result.ratings.get(c.id, (0, 0))[1], my_stars=mine.get(c.id),
            )
            for c, match in result.items
        ],
    )


@router.post("/clips/{clip_id}/rating", response_model=RatingOut,
             dependencies=[Depends(library_rate_limit("vote"))])
def rate_clip(clip_id: uuid.UUID, body: ClientRateIn, link: LibraryLink = Depends(_open_link),
              db: Session = Depends(get_db)):
    clip = _clip(db, link, clip_id)
    name = " ".join(body.name.split())
    if not name:
        raise HTTPException(status_code=422, detail="Enter your name.")
    library.rate(db, clip, library.link_voter(link, name), name, body.stars, link.id)
    rating = library.ratings_of(db, [clip.id]).get(clip.id)
    return RatingOut(rating=library.average(rating), votes=rating[1] if rating else 0,
                     my_stars=body.stars or None)


# ── Downloads ──────────────────────────────────────────────────────────────


def _check_allowed(link: LibraryLink, clip: LibraryClip, start_ms: int, end_ms: int) -> None:
    if not link.allow_download:
        raise HTTPException(status_code=403, detail="Downloads are switched off for this link.")
    if not link.allow_trim and (start_ms, end_ms) != (clip.in_ms, clip.out_ms):
        raise HTTPException(status_code=403, detail="Trimming is switched off for this link.")


def _cut_out(link: LibraryLink, row: LibraryDownload) -> CutOut:
    return CutOut(
        id=row.id, status=row.status, progress=row.progress,
        error="The download failed. Try again." if row.status == "failed" else None,
        download_url=_url(link, "download", row.id) if row.status == "done" else None,
    )


@router.post("/clips/{clip_id}/downloads", response_model=CutOut,
             dependencies=[Depends(library_rate_limit("render"))])
def create_download(clip_id: uuid.UUID, body: CutIn, link: LibraryLink = Depends(_open_link),
                    db: Session = Depends(get_db)):
    clip = _clip(db, link, clip_id)
    _check_allowed(link, clip, body.start_ms, body.end_ms)
    try:
        library.check_cut(clip, body.start_ms, body.end_ms, body.aspect)
    except library.LibraryError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None
    detail = {"start_ms": body.start_ms, "end_ms": body.end_ms, "aspect": body.aspect}
    if library.is_whole_file(clip, body.start_ms, body.end_ms, body.aspect):
        _log(db, link, "downloaded", clip, detail)
        return CutOut(status="done", progress=1.0, download_url=_url(link, "whole", clip.id))
    if library.renders_in_flight(db, link.id) >= library.LINK_RENDERS_MAX:
        raise HTTPException(
            status_code=429, detail="A few downloads are still being prepared. Try again in a moment.",
            headers={"Retry-After": "15"},
        )
    row, render = library.request_download(db, clip, body.start_ms, body.end_ms, body.aspect, link.id)
    _log(db, link, "downloaded", clip, detail)
    if render:
        send_task_safe(render_library_download, str(row.id))
    return _cut_out(link, row)


def _download(db: Session, link: LibraryLink, download_id: uuid.UUID) -> tuple:
    """(row, clip), under the same rules as asking for it. A cut the team or
    another link made is reachable only if this link could have made it."""
    row = db.query(LibraryDownload).filter(LibraryDownload.id == download_id).first()
    if row is None:
        raise HTTPException(status_code=404, detail="Download not found")
    clip = _clip(db, link, row.clip_id)
    _check_allowed(link, clip, row.start_ms, row.end_ms)
    return row, clip


@router.get("/downloads/{download_id}", response_model=CutOut)
def get_download(download_id: uuid.UUID, link: LibraryLink = Depends(_open_link),
                 db: Session = Depends(get_db)):
    return _cut_out(link, _download(db, link, download_id)[0])


# ── Files ──────────────────────────────────────────────────────────────────


@router.get("/media/{kind}/{object_id}")
def media(
    kind: Literal["clip", "thumb", "whole", "download"],
    object_id: uuid.UUID,
    m: str = Query(max_length=1000),
    link: LibraryLink = Depends(_working_link),
    range_header: Optional[str] = Header(default=None, alias="Range"),
    db: Session = Depends(get_db),
):
    """The bytes. `m` names one object; the link, the clip's place in it and
    the download setting are all checked again here, on every range request."""
    if not library.media_token_is_valid(link, m, kind, object_id):
        raise HTTPException(status_code=401, detail="Enter the password to open this link.")
    name = None
    if kind == "download":
        row, clip = _download(db, link, object_id)
        key, name = row.s3_key, library.download_name(clip, row.aspect)
    else:
        clip = _clip(db, link, object_id)
        key = clip.thumb_key if kind == "thumb" else clip.s3_key
        if kind == "whole":
            _check_allowed(link, clip, 0, clip.length_ms)
            name = library.download_name(clip, "original")
    if not key:
        raise HTTPException(status_code=404, detail="File not found")
    # Give the connection back now: a long download must not hold one.
    db.close()
    return stream_object(get_s3_client(), key, range_header, name, cache_control=NO_STORE)
