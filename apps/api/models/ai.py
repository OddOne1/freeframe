"""What the local AI remembers about transcripts (docs/local-ai.md).

Everything here is derived: it can be deleted at any time and the next
`ai_tick` (tasks/ai_tasks.py) builds it again from `transcript_segments`.

Vectors are plain bytes (little-endian float16, unit length), not a pgvector
column. Production runs `postgres:15-alpine`, which has no pgvector, and
moving a live database to a Debian-based image changes its collation library
under every existing text index. A project is a few thousand vectors of 1 KB,
which numpy compares in milliseconds.
"""
import uuid
from datetime import datetime
from typing import Optional

from sqlalchemy import (
    JSON, DateTime, ForeignKey, Index, Integer, LargeBinary, String, Text, func,
)
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column

try:
    from ..database import Base
    from .snippet import AssetBound
except ImportError:  # pragma: no cover - alembic's import path
    from database import Base
    from models.snippet import AssetBound


class TranscriptChunk(AssetBound, Base):
    """10 to 30 seconds of one voice on one track, with its vector."""

    __tablename__ = "transcript_chunks"

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    media_file_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("media_files.id", ondelete="CASCADE"), nullable=False
    )
    track_index: Mapped[int] = mapped_column(Integer, nullable=False)
    start_ms: Mapped[int] = mapped_column(Integer, nullable=False)
    end_ms: Mapped[int] = mapped_column(Integer, nullable=False)
    text: Mapped[str] = mapped_column(Text, nullable=False)
    #: `ai_search.vector_space()`: vectors of two models never compare.
    model: Mapped[str] = mapped_column(String(128), nullable=False)
    vector: Mapped[bytes] = mapped_column(LargeBinary, nullable=False)

    __table_args__ = (
        Index("ix_transcript_chunks_media_file_id_start_ms", "media_file_id", "start_ms"),
    )

    @classmethod
    def _media_file_path(cls):
        return (cls.media_file_id,)


class TranscriptAiState(AssetBound, Base):
    """How far the AI has got with one file. No row = nothing done yet.

    A signature says what the stored result was made from. When the current
    one differs (new transcript, other model, changed clip directions) the
    work is done again, whoever wrote the transcript and without a hook in
    the code that did.
    """

    __tablename__ = "transcript_ai_states"

    media_file_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("media_files.id", ondelete="CASCADE"), primary_key=True
    )
    index_signature: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
    judge_signature: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
    #: {sha256 of model + directions + clip text: the model's answer}. Lets a
    #: judging run stop and resume, and makes a re-run after naming a
    #: speaker free.
    judgments: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict, server_default="{}")
    error: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    #: Judging failures in a row; the file is retried later and later.
    failures: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    retry_after: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)
    #: The same for indexing, apart so that one kind of work succeeding does
    #: not reset the other's wait.
    index_error: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    index_failures: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default="0")
    index_retry_after: Mapped[Optional[datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now()
    )

    @classmethod
    def _media_file_path(cls):
        return (cls.media_file_id,)


class AiTextVector(Base):
    """Vector cache for `ai_search.rank_texts`, keyed by a hash of the text.

    Holds no text and belongs to no asset. `sweep` drops rows by age; a
    dropped one is simply computed again.
    """

    __tablename__ = "ai_text_vectors"

    text_hash: Mapped[str] = mapped_column(String(64), primary_key=True)
    vector: Mapped[bytes] = mapped_column(LargeBinary, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now(), index=True
    )
