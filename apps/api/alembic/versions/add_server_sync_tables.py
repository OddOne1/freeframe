"""Server-to-server backup: pairing, project links and per-file state.

Seven new tables, nothing existing altered. See models/sync.py and
docs/server-sync.md.

── Deleting ──────────────────────────────────────────────────────────────
Everything hangs off `sync_peers` with CASCADE, so removing a pairing
removes its links and file rows and nothing else — the files themselves,
on either server, are untouched. `sync_outgoing_files.media_file_id` is
CASCADE so a purged original simply stops being tracked.
`sync_incoming_files.asset_id/version_id` are SET NULL: the record that a
file arrived and matched outlives someone deleting it on the primary.

Revision ID: add_server_sync_tables
Revises: add_snippet_hidden_assets
"""

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision = "add_server_sync_tables"
down_revision = "add_snippet_hidden_assets"
branch_labels = None
depends_on = None

UUID = postgresql.UUID(as_uuid=True)

peer_role = postgresql.ENUM("primary", "satellite", name="sync_peer_role", create_type=False)
peer_status = postgresql.ENUM("active", "revoked", name="sync_peer_status", create_type=False)
link_status = postgresql.ENUM("pending", "approved", "rejected", name="sync_link_status", create_type=False)
outgoing_status = postgresql.ENUM(
    "pending", "uploading", "verifying", "backed_up", "failed", "skipped",
    name="sync_outgoing_status", create_type=False,
)
incoming_status = postgresql.ENUM(
    "uploading", "verifying", "verified", "mismatch", "failed",
    name="sync_incoming_status", create_type=False,
)
_ENUMS = (peer_role, peer_status, link_status, outgoing_status, incoming_status)


