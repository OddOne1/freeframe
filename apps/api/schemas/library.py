"""Request and response bodies of the clip library (docs/clip-library.md).

The client classes are written out rather than derived from the team's: a
field added for the team must not reach a client by inheritance.
"""
import uuid
from datetime import datetime
from typing import Annotated, Literal, Optional

from pydantic import BaseModel, Field, StringConstraints

from ..services.library import EXTRA_MAX_MS, PASSWORD_MIN

ListKind = Literal["person", "event", "topic", "collection"]
Aspect = Literal["original", "9:16", "16:9"]
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
#: bcrypt reads 72 bytes; a longer password would be silently cut.
Password = Annotated[str, StringConstraints(min_length=PASSWORD_MIN, max_length=72)]


class ListIn(BaseModel):
    project_id: uuid.UUID
    name: Name
    kind: ListKind = "collection"


class ListPatch(BaseModel):
    name: Optional[Name] = None
    kind: Optional[ListKind] = None


class ListOut(BaseModel):
    id: uuid.UUID
    name: str
    kind: str
    clip_count: int
    #: A working client link shows this list.
    shared: bool
    can_manage: bool


class ListRef(BaseModel):
    id: uuid.UUID
    name: str
    kind: str


class SaveIn(BaseModel):
    #: A SocialSnippet clip id, or "moment:{media_file_id}:{start_ms}".
    source_id: str = Field(max_length=120)
    start_ms: Optional[int] = Field(default=None, ge=0)
    end_ms: Optional[int] = Field(default=None, ge=1)
    title: Optional[str] = Field(default=None, max_length=255)
    list_ids: list[uuid.UUID] = Field(default_factory=list, max_length=50)
    #: Extra material kept either side, so the clip can be trimmed outwards.
    extra_ms: int = Field(default=0, ge=0, le=EXTRA_MAX_MS)


class ClipPatch(BaseModel):
    title: Optional[str] = Field(default=None, max_length=255)
    topics: Optional[list[str]] = Field(default=None, max_length=20)
    in_ms: Optional[int] = Field(default=None, ge=0)
    out_ms: Optional[int] = Field(default=None, ge=1)
    list_ids: Optional[list[uuid.UUID]] = Field(default=None, max_length=50)


class CutIn(BaseModel):
    start_ms: int = Field(ge=0)
    end_ms: int = Field(ge=1)
    aspect: Aspect = "original"


class CutOut(BaseModel):
    #: None when the saved file already is the download.
    id: Optional[uuid.UUID] = None
    status: str
    progress: float
    download_url: Optional[str] = None
    error: Optional[str] = None


class RateIn(BaseModel):
    #: 0 takes the vote back.
    stars: int = Field(ge=0, le=5)


class ClientRateIn(RateIn):
    name: str = Field(min_length=1, max_length=80)


class RatingOut(BaseModel):
    rating: Optional[float] = None
    votes: int = 0
    my_stars: Optional[int] = None


class ClipOut(BaseModel):
    id: uuid.UUID
    project_id: uuid.UUID
    project_name: str
    title: str
    speaker: Optional[str]
    topics: list[str]
    transcript: str
    source_name: str
    source_available: bool
    status: str
    error: Optional[str]
    length_ms: int
    in_ms: int
    out_ms: int
    lists: list[ListRef]
    match: Optional[Literal["exact", "close"]]
    can_edit: bool
    rating: Optional[float] = None
    votes: int = 0
    my_stars: Optional[int] = None
    stream_url: Optional[str]
    thumbnail_url: Optional[str]
    created_at: datetime


class NameCount(BaseModel):
    name: str
    count: int


class ListCount(ListRef):
    count: int


class Facets(BaseModel):
    speakers: list[NameCount]
    topics: list[NameCount]
    lists: list[ListCount]


class ClipsOut(BaseModel):
    total: int
    page: int
    page_size: int
    items: list[ClipOut]
    facets: Facets


class LinkIn(BaseModel):
    project_id: uuid.UUID
    name: Name
    password: Password
    list_ids: list[uuid.UUID] = Field(min_length=1, max_length=50)
    expires_at: Optional[datetime] = None
    allow_download: bool = True
    allow_trim: bool = True


class LinkPatch(BaseModel):
    name: Optional[Name] = None
    password: Optional[Password] = None
    list_ids: Optional[list[uuid.UUID]] = Field(default=None, min_length=1, max_length=50)
    expires_at: Optional[datetime] = None
    is_enabled: Optional[bool] = None
    allow_download: Optional[bool] = None
    allow_trim: Optional[bool] = None


class LinkOut(BaseModel):
    id: uuid.UUID
    token: str
    name: str
    is_enabled: bool
    expires_at: Optional[datetime]
    allow_download: bool
    allow_trim: bool
    lists: list[ListRef]
    #: What a client sees right now.
    clip_count: int
    created_at: datetime
    last_opened_at: Optional[datetime]


class ActivityOut(BaseModel):
    action: str
    clip_title: Optional[str]
    detail: Optional[dict]
    created_at: datetime


# ── What a client gets ─────────────────────────────────────────────────────


class UnlockIn(BaseModel):
    password: str = Field(max_length=200)


class UnlockOut(BaseModel):
    session: str


class ClientInfo(BaseModel):
    name: str
    allow_download: bool
    allow_trim: bool


class ClientClip(BaseModel):
    id: uuid.UUID
    title: str
    speaker: Optional[str]
    topics: list[str]
    transcript: str
    length_ms: int
    in_ms: int
    out_ms: int
    lists: list[ListRef]
    match: Optional[Literal["exact", "close"]]
    stream_url: str
    thumbnail_url: Optional[str]
    rating: Optional[float] = None
    votes: int = 0
    my_stars: Optional[int] = None


class ClientClipsOut(BaseModel):
    total: int
    page: int
    page_size: int
    items: list[ClientClip]
    facets: Facets
