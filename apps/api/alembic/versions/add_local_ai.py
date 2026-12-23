"""Local AI: transcript vectors, per-file AI state, clip directions.

Three new tables that hold only derived data, two project settings (AI
picking is off until an owner turns it on) and the AI's one-line reason on a
clip. Vectors are bytea: see models/ai.py for why this is not pgvector.

Revision ID: add_local_ai
Revises: add_transcript_voices
"""

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision = "add_local_ai"
# Re-point this if another migration merges first: `alembic heads` must
# print exactly one head.
down_revision = "add_transcript_voices"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "transcript_chunks",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        sa.Column("media_file_id", postgresql.UUID(as_uuid=True),
                  sa.ForeignKey("media_files.id", ondelete="CASCADE"), nullable=False),
        sa.Column("track_index", sa.Integer(), nullable=False),
        sa.Column("start_ms", sa.Integer(), nullable=False),
        sa.Column("end_ms", sa.Integer(), nullable=False),
        sa.Column("text", sa.Text(), nullable=False),
        sa.Column("model", sa.String(128), nullable=False),
        sa.Column("vector", sa.LargeBinary(), nullable=False),
    )
    op.create_index("ix_transcript_chunks_media_file_id_start_ms", "transcript_chunks",
                    ["media_file_id", "start_ms"])
    op.create_table(
        "transcript_ai_states",
        sa.Column("media_file_id", postgresql.UUID(as_uuid=True),
                  sa.ForeignKey("media_files.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("index_signature", sa.String(64), nullable=True),
        sa.Column("judge_signature", sa.String(64), nullable=True),
        sa.Column("judgments", sa.JSON(), nullable=False, server_default="{}"),
        sa.Column("error", sa.Text(), nullable=True),
        sa.Column("failures", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("retry_after", sa.DateTime(timezone=True), nullable=True),
        sa.Column("index_error", sa.Text(), nullable=True),
        sa.Column("index_failures", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("index_retry_after", sa.DateTime(timezone=True), nullable=True),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False,
                  server_default=sa.func.now()),
    )
    op.create_table(
        "ai_text_vectors",
        sa.Column("text_hash", sa.String(64), primary_key=True),
        sa.Column("vector", sa.LargeBinary(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False,
                  server_default=sa.func.now()),
    )
    op.create_index("ix_ai_text_vectors_created_at", "ai_text_vectors", ["created_at"])
    op.add_column("snippet_project_settings",
                  sa.Column("ai_judge", sa.Boolean(), nullable=False, server_default="false"))
    op.add_column("snippet_project_settings", sa.Column("clip_directions", sa.Text(), nullable=True))
    op.add_column("snippets", sa.Column("reason", sa.Text(), nullable=True))


def downgrade() -> None:
    op.drop_column("snippets", "reason")
    op.drop_column("snippet_project_settings", "clip_directions")
    op.drop_column("snippet_project_settings", "ai_judge")
    op.drop_table("ai_text_vectors")
    op.drop_table("transcript_ai_states")
    op.drop_table("transcript_chunks")
