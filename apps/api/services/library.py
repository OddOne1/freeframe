"""The clip library's rules: who sees what, saving, cutting, client access.

Used by routers/library.py (the team), routers/library_client.py (client
links) and tasks/library_tasks.py. Security design: docs/clip-library.md.
"""
from __future__ import annotations

import re
import secrets
import uuid
from collections import Counter
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Optional

import jwt
from jwt import InvalidTokenError
from sqlalchemy import func, select

from ..config import settings
from ..models.asset import Asset, AssetVersion, FileType, MediaFile
from ..models.library import (
    LIBRARY_PREFIX, LibraryClip, LibraryDownload, LibraryLink, LibraryLinkList, LibraryList,
    LibraryListClip, LibraryRating,
)
from ..models.project import Project, ProjectMember, ProjectRole
from ..models.snippet import (
    Snippet, SnippetSpeaker, SnippetStatus, TranscriptSegment, TranscriptWord,
)
from ..models.user import User, UserStatus
from . import library_search, snippet_export
from .snippet_detect import join_words

#: Room either side of a clip a saver may add, so there is something to trim.
EXTRA_MAX_MS = 30_000
#: The shapes a saved clip downloads in. "original" keeps the source's own.
ASPECTS = ("original", *snippet_export.IMPLEMENTED_ASPECTS)
#: A rendered cut is kept this long after it was last touched.
DOWNLOAD_KEEP = timedelta(days=7)
#: Renders one client link may have waiting or running at once.
LINK_RENDERS_MAX = 3
#: How long a client stays signed in to a link, and how long a media URL
#: works. Neither outlives the link: both are checked against it every time.
SESSION_HOURS = 12
MEDIA_HOURS = 4
PASSWORD_MIN = 8
#: Most clips one search looks through.
SCAN_CAP = 5_000

#: Who may put a project's clips in front of a client: editor and up.
SHARE_ROLES = (ProjectRole.owner, ProjectRole.admin, ProjectRole.editor)


class LibraryError(ValueError):
    """A request the API answers with 422 and this message, as it is."""


# ── Who sees what ──────────────────────────────────────────────────────────


def _member_projects(user_id, roles=None):
    q = (
        select(ProjectMember.project_id)
        .join(Project, Project.id == ProjectMember.project_id)
        .where(ProjectMember.user_id == user_id, ProjectMember.deleted_at.is_(None),
               Project.deleted_at.is_(None))
    )
    return q.where(ProjectMember.role.in_(roles)) if roles else q


def visible_clips(db, user):
    """Clips of the live projects this person is a member of."""
    return db.query(LibraryClip).filter(LibraryClip.project_id.in_(_member_projects(user.id)))


def visible_lists(db, user):
    """Lists of the live projects this person is a member of."""
    return db.query(LibraryList).filter(LibraryList.project_id.in_(_member_projects(user.id)))


def is_member(db, user, project_id) -> bool:
    return (
        db.query(Project.id)
        .filter(Project.id == project_id, Project.id.in_(_member_projects(user.id)))
        .first()
        is not None
    )


def may_edit(db, user, project_id) -> bool:
    return (
        db.query(ProjectMember.id)
        .filter(ProjectMember.project_id == project_id, ProjectMember.user_id == user.id,
                ProjectMember.deleted_at.is_(None), ProjectMember.role.in_(SHARE_ROLES))
        .first()
        is not None
    )


def link_clips(db, link: LibraryLink):
    """THE client scope: every client read of a clip starts from this query.

    Ready clips of the link's project, in one of its lists, while the project
    is live and the link's creator can edit it.
    """
    listed = (
        select(LibraryListClip.clip_id)
        .join(LibraryLinkList, LibraryLinkList.list_id == LibraryListClip.list_id)
        .where(LibraryLinkList.link_id == link.id)
    )
    return db.query(LibraryClip).filter(
        LibraryClip.id.in_(listed),
        LibraryClip.status == "ready",
        LibraryClip.project_id == link.project_id,
        LibraryClip.project_id.in_(_member_projects(link.created_by, SHARE_ROLES)),
    )


