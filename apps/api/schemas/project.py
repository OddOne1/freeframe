from pydantic import BaseModel, Field
import uuid
from datetime import datetime
from ..models.project import ProjectType, ProjectRole, ProjectInviteStatus

class ProjectCreate(BaseModel):
    name: str
    description: str | None = None
    project_type: ProjectType = ProjectType.personal
    # Optional. Left unset, one is generated from the name at first upload
    # (§14). Settable up front for anyone who wants to choose it.
    storage_slug: str | None = None

class ProjectUpdate(BaseModel):
    name: str | None = None
    # Rejected once the project's first upload has frozen the prefix --
    # enforced in the router, not merely greyed out in the UI.
    storage_slug: str | None = None
    description: str | None = None
    is_public: bool | None = None
    storage_limit_bytes: int | None = None
    ratings_visible_to_all: bool | None = None
    # §127 — the starting state for a NEW file's transcription toggle in this
    # project. Never applied to files that already exist.
    transcription_default: bool | None = None

class ProjectResponse(BaseModel):
    id: uuid.UUID
    name: str
    description: str | None
    project_type: ProjectType
    # Historical creator pointer -- can be None once the hard-delete path
    # (task 1) is used; created_by_name/email (task 8) are the resilient
    # display fields, not exposed here yet (Settings > Projects, task 9,
    # doesn't consume them -- out of scope for this change).
    created_by: uuid.UUID | None = None
    created_at: datetime
    poster_url: str | None = None
    # Small variant, for the many places a poster renders at icon/card size
    # (§19c). Additive on purpose: poster_url keeps meaning "the original",
    # so nothing that already consumes it silently changes resolution.
    # Falls back to the original when no thumbnail exists.
    poster_thumb_url: str | None = None
    is_public: bool = False
    asset_count: int = 0
    storage_bytes: int = 0
    member_count: int = 0
    role: ProjectRole | None = None
    # §14. `storage_locked` saves the client re-deriving the rule; the
    # date is what actually freezes it, and it is set only by the first
    # upload.
    storage_slug: str | None = None
    storage_date_prefix: str | None = None
    storage_locked: bool = False
    model_config = {"from_attributes": True}
    storage_limit_bytes: int | None = None
    ratings_visible_to_all: bool = False
    transcription_default: bool | None = None
    archived_at: datetime | None = None
    archived_by: uuid.UUID | None = None
    archived_by_is_superadmin: bool = False

class AdminProjectResponse(ProjectResponse):
    """ProjectResponse plus owner identity, used only by the superadmin
    project-overview dashboard (which lists projects the admin isn't
    necessarily a member of, so plain `role` is always None there).
    `current_user_role` is the viewing admin's own membership on this
    project (None if they aren't a member) — it drives the Join & View
    / Leave toggle and whether the project name is clickable."""
    owner_name: str | None = None
    owner_email: str | None = None
    current_user_role: ProjectRole | None = None

class TransferOwnershipRequest(BaseModel):
    new_owner_id: uuid.UUID

class ProjectMemberResponse(BaseModel):
    id: uuid.UUID
    project_id: uuid.UUID
    user_id: uuid.UUID
    role: ProjectRole
    model_config = {"from_attributes": True}

class UpdateProjectMemberRequest(BaseModel):
    role: ProjectRole

class AddProjectMemberRequest(BaseModel):
    user_id: uuid.UUID
    role: ProjectRole = ProjectRole.viewer
    # Optional note shown with the invite (bell, invite page, email).
    message: str | None = Field(default=None, max_length=2000)

class ProjectInviteResponse(BaseModel):
    """One invite, as the project's managers and the invitee both see it."""
    id: uuid.UUID
    project_id: uuid.UUID
    user_id: uuid.UUID
    role: ProjectRole
    status: ProjectInviteStatus
    message: str | None = None
    created_at: datetime | None = None
    responded_at: datetime | None = None
    project_name: str | None = None
    invited_by_name: str | None = None
    user_name: str | None = None
    user_email: str | None = None
    user_avatar_url: str | None = None