def upgrade() -> None:
    bind = op.get_bind()
    for e in _ENUMS:
        e.create(bind, checkfirst=True)

    op.create_table(
        "sync_identity",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("private_key_enc", sa.Text(), nullable=False),
        sa.Column("public_key", sa.String(128), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )

    op.create_table(
        "sync_pairing_codes",
        sa.Column("id", UUID, primary_key=True),
        sa.Column("code_hash", sa.String(64), nullable=False, unique=True),
        sa.Column("created_by", UUID, sa.ForeignKey("users.id", ondelete="SET NULL"), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("used_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("used_by_peer_id", UUID, nullable=True),
    )

    op.create_table(
        "sync_peers",
        sa.Column("id", UUID, primary_key=True),
        sa.Column("role", peer_role, nullable=False),
        sa.Column("status", peer_status, nullable=False),
        sa.Column("name", sa.String(255), nullable=False),
        sa.Column("base_url", sa.String(1024), nullable=True),
        sa.Column("public_key", sa.String(128), nullable=False),
        sa.Column("remote_peer_id", UUID, nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("created_by", UUID, sa.ForeignKey("users.id", ondelete="SET NULL"), nullable=True),
        sa.Column("last_contact_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_error", sa.Text(), nullable=True),
        sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True),
    )

    op.create_table(
        "sync_project_links",
        sa.Column("id", UUID, primary_key=True),
        sa.Column("peer_id", UUID, sa.ForeignKey("sync_peers.id", ondelete="CASCADE"), nullable=False),
        sa.Column("satellite_project_id", UUID, nullable=False),
        sa.Column("satellite_project_name", sa.String(255), nullable=False),
        sa.Column("requested_primary_project_id", UUID, nullable=True),
        sa.Column("requested_new_name", sa.String(255), nullable=True),
        sa.Column("primary_project_id", UUID, nullable=True),
        sa.Column("primary_project_name", sa.String(255), nullable=True),
        sa.Column("status", link_status, nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("decided_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("decided_by_name", sa.String(255), nullable=True),
        sa.UniqueConstraint("peer_id", "satellite_project_id", name="uq_sync_link_peer_project"),
    )
    op.create_index("ix_sync_project_links_peer_id", "sync_project_links", ["peer_id"])

    op.create_table(
        "sync_outgoing_files",
        sa.Column("id", UUID, primary_key=True),
        sa.Column("peer_id", UUID, sa.ForeignKey("sync_peers.id", ondelete="CASCADE"), nullable=False),
        sa.Column("link_id", UUID, sa.ForeignKey("sync_project_links.id", ondelete="CASCADE"), nullable=False),
        sa.Column("media_file_id", UUID, sa.ForeignKey("media_files.id", ondelete="CASCADE"), nullable=False),
        sa.Column("s3_key", sa.String(1000), nullable=False),
        sa.Column("size_bytes", sa.BigInteger(), nullable=True),
        sa.Column("sha256", sa.String(64), nullable=True),
        sa.Column("status", outgoing_status, nullable=False),
        sa.Column("remote_file_id", UUID, nullable=True),
        sa.Column("attempts", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("last_error", sa.Text(), nullable=True),
        sa.Column("bytes_sent", sa.BigInteger(), nullable=False, server_default="0"),
        sa.Column("queued_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("backed_up_at", sa.DateTime(timezone=True), nullable=True),
        sa.UniqueConstraint("peer_id", "media_file_id", name="uq_sync_outgoing_peer_media"),
    )
    op.create_index("ix_sync_outgoing_files_peer_id", "sync_outgoing_files", ["peer_id"])
    op.create_index("ix_sync_outgoing_files_link_id", "sync_outgoing_files", ["link_id"])
    op.create_index("ix_sync_outgoing_files_status", "sync_outgoing_files", ["status"])

    op.create_table(
        "sync_incoming_files",
        sa.Column("id", UUID, primary_key=True),
        sa.Column("peer_id", UUID, sa.ForeignKey("sync_peers.id", ondelete="CASCADE"), nullable=False),
        sa.Column("link_id", UUID, sa.ForeignKey("sync_project_links.id", ondelete="SET NULL"), nullable=True),
        sa.Column("satellite_media_file_id", UUID, nullable=False),
        sa.Column("satellite_asset_id", UUID, nullable=False),
        sa.Column("satellite_version_id", UUID, nullable=False),
        sa.Column("original_filename", sa.String(500), nullable=False),
        sa.Column("mime_type", sa.String(100), nullable=False),
        sa.Column("size_bytes", sa.BigInteger(), nullable=False),
        sa.Column("expected_sha256", sa.String(64), nullable=False),
        sa.Column("actual_sha256", sa.String(64), nullable=True),
        sa.Column("asset_id", UUID, sa.ForeignKey("assets.id", ondelete="SET NULL"), nullable=True),
        sa.Column("version_id", UUID, sa.ForeignKey("asset_versions.id", ondelete="SET NULL"), nullable=True),
        sa.Column("s3_key", sa.String(1000), nullable=True),
        sa.Column("upload_id", sa.String(1024), nullable=True),
        sa.Column("part_size", sa.BigInteger(), nullable=True),
        sa.Column("total_parts", sa.Integer(), nullable=True),
        sa.Column("status", incoming_status, nullable=False),
        sa.Column("error", sa.Text(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("verified_at", sa.DateTime(timezone=True), nullable=True),
        sa.UniqueConstraint("peer_id", "satellite_media_file_id", name="uq_sync_incoming_peer_media"),
    )
    op.create_index("ix_sync_incoming_files_peer_id", "sync_incoming_files", ["peer_id"])
    op.create_index("ix_sync_incoming_files_satellite_asset_id", "sync_incoming_files", ["satellite_asset_id"])

    op.create_table(
        "sync_folder_map",
        sa.Column("id", UUID, primary_key=True),
        sa.Column("peer_id", UUID, sa.ForeignKey("sync_peers.id", ondelete="CASCADE"), nullable=False),
        sa.Column("satellite_folder_id", UUID, nullable=False),
        sa.Column("folder_id", UUID, sa.ForeignKey("folders.id", ondelete="CASCADE"), nullable=False),
        sa.UniqueConstraint("peer_id", "satellite_folder_id", name="uq_sync_folder_peer_folder"),
    )


def downgrade() -> None:
    op.drop_table("sync_folder_map")
    op.drop_index("ix_sync_incoming_files_satellite_asset_id", table_name="sync_incoming_files")
    op.drop_index("ix_sync_incoming_files_peer_id", table_name="sync_incoming_files")
    op.drop_table("sync_incoming_files")
    op.drop_index("ix_sync_outgoing_files_status", table_name="sync_outgoing_files")
    op.drop_index("ix_sync_outgoing_files_link_id", table_name="sync_outgoing_files")
    op.drop_index("ix_sync_outgoing_files_peer_id", table_name="sync_outgoing_files")
    op.drop_table("sync_outgoing_files")
    op.drop_index("ix_sync_project_links_peer_id", table_name="sync_project_links")
    op.drop_table("sync_project_links")
    op.drop_table("sync_peers")
    op.drop_table("sync_pairing_codes")
    op.drop_table("sync_identity")
    bind = op.get_bind()
    for e in reversed(_ENUMS):
        e.drop(bind, checkfirst=True)