def lists_of(db, clip_ids, only_lists=None) -> dict:
    """{clip_id: [(list_id, name, kind)]}, optionally among `only_lists`."""
    if not clip_ids:
        return {}
    q = (
        db.query(LibraryListClip.clip_id, LibraryList.id, LibraryList.name, LibraryList.kind)
        .join(LibraryList, LibraryList.id == LibraryListClip.list_id)
        .filter(LibraryListClip.clip_id.in_(clip_ids))
        .order_by(LibraryList.name)
    )
    if only_lists is not None:
        q = q.filter(LibraryList.id.in_(only_lists))
    out: dict = {}
    for clip_id, *entry in q.all():
        out.setdefault(clip_id, []).append(tuple(entry))
    return out


# ── Stars ──────────────────────────────────────────────────────────────────

#: An unrated clip ranks like this many imagined votes of three stars, so one
#: five does not beat twenty, and a poorly rated clip drops below an unrated one.
_PRIOR_VOTES, _PRIOR_STARS = 3, 3


def ratings_of(db, clip_ids) -> dict:
    """{clip_id: (sum of stars, number of votes)}."""
    if not clip_ids:
        return {}
    return {
        clip_id: (int(total), n) for clip_id, total, n in
        db.query(LibraryRating.clip_id, func.sum(LibraryRating.stars), func.count())
        .filter(LibraryRating.clip_id.in_(clip_ids))
        .group_by(LibraryRating.clip_id)
    }


def average(rating) -> Optional[float]:
    return round(rating[0] / rating[1], 1) if rating else None


def _score(rating) -> float:
    total, n = rating or (0, 0)
    return (total + _PRIOR_VOTES * _PRIOR_STARS) / (n + _PRIOR_VOTES)


def my_stars(db, clip_ids, voter_key: Optional[str]) -> dict:
    if not voter_key or not clip_ids:
        return {}
    return dict(
        db.query(LibraryRating.clip_id, LibraryRating.stars)
        .filter(LibraryRating.clip_id.in_(clip_ids), LibraryRating.voter_key == voter_key)
        .all()
    )


def user_voter(user) -> str:
    return f"user:{user.id}"


def link_voter(link: LibraryLink, name: str) -> str:
    return f"link:{link.id}:{' '.join(name.split()).casefold()}"


def rate(db, clip: LibraryClip, voter_key: str, voter_name: str, stars: int, link_id=None) -> None:
    """Set this voter's stars; 0 takes the vote back. Commits."""
    from sqlalchemy.exc import IntegrityError

    mine = db.query(LibraryRating).filter(
        LibraryRating.clip_id == clip.id, LibraryRating.voter_key == voter_key)
    if stars == 0:
        mine.delete(synchronize_session=False)
    elif not mine.update({"stars": stars, "updated_at": datetime.now(timezone.utc)},
                         synchronize_session=False):
        db.add(LibraryRating(clip_id=clip.id, voter_key=voter_key, voter_name=voter_name,
                             link_id=link_id, stars=stars))
    try:
        db.commit()
    except IntegrityError:
        # Two first votes at once: the other one is in.
        db.rollback()


# ── Browsing ───────────────────────────────────────────────────────────────


def search_doc(clip: LibraryClip, lists=()) -> library_search.Doc:
    """A clip as search reads it. The text the AI embeds leaves the lists out,
    so it is the same for every reader."""
    return library_search.Doc(
        id=clip.id, title=clip.title, speaker=clip.speaker_name or "",
        topics=list(clip.topics or []), lists=list(lists), transcript=clip.transcript,
    )


@dataclass
class Page:
    total: int
    #: [(clip, "exact" | "close" | None)]; None when nothing was searched for.
    items: list
    lists: dict
    facets: dict
    #: {clip_id: (sum of stars, votes)}
    ratings: dict


SORTS = ("relevance", "newest", "title", "shortest", "longest")


