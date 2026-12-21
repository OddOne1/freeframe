"""Project invites that the invitee accepts or declines in the app.

Adding someone to a project used to make them a member on the spot and
send an email; nothing showed up in the app. Now it creates a pending
`project_invites` row and an in-app notification with Accept / Decline,
and only accepting creates the membership.

- new enum `projectinvitestatus` and table `project_invites`, with at most
  one pending invite per (project, user) via a partial unique index.
- `project_invite` joins the notificationtype enum (ADD VALUE IF NOT
  EXISTS, re-runnable, like add_new_version_notif).
- `notifications.asset_id` becomes nullable: a project-level notification
  has no asset. New nullable `project_id` (CASCADE), `actor_id` (SET NULL)
  and `invite_id` (CASCADE) carry its context.

Existing memberships are untouched.

Revision ID: add_project_invites
Revises: add_server_sync_tables
"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision = "add_project_invites"
down_revision = "add_server_sync_tables"
branch_labels = None
depends_on = None

UUID = postgresql.UUID(as_uuid=True)
invite_status = postgresql.ENUM(
    "pending", "accepted", "declined", "revoked",
    name="projectinvitestatus", create_type=False,
)
project_role = postgresql.ENUM(name="projectrole", create_type=False)


def upgrade() -> None:
    op.execute(
        "DO $$ BEGIN "
        "CREATE TYPE projectinvitestatus AS ENUM ('pending', 'accepted', 'declined', 'revoked'); "
        "EXCEPTION WHEN duplicate_object THEN NULL; END $$"
    )
    op.create_table(
        "project_invites",
        sa.Column("id", UUID, primary_key=True),
        sa.Column("project_id", UUID, sa.ForeignKey("projects.id", ondelete="CASCADE"), nullable=False),
        sa.Column("user_id", UUID, sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("role", project_role, nullable=False),
        sa.Column("invited_by", UUID, sa.ForeignKey("users.id", ondelete="SET NULL"), nullable=True),
        sa.Column("message", sa.Text(), nullable=True),
        sa.Column("status", invite_status, nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("responded_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.create_index("ix_project_invites_project_id", "project_invites", ["project_id"])
    op.create_index("ix_project_invites_user_id", "project_invites", ["user_id"])
    op.create_index(
        "uq_project_invites_one_pending", "project_invites", ["project_id", "user_id"],
        unique=True, postgresql_where=sa.text("status = 'pending'"),
    )

    op.execute("ALTER TYPE notificationtype ADD VALUE IF NOT EXISTS 'project_invite'")
    op.alter_column("notifications", "asset_id", existing_type=UUID, nullable=True)
    op.add_column("notifications", sa.Column("project_id", UUID, sa.ForeignKey("projects.id", ondelete="CASCADE"), nullable=True))
    op.add_column("notifications", sa.Column("actor_id", UUID, sa.ForeignKey("users.id", ondelete="SET NULL"), nullable=True))
    op.add_column("notifications", sa.Column("invite_id", UUID, sa.ForeignKey("project_invites.id", ondelete="CASCADE"), nullable=True))
    op.create_index("ix_notifications_project_id", "notifications", ["project_id"])


def downgrade() -> None:
    # Project-level rows cannot satisfy NOT NULL asset_id, so they go first.
    op.execute("DELETE FROM notifications WHERE asset_id IS NULL")
    op.drop_index("ix_notifications_project_id", table_name="notifications")
    op.drop_column("notifications", "invite_id")
    op.drop_column("notifications", "actor_id")
    op.drop_column("notifications", "project_id")
    op.alter_column("notifications", "asset_id", existing_type=UUID, nullable=False)
    op.drop_table("project_invites")
    op.execute("DROP TYPE IF EXISTS projectinvitestatus")
    # notificationtype keeps 'project_invite': Postgres cannot drop an enum value.
