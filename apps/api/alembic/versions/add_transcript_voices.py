"""Speakers in every transcript: which voice of the file a segment is.

One nullable column, `transcript_segments.voice_index`. NULL is "not
recognised", which is every row that exists when this runs; those files get
voices when they are transcribed again (scripts/recognise_speakers.py).

Revision ID: add_transcript_voices
Revises: add_project_invites
"""

from alembic import op
import sqlalchemy as sa

revision = "add_transcript_voices"
# Re-point this if another migration merges onto add_project_invites first:
# `alembic heads` must print exactly one head.
down_revision = "add_project_invites"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("transcript_segments", sa.Column("voice_index", sa.Integer(), nullable=True))
    op.create_check_constraint(
        "ck_transcript_segments_voice_index", "transcript_segments", "voice_index >= 0",
    )


def downgrade() -> None:
    op.drop_constraint("ck_transcript_segments_voice_index", "transcript_segments", type_="check")
    op.drop_column("transcript_segments", "voice_index")
