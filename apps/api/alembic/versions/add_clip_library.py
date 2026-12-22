"""The clip library: saved clips, lists, client links and their downloads.

Seven new tables (models/library.py, docs/clip-library.md). Nothing existing
is altered or backfilled.

FKs to the source (`snippets`, `media_files`) are SET NULL: a saved clip has
its own file and outlives them, so the permanent purge keeps working and
leaves saved clips alone. `users` FKs are SET NULL, matching
user_hard_delete_fk_policy.

Downgrading drops the tables; objects under `library/` are not touched.

Revision ID: add_clip_library
Revises: add_project_invites
"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision = "add_clip_library"
# Re-point this if another migration lands first: `alembic heads` must print
# exactly one head.
down_revision = "add_project_invites"
branch_labels = None
depends_on = None

UUID = postgresql.UUID(as_uuid=True)


def _id():
    return sa.Column("id", UUID, primary_key=True)


def _fk(name, target, ondelete, **kw):
    kw.setdefault("nullable", ondelete == "SET NULL")
    return sa.Column(name, UUID, sa.ForeignKey(target, ondelete=ondelete), **kw)


def _ts(name):
    return sa.Column(name, sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now())


def upgrade() -> None:
    op.create_table(
        "library_lists",
        _id(),
        _fk("project_id", "projects.id", "CASCADE"),
        sa.Column("name", sa.String(120), nullable=False),
        sa.Column("kind", sa.String(16), nullable=False, server_default="collection"),
        _fk("created_by", "users.id", "SET NULL"),
        _ts("created_at"),
        sa.CheckConstraint(
            "kind IN ('person', 'event', 'topic', 'collection')", name="ck_library_lists_kind"
        ),
    )
    op.create_index("ix_library_lists_project_id", "library_lists", ["project_id"])
    op.create_index("ix_library_lists_created_by", "library_lists", ["created_by"])

    op.create_table(
        "library_clips",
        _id(),
        _fk("project_id", "projects.id", "CASCADE"),
        _fk("snippet_id", "snippets.id", "SET NULL"),
        _fk("media_file_id", "media_files.id", "SET NULL"),
        sa.Column("source_start_ms", sa.Integer(), nullable=False),
        sa.Column("source_end_ms", sa.Integer(), nullable=False),
        sa.Column("in_ms", sa.Integer(), nullable=False),
        sa.Column("out_ms", sa.Integer(), nullable=False),
        sa.Column("title", sa.String(255), nullable=False),
        sa.Column("topics", postgresql.ARRAY(sa.Text()), nullable=False, server_default="{}"),
        sa.Column("speaker_name", sa.String(255), nullable=True),
        sa.Column("transcript", sa.Text(), nullable=False, server_default=""),
        sa.Column("source_name", sa.String(255), nullable=False),
        sa.Column("status", sa.String(16), nullable=False, server_default="rendering"),
        sa.Column("error", sa.Text(), nullable=True),
        sa.Column("s3_key", sa.String(1000), nullable=True),
        sa.Column("thumb_key", sa.String(1000), nullable=True),
        sa.Column("size_bytes", sa.BigInteger(), nullable=True),
        _fk("created_by", "users.id", "SET NULL"),
        _ts("created_at"),
        _ts("updated_at"),
        sa.CheckConstraint(
            "status IN ('rendering', 'ready', 'failed')", name="ck_library_clips_status"
        ),
        sa.CheckConstraint(
            "source_start_ms >= 0 AND source_end_ms > source_start_ms",
            name="ck_library_clips_source_range",
        ),
        sa.CheckConstraint(
            "in_ms >= 0 AND out_ms > in_ms AND out_ms <= source_end_ms - source_start_ms",
            name="ck_library_clips_cut",
        ),
    )
    for column in ("project_id", "snippet_id", "media_file_id"):
        op.create_index(f"ix_library_clips_{column}", "library_clips", [column])

    op.create_table(
        "library_list_clips",
        _fk("list_id", "library_lists.id", "CASCADE", primary_key=True),
        _fk("clip_id", "library_clips.id", "CASCADE", primary_key=True),
        _fk("added_by", "users.id", "SET NULL"),
        _ts("added_at"),
    )
    op.create_index("ix_library_list_clips_clip_id", "library_list_clips", ["clip_id"])

    op.create_table(
        "library_links",
        _id(),
        _fk("project_id", "projects.id", "CASCADE"),
        sa.Column("token", sa.String(64), nullable=False, unique=True),
        sa.Column("name", sa.String(120), nullable=False),
        sa.Column("password_hash", sa.String(255), nullable=False),
        sa.Column("session_version", sa.Integer(), nullable=False, server_default="1"),
        sa.Column("is_enabled", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("allow_download", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        sa.Column("allow_trim", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        _fk("created_by", "users.id", "SET NULL"),
        _ts("created_at"),
        sa.Column("last_opened_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.create_index("ix_library_links_project_id", "library_links", ["project_id"])
    op.create_index("ix_library_links_created_by", "library_links", ["created_by"])

    op.create_table(
        "library_link_lists",
        _fk("link_id", "library_links.id", "CASCADE", primary_key=True),
        _fk("list_id", "library_lists.id", "CASCADE", primary_key=True),
    )
    op.create_index("ix_library_link_lists_list_id", "library_link_lists", ["list_id"])

    op.create_table(
        "library_link_activity",
        _id(),
        _fk("link_id", "library_links.id", "CASCADE"),
        sa.Column("action", sa.String(16), nullable=False),
        _fk("clip_id", "library_clips.id", "SET NULL"),
        sa.Column("clip_title", sa.String(255), nullable=True),
        sa.Column("detail", sa.JSON(), nullable=True),
        _ts("created_at"),
    )
    op.create_index(
        "ix_library_link_activity_link_created", "library_link_activity", ["link_id", "created_at"]
    )

    op.create_table(
        "library_downloads",
        _id(),
        _fk("clip_id", "library_clips.id", "CASCADE"),
        _fk("link_id", "library_links.id", "SET NULL"),
        sa.Column("start_ms", sa.Integer(), nullable=False),
        sa.Column("end_ms", sa.Integer(), nullable=False),
        sa.Column("aspect", sa.String(8), nullable=False),
        sa.Column("status", sa.String(16), nullable=False, server_default="queued"),
        sa.Column("progress", sa.Float(), nullable=False, server_default="0"),
        sa.Column("s3_key", sa.String(1000), nullable=True),
        sa.Column("error", sa.Text(), nullable=True),
        _ts("created_at"),
        _ts("updated_at"),
        sa.UniqueConstraint(
            "clip_id", "start_ms", "end_ms", "aspect", name="uq_library_downloads_cut"
        ),
        sa.CheckConstraint(
            "status IN ('queued', 'running', 'done', 'failed')", name="ck_library_downloads_status"
        ),
        sa.CheckConstraint("start_ms >= 0 AND end_ms > start_ms", name="ck_library_downloads_times"),
    )
    op.create_index("ix_library_downloads_link_id", "library_downloads", ["link_id"])
    op.create_index("ix_library_downloads_updated_at", "library_downloads", ["updated_at"])


def downgrade() -> None:
    for table in (
        "library_downloads", "library_link_activity", "library_link_lists", "library_links",
        "library_list_clips", "library_clips", "library_lists",
    ):
        op.drop_table(table)