def browse(db, clips_query, *, only_lists, q="", list_id=None, speaker=None, topic=None,
           sort="relevance", page=1, page_size=24) -> Page:
    """One page of `clips_query`, which is already limited to what the reader
    may see. `only_lists` are the lists the reader may know about.

    Facets count the whole scope, not the current filters, so choosing one
    does not make the others disappear.
    """
    clips = clips_query.order_by(LibraryClip.created_at.desc(), LibraryClip.id).limit(SCAN_CAP).all()
    lists = lists_of(db, [c.id for c in clips], only_lists)

    speakers, topics, in_list, spelling = Counter(), Counter(), Counter(), {}
    for c in clips:
        if c.speaker_name:
            speakers[c.speaker_name] += 1
        for t in c.topics or []:
            topics[spelling.setdefault(t.casefold(), t)] += 1
        for entry in lists.get(c.id, []):
            in_list[entry] += 1
    facets = {
        "speakers": [{"name": n, "count": k} for n, k in sorted(speakers.items(), key=lambda e: (-e[1], e[0]))],
        "topics": [{"name": n, "count": k} for n, k in sorted(topics.items(), key=lambda e: (-e[1], e[0]))][:40],
        "lists": [{"id": i, "name": n, "kind": kind, "count": k}
                  for (i, n, kind), k in sorted(in_list.items(), key=lambda e: e[0][1].casefold())],
    }

    if list_id is not None:
        clips = [c for c in clips if any(e[0] == list_id for e in lists.get(c.id, []))]
    if speaker:
        clips = [c for c in clips if c.speaker_name == speaker]
    if topic:
        clips = [c for c in clips if topic.casefold() in {t.casefold() for t in c.topics or []}]

    kinds: dict = {}
    if q.strip():
        matches = library_search.search(
            q, [search_doc(c, [e[1] for e in lists.get(c.id, [])]) for c in clips])
        by_id = {c.id: c for c in clips}
        clips = [by_id[m.id] for m in matches]
        kinds = {m.id: m.kind for m in matches}

    ratings = ratings_of(db, [c.id for c in clips])
    if sort == "relevance":
        # Among what fits, the better rated first; ties keep the search's order.
        clips.sort(key=lambda c: _score(ratings.get(c.id)), reverse=True)
    elif sort == "title":
        clips.sort(key=lambda c: c.title.casefold())
    elif sort in ("shortest", "longest"):
        clips.sort(key=lambda c: c.out_ms - c.in_ms, reverse=sort == "longest")
    elif sort == "newest":
        clips.sort(key=lambda c: c.created_at, reverse=True)
    if kinds:  # whatever the order, a real match is never below a near one
        clips.sort(key=lambda c: kinds[c.id] != "exact")

    start = (page - 1) * page_size
    return Page(total=len(clips), items=[(c, kinds.get(c.id)) for c in clips[start:start + page_size]],
                lists=lists, facets=facets, ratings=ratings)


# ── Saving ─────────────────────────────────────────────────────────────────


def clip_prefix(clip: LibraryClip) -> str:
    return f"{LIBRARY_PREFIX}{clip.project_id}/{clip.id}/"


