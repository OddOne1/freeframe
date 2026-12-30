"""five-star votes on saved clips

Revision ID: add_library_ratings
Revises: add_library_tick
"""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "add_library_ratings"
down_revision = "add_library_tick"
branch_labels = None
depends_on = None


def upgrade() -> None:
    uuid = postgresql.UUID(as_uuid=True)
    op.create_table(
        "library_ratings",
        sa.Column("id", uuid, primary_key=True),
        sa.Column("clip_id", uuid, sa.ForeignKey("library_clips.id", ondelete="CASCADE"), nullable=False),
        sa.Column("voter_key", sa.String(200), nullable=False),
        sa.Column("voter_name", sa.String(255), nullable=False),
        sa.Column("link_id", uuid, sa.ForeignKey("library_links.id", ondelete="SET NULL"), nullable=True),
        sa.Column("stars", sa.Integer(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.UniqueConstraint("clip_id", "voter_key", name="uq_library_ratings_voter"),
        sa.CheckConstraint("stars >= 1 AND stars <= 5", name="ck_library_ratings_stars"),
    )
    op.create_index("ix_library_ratings_link_id", "library_ratings", ["link_id"])


def downgrade() -> None:
    op.drop_table("library_ratings")
