"""The clip library: saved clips, the lists they are in, and client links.

Design and security notes: docs/clip-library.md.

A saved clip is a COPY. Saving one renders the chosen range into a file of
its own (`library/{project_id}/{clip_id}/`, a prefix purge never lists) and
copies the words next to it. From then on the SocialSnippet clip it came from
and the library clip do not affect each other, and nothing a client does can
reach the team's clips: the client routes have no path to `snippets` at all.

Every project has a library of its own: clips, lists and client links all carry
`project_id`, members of that project may see them, and nothing crosses over.
The FKs to the source are ON DELETE SET NULL, so a saved clip outlives its
source, as an export does (models/snippet_export.py).
"""

import uuid
from datetime import datetime
from typing import Optional

from sqlalchemy import (
    JSON, BigInteger, Boolean, CheckConstraint, DateTime, Float, ForeignKey, Index,
    Integer, String, Text, UniqueConstraint, func,
)
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column

try:
    from ..database import Base
    from .snippet import _TopicsType
except ImportError:  # pragma: no cover - alembic's import path
    from database import Base
    from models.snippet import _TopicsType

#: Every object the library owns lives under this prefix and nothing else does.
LIBRARY_PREFIX = "library/"

LIST_KINDS = ("person", "event", "topic", "collection")
CLIP_STATUSES = ("rendering", "ready", "failed")
DOWNLOAD_STATUSES = ("queued", "running", "done", "failed")


def _in(column: str, values) -> str:
    return "{} IN ({})".format(column, ", ".join("'%s'" % v for v in values))


def _pk():
    return mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)


def _fk(target: str, ondelete: str, **kw):
    kw.setdefault("nullable", ondelete == "SET NULL")
    return mapped_column(UUID(as_uuid=True), ForeignKey(target, ondelete=ondelete), **kw)


def _now(**kw):
    return mapped_column(DateTime(timezone=True), nullable=False, server_default=func.now(), **kw)


class LibraryList(Base):
    """A named list: an athlete, an event, a topic, or any collection."""

    __tablename__ = "library_lists"

    id: Mapped[uuid.UUID] = _pk()
    project_id: Mapped[uuid.UUID] = _fk("projects.id", "CASCADE", index=True)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    kind: Mapped[str] = mapped_column(
        String(16), nullable=False, default="collection", server_default="collection"
    )
    created_by: Mapped[Optional[uuid.UUID]] = _fk("users.id", "SET NULL", index=True)
    created_at: Mapped[datetime] = _now()

    __table_args__ = (CheckConstraint(_in("kind", LIST_KINDS), name="ck_library_lists_kind"),)


class LibraryClip(Base):
    __tablename__ = "library_clips"

    id: Mapped[uuid.UUID] = _pk()
    project_id: Mapped[uuid.UUID] = _fk("projects.id", "CASCADE", index=True)
    snippet_id: Mapped[Optional[uuid.UUID]] = _fk("snippets.id", "SET NULL", index=True)
    media_file_id: Mapped[Optional[uuid.UUID]] = _fk("media_files.id", "SET NULL", index=True)
    #: The range of the SOURCE file that was copied.
    source_start_ms: Mapped[int] = mapped_column(Integer, nullable=False)
    source_end_ms: Mapped[int] = mapped_column(Integer, nullable=False)
    #: The team's cut, relative to the start of the copied file.
    in_ms: Mapped[int] = mapped_column(Integer, nullable=False)
    out_ms: Mapped[int] = mapped_column(Integer, nullable=False)
    title: Mapped[str] = mapped_column(String(255), nullable=False)
    topics: Mapped[list[str]] = mapped_column(
        _TopicsType, nullable=False, default=list, server_default="{}"
    )
    speaker_name: Mapped[Optional[str]] = mapped_column(String(255), nullable=True)
    #: The words spoken inside the copied range, and only those.
    transcript: Mapped[str] = mapped_column(Text, nullable=False, default="", server_default="")
    #: The source file's name when it was saved. For the team; never sent to a client.
    source_name: Mapped[str] = mapped_column(String(255), nullable=False)
    status: Mapped[str] = mapped_column(
        String(16), nullable=False, default="rendering", server_default="rendering"
    )
    error: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    s3_key: Mapped[Optional[str]] = mapped_column(String(1000), nullable=True)
    thumb_key: Mapped[Optional[str]] = mapped_column(String(1000), nullable=True)
    size_bytes: Mapped[Optional[int]] = mapped_column(BigInteger, nullable=True)
    created_by: Mapped[Optional[uuid.UUID]] = _fk("users.id", "SET NULL")
    created_at: Mapped[datetime] = _now()
    updated_at: Mapped[datetime] = _now(onupdate=func.now())
    #: This copy was made by the clip's green tick. While the clip stays ticked
    #: it has moved here: the SocialSnippet clip lists leave it out.
    follows_clip: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default="false"
    )

    __table_args__ = (
        CheckConstraint(_in("status", CLIP_STATUSES), name="ck_library_clips_status"),
        CheckConstraint(
            "source_start_ms >= 0 AND source_end_ms > source_start_ms",
            name="ck_library_clips_source_range",
        ),
        CheckConstraint(
            "in_ms >= 0 AND out_ms > in_ms AND out_ms <= source_end_ms - source_start_ms",
            name="ck_library_clips_cut",
        ),
    )

    @property
    def length_ms(self) -> int:
        """The whole copied file."""
        return self.source_end_ms - self.source_start_ms


