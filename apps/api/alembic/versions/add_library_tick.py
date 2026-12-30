"""library clips that follow the green tick

Revision ID: add_library_tick
Revises: add_local_ai
"""
import sqlalchemy as sa
from alembic import op

revision = "add_library_tick"
down_revision = "add_local_ai"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("library_clips", sa.Column(
        "follows_clip", sa.Boolean(), nullable=False, server_default=sa.false()))


def downgrade() -> None:
    op.drop_column("library_clips", "follows_clip")