def saved_range(start_ms: int, end_ms: int, extra_ms: int, duration_ms: Optional[int]) -> tuple:
    """(source_start, source_end, in, out): the clip plus its trimming room,
    kept inside the file and under the export length limit."""
    snippet_export.check_range(start_ms, end_ms, duration_ms)
    room = min(max(0, extra_ms), (snippet_export.EXPORT_MAX_MS - (end_ms - start_ms)) // 2)
    source_start = max(0, start_ms - room)
    source_end = end_ms + room
    if duration_ms is not None:
        source_end = min(source_end, duration_ms)
    return source_start, source_end, start_ms - source_start, end_ms - source_start


def spoken_words(db, media_file_id, start_ms: int, end_ms: int) -> str:
    """What is said inside the range: only words that lie within it, so the
    saved text never says more than the saved file does."""
    segments = (
        TranscriptSegment.visible(db)
        .filter(TranscriptSegment.media_file_id == media_file_id,
                TranscriptSegment.start_ms < end_ms, TranscriptSegment.end_ms > start_ms)
        .order_by(TranscriptSegment.start_ms, TranscriptSegment.track_index)
        .all()
    )
    if not segments:
        return ""
    by_segment: dict = {}
    for w in (
        TranscriptWord.visible(db)
        .filter(TranscriptWord.segment_id.in_([s.id for s in segments]),
                TranscriptWord.start_ms >= start_ms, TranscriptWord.end_ms <= end_ms)
        .order_by(TranscriptWord.segment_id, TranscriptWord.idx)
        .all()
    ):
        by_segment.setdefault(w.segment_id, []).append({"word": w.word})
    return " ".join(t for t in (join_words(by_segment.get(s.id, [])) for s in segments) if t)


def speaking_tracks(db, media_file_id, start_ms: int, end_ms: int) -> list:
    """Audio tracks somebody speaks on in the range; [0] when unknown."""
    rows = (
        db.query(TranscriptSegment.track_index)
        .filter(TranscriptSegment.media_file_id == media_file_id,
                TranscriptSegment.start_ms < end_ms, TranscriptSegment.end_ms > start_ms)
        .distinct()
        .all()
    )
    return sorted(r[0] for r in rows) or [0]


def speaker_name(db, speaker_id) -> Optional[str]:
    if speaker_id is None:
        return None
    return db.query(SnippetSpeaker.name).filter(SnippetSpeaker.id == speaker_id).scalar()


# ── The green tick ──────────────────────────────────────────────────────────


def _same_cut(clip: LibraryClip, snippet) -> bool:
    start = clip.source_start_ms
    return (start + clip.in_ms, start + clip.out_ms) == (snippet.start_ms, snippet.end_ms)


def sync_ticked(db, snippet_id, user_id=None, changed=()) -> list:
    """Put a ticked (approved) SocialSnippet clip into the library. Commits.

    The library is an archive: nothing here ever takes a copy out again. A
    ticked clip gets one copy that stands for it; a trim, title or topics
    saved while it is still ticked (`changed`) are copied over. Returns the
    copies that now need rendering.
    """
    from .sync_role import is_satellite

    # Locked, so a tick and the sweep cannot both make the first copy.
    snippet = Snippet.visible(db).filter(Snippet.id == snippet_id).with_for_update(of=Snippet).first()
    if snippet is None or snippet.status != SnippetStatus.approved or is_satellite(db):
        db.rollback()
        return []
    copies = db.query(LibraryClip).filter(LibraryClip.snippet_id == snippet.id).all()
    now = datetime.now(timezone.utc)
    media_file = db.query(MediaFile).filter(MediaFile.id == snippet.media_file_id).first()
    asset = (
        db.query(Asset).join(AssetVersion, AssetVersion.asset_id == Asset.id)
        .filter(AssetVersion.id == media_file.version_id).first()
    ) if media_file else None
    if asset is None or media_file.file_type == FileType.audio:
        db.commit()
        return []
    follower = next((c for c in copies if c.follows_clip), None)
    if follower is None:
        follower = next((c for c in copies if _same_cut(c, snippet)), None)
        if follower is not None:
            follower.follows_clip = True

    render = []
    if follower is None or not _same_cut(follower, snippet):
        duration = media_file.duration_seconds
        try:
            # No trimming room: a client sees exactly what was ticked.
            start, end, in_ms, out_ms = saved_range(
                snippet.start_ms, snippet.end_ms, 0,
                int(duration * 1000) if duration is not None else None)
        except snippet_export.ExportError:
            db.commit()
            return []
        words = spoken_words(db, media_file.id, start, end)
        if follower is None:
            follower = LibraryClip(
                id=uuid.uuid4(), project_id=asset.project_id, snippet_id=snippet.id,
                title=(snippet.title or words[:80].strip() or "Untitled clip"),
                topics=list(snippet.topics or []), created_by=user_id, follows_clip=True,
                speaker_name=speaker_name(db, snippet.speaker_id),
                source_name=(asset.name or "")[:255],
            )
            db.add(follower)
        else:
            # Cuts made from the old file no longer match; they are made again.
            db.query(LibraryDownload).filter(LibraryDownload.clip_id == follower.id).delete(
                synchronize_session=False)
        follower.media_file_id = media_file.id
        follower.source_start_ms, follower.source_end_ms = start, end
        follower.in_ms, follower.out_ms = in_ms, out_ms
        follower.transcript, follower.status, follower.error = words, "rendering", None
        follower.updated_at = now
        render.append(follower)
    if "title" in changed and snippet.title:
        follower.title = snippet.title
    if "topics" in changed:
        follower.topics = list(snippet.topics or [])
    db.commit()
    return render


def unsynced_ticks(db) -> list:
    """Ids of ticked clips with no copy following them yet (ticked before the
    tick saved to the library, or a sync that failed)."""
    followed = select(LibraryClip.snippet_id).where(
        LibraryClip.follows_clip.is_(True), LibraryClip.snippet_id.isnot(None))
    rows = (
        Snippet.visible(db)
        .join(MediaFile, MediaFile.id == Snippet.media_file_id)
        .filter(Snippet.status == SnippetStatus.approved, MediaFile.file_type != FileType.audio,
                Snippet.id.notin_(followed))
        .with_entities(Snippet.id)
        .order_by(Snippet.created_at)
        .all()
    )
    return [r[0] for r in rows]


# ── ffmpeg ─────────────────────────────────────────────────────────────────


def master_command(video_url: str, audio_url: str, tracks, start_ms: int, end_ms: int,
                   output_path: str) -> list:
    """The copy of the range that the library keeps, in the source's shape.

    Two inputs because the picture may come from the 1080p proxy, which has
    one audio track, while the voices are on the original's. Every track
    somebody speaks on is mixed; a plain first-track export would leave out
    whoever wears the second microphone.
    """
    seek = ["-ss", f"{start_ms / 1000:.3f}"]
    length = ["-t", f"{(end_ms - start_ms) / 1000:.3f}"]
    cmd = ["ffmpeg", "-hide_banner", "-nostdin", "-y", *seek, *length, "-i", video_url,
           *seek, *length, "-i", audio_url, "-map", "0:v:0"]
    if len(tracks) > 1:
        inputs = "".join(f"[1:a:{t}]" for t in tracks)
        cmd += ["-filter_complex",
                f"{inputs}amix=inputs={len(tracks)}:normalize=0,alimiter=limit=0.95[mix]",
                "-map", "[mix]"]
    else:
        cmd += ["-map", f"1:a:{tracks[0]}?"]
    return [*cmd, "-vf", "scale='trunc(iw*sar/2)*2':'trunc(ih/2)*2',setsar=1",
            *snippet_export.VIDEO_ARGS, *snippet_export.AUDIO_ARGS,
            "-movflags", "+faststart", "-progress", "pipe:1", "-nostats", "-loglevel", "error",
            output_path]


def cut_command(input_url: str, start_ms: int, end_ms: int, aspect: str, output_path: str) -> list:
    """A download: part of a saved clip, reframed when asked."""
    cmd = snippet_export.ffmpeg_command(
        input_url, start_ms, end_ms, "16:9" if aspect == "original" else aspect,
        snippet_export.DEFAULT_FRAMING, output_path,
    )
    if aspect == "original":
        at = cmd.index("-vf")
        del cmd[at:at + 2]
    return cmd


# ── Downloads ──────────────────────────────────────────────────────────────


def check_cut(clip: LibraryClip, start_ms: int, end_ms: int, aspect: str) -> None:
    if aspect not in ASPECTS:
        raise LibraryError(f"aspect must be one of {', '.join(ASPECTS)}.")
    if clip.status != "ready":
        raise LibraryError("This clip is not ready yet.")
    try:
        snippet_export.check_range(start_ms, end_ms, clip.length_ms)
    except snippet_export.ExportError as exc:
        raise LibraryError(str(exc)) from None


def is_whole_file(clip: LibraryClip, start_ms: int, end_ms: int, aspect: str) -> bool:
    """The saved file already is this download; nothing to render."""
    return aspect == "original" and start_ms == 0 and end_ms == clip.length_ms


def request_download(db, clip: LibraryClip, start_ms: int, end_ms: int, aspect: str,
                     link_id=None) -> tuple:
    """(row, needs_render). Commits. The caller queues the render."""
    from sqlalchemy.exc import IntegrityError

    def find():
        return (
            db.query(LibraryDownload)
            .filter(LibraryDownload.clip_id == clip.id, LibraryDownload.start_ms == start_ms,
                    LibraryDownload.end_ms == end_ms, LibraryDownload.aspect == aspect)
            .first()
        )

    row = find()
    if row is not None:
        busy = row.status in ("queued", "running") and not snippet_export.is_stale(row.updated_at)
        if row.status == "done" or busy:
            row.updated_at = datetime.now(timezone.utc) if row.status == "done" else row.updated_at
            db.commit()
            return row, False
        row.status, row.progress, row.error, row.s3_key = "queued", 0.0, None, None
        row.link_id, row.updated_at = link_id, datetime.now(timezone.utc)
    else:
        row = LibraryDownload(clip_id=clip.id, link_id=link_id, start_ms=start_ms, end_ms=end_ms,
                              aspect=aspect, status="queued", progress=0.0)
        db.add(row)
    try:
        db.commit()
    except IntegrityError:
        # The same cut asked for twice at once: the other row is the download.
        db.rollback()
        row = find()
        if row is None:
            raise
        return row, False
    return row, True


def renders_in_flight(db, link_id) -> int:
    return (
        db.query(LibraryDownload)
        .filter(LibraryDownload.link_id == link_id,
                LibraryDownload.status.in_(("queued", "running")),
                LibraryDownload.updated_at > datetime.now(timezone.utc) - snippet_export.EXPORT_STALE_AFTER)
        .count()
    )


def download_name(clip: LibraryClip, aspect: str) -> str:
    stem = snippet_export.title_stem(clip.title) or "clip"
    return f"{stem}.mp4" if aspect == "original" else f"{stem}_{aspect.replace(':', 'x')}.mp4"


# ── Client links ───────────────────────────────────────────────────────────

_TOKEN = re.compile(r"^[A-Za-z0-9_\-]{20,64}$")

SESSION_TYPE = "library_session"
MEDIA_TYPE = "library_media"


def new_token() -> str:
    return secrets.token_urlsafe(32)


def find_link(db, token: str) -> Optional[LibraryLink]:
    """The link, or None for every reason it might not work: unknown, off,
    expired, ownerless, its creator deactivated or deleted, or this server is a
    satellite. The caller answers all of them the same way, before any password
    is asked for."""
    from .sync_role import is_satellite

    if not _TOKEN.match(token or ""):
        return None
    link = db.query(LibraryLink).filter(LibraryLink.token == token).first()
    if link is None or not link.is_enabled or link.created_by is None:
        return None
    if link.expires_at is not None:
        expires = link.expires_at
        if expires.tzinfo is None:
            expires = expires.replace(tzinfo=timezone.utc)
        if expires <= datetime.now(timezone.utc):
            return None
    creator = (
        db.query(User.id)
        .filter(User.id == link.created_by, User.deleted_at.is_(None),
                User.status != UserStatus.deactivated)
        .first()
    )
    if creator is None:
        return None
    return None if is_satellite(db) else link


def _sign(token_type: str, link: LibraryLink, hours: int, **claims) -> str:
    # `type` keeps these apart from every other token this server signs:
    # login accepts only "access"/"refresh", the media proxy only sub "hls".
    return jwt.encode(
        {"type": token_type, "link": str(link.id), "ver": link.session_version,
         "exp": datetime.now(timezone.utc) + timedelta(hours=hours), **claims},
        settings.jwt_secret, algorithm=settings.jwt_algorithm,
    )


def _claims(token_type: str, link: LibraryLink, token: Optional[str]) -> Optional[dict]:
    try:
        claims = jwt.decode(token or "", settings.jwt_secret, algorithms=[settings.jwt_algorithm])
    except InvalidTokenError:
        return None
    if (claims.get("type") != token_type or claims.get("link") != str(link.id)
            or claims.get("ver") != link.session_version):
        return None
    return claims


def new_session(link: LibraryLink) -> str:
    return _sign(SESSION_TYPE, link, SESSION_HOURS)


def session_is_valid(link: LibraryLink, token: Optional[str]) -> bool:
    return _claims(SESSION_TYPE, link, token) is not None


def media_token(link: LibraryLink, kind: str, object_id) -> str:
    """For a URL a <video> or a download opens, which cannot send a header.
    Names one object, and is worthless once the link stops working."""
    return _sign(MEDIA_TYPE, link, MEDIA_HOURS, kind=kind, id=str(object_id))


def media_token_is_valid(link: LibraryLink, token: Optional[str], kind: str, object_id) -> bool:
    claims = _claims(MEDIA_TYPE, link, token)
    return claims is not None and claims.get("kind") == kind and claims.get("id") == str(object_id)


_PREFIX = re.compile(r"^" + re.escape(LIBRARY_PREFIX) + r"[0-9a-f-]{36}/[0-9a-f-]{36}/$")


def is_clip_prefix(prefix: str) -> bool:
    """Exactly one saved clip's folder: the only thing deletion may clear."""
    if not _PREFIX.match(prefix or ""):
        return False
    try:
        return all(uuid.UUID(part) for part in prefix[len(LIBRARY_PREFIX):].strip("/").split("/"))
    except ValueError:
        return False