class LibraryListClip(Base):
    __tablename__ = "library_list_clips"

    list_id: Mapped[uuid.UUID] = _fk("library_lists.id", "CASCADE", primary_key=True)
    clip_id: Mapped[uuid.UUID] = _fk("library_clips.id", "CASCADE", primary_key=True, index=True)
    added_by: Mapped[Optional[uuid.UUID]] = _fk("users.id", "SET NULL")
    added_at: Mapped[datetime] = _now()


class LibraryLink(Base):
    """A password-protected client link to lists of one project.

    What it shows is worked out on every request: ready clips of its lists, as
    long as its creator may still share from the project. So it can never show
    more than its creator could, and with the creator's account gone it stops
    working.
    """

    __tablename__ = "library_links"

    id: Mapped[uuid.UUID] = _pk()
    project_id: Mapped[uuid.UUID] = _fk("projects.id", "CASCADE", index=True)
    token: Mapped[str] = mapped_column(String(64), nullable=False, unique=True)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    password_hash: Mapped[str] = mapped_column(String(255), nullable=False)
    #: Part of every session and media token; raising it ends all of them.
    session_version: Mapped[int] = mapped_column(
        Integer, nullable=False, default=1, server_default="1"
    )
    is_enabled: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, server_default="true"
    )
    expires_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)
    allow_download: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, server_default="true"
    )
    allow_trim: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, server_default="true"
    )
    created_by: Mapped[Optional[uuid.UUID]] = _fk("users.id", "SET NULL", index=True)
    created_at: Mapped[datetime] = _now()
    last_opened_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)


class LibraryLinkList(Base):
    __tablename__ = "library_link_lists"

    link_id: Mapped[uuid.UUID] = _fk("library_links.id", "CASCADE", primary_key=True)
    list_id: Mapped[uuid.UUID] = _fk("library_lists.id", "CASCADE", primary_key=True, index=True)


class LibraryLinkActivity(Base):
    """What clients did with a link: opened it, downloaded a clip."""

    __tablename__ = "library_link_activity"

    id: Mapped[uuid.UUID] = _pk()
    link_id: Mapped[uuid.UUID] = _fk("library_links.id", "CASCADE")
    action: Mapped[str] = mapped_column(String(16), nullable=False)
    clip_id: Mapped[Optional[uuid.UUID]] = _fk("library_clips.id", "SET NULL")
    clip_title: Mapped[Optional[str]] = mapped_column(String(255), nullable=True)
    #: For a download: {start_ms, end_ms, aspect}.
    detail: Mapped[Optional[dict]] = mapped_column(JSON, nullable=True)
    created_at: Mapped[datetime] = _now()

    __table_args__ = (Index("ix_library_link_activity_link_created", "link_id", "created_at"),)


class LibraryDownload(Base):
    """One rendered cut of a saved clip, by the team or by a client.

    Same clip, range and shape = same row. This is where a client's trim
    lives; it never touches the clip. Swept after DOWNLOAD_KEEP
    (services/library.py).
    """

    __tablename__ = "library_downloads"

    id: Mapped[uuid.UUID] = _pk()
    clip_id: Mapped[uuid.UUID] = _fk("library_clips.id", "CASCADE")
    #: Who asked first, for the per-link limit on renders in flight.
    link_id: Mapped[Optional[uuid.UUID]] = _fk("library_links.id", "SET NULL", index=True)
    start_ms: Mapped[int] = mapped_column(Integer, nullable=False)
    end_ms: Mapped[int] = mapped_column(Integer, nullable=False)
    aspect: Mapped[str] = mapped_column(String(8), nullable=False)
    status: Mapped[str] = mapped_column(
        String(16), nullable=False, default="queued", server_default="queued"
    )
    progress: Mapped[float] = mapped_column(Float, nullable=False, default=0.0, server_default="0")
    s3_key: Mapped[Optional[str]] = mapped_column(String(1000), nullable=True)
    error: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = _now()
    updated_at: Mapped[datetime] = _now(onupdate=func.now(), index=True)

    __table_args__ = (
        UniqueConstraint("clip_id", "start_ms", "end_ms", "aspect", name="uq_library_downloads_cut"),
        CheckConstraint(_in("status", DOWNLOAD_STATUSES), name="ck_library_downloads_status"),
        CheckConstraint("start_ms >= 0 AND end_ms > start_ms", name="ck_library_downloads_times"),
    )


class LibraryRating(Base):
    """One person's stars for one saved clip: a team member's, or a client's
    under the name they typed on a link."""

    __tablename__ = "library_ratings"

    id: Mapped[uuid.UUID] = _pk()
    clip_id: Mapped[uuid.UUID] = _fk("library_clips.id", "CASCADE")
    #: "user:{id}" or "link:{link id}:{name, casefolded}": one vote each.
    voter_key: Mapped[str] = mapped_column(String(200), nullable=False)
    voter_name: Mapped[str] = mapped_column(String(255), nullable=False)
    #: The link it came through; NULL for the team, or once the link is deleted.
    link_id: Mapped[Optional[uuid.UUID]] = _fk("library_links.id", "SET NULL", index=True)
    stars: Mapped[int] = mapped_column(Integer, nullable=False)
    updated_at: Mapped[datetime] = _now(onupdate=func.now())

    __table_args__ = (
        UniqueConstraint("clip_id", "voter_key", name="uq_library_ratings_voter"),
        CheckConstraint("stars >= 1 AND stars <= 5", name="ck_library_ratings_stars"),
    )
