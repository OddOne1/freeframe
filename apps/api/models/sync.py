"""Server-to-server backup: a satellite pushes its originals to a primary.

See docs/server-sync.md for the whole picture. In short:

* Two FreeFrame servers are paired ONCE with a one-time code. Each keeps
  the other's P-384 public key in `sync_peers`, so pairing survives both
  machines being switched off and on any number of times.
* A `SyncPeer` row describes THE OTHER server: `role == primary` on the
  satellite, `role == satellite` on the primary. Every request a satellite
  makes is signed with its own key and checked against that row.
* `SyncProjectLink` is one satellite project and where its files go on the
  primary. The satellite proposes; the primary's admin approves. Both
  servers keep a copy of the row (same columns, different local id).
* `SyncOutgoingFile` (satellite) and `SyncIncomingFile` (primary) are the
  two halves of one file's journey. A file counts as backed up only once
  the primary's own SHA-256 of what it STORED equals the satellite's
  SHA-256 of what it SENT.

Nothing here flows back from the primary to the satellite except the
approval state of a link and the verification state of a file.
"""
import enum
import uuid
from datetime import datetime
from typing import Optional

from sqlalchemy import (
    BigInteger, DateTime, Enum, ForeignKey, Integer, String, Text,
    UniqueConstraint, func,
)
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column

try:
    from ..database import Base
except ImportError:  # pragma: no cover - alembic's import path
    from database import Base


class SyncPeerRole(str, enum.Enum):
    """What the OTHER server is to this one."""
    primary = "primary"
    satellite = "satellite"


class SyncPeerStatus(str, enum.Enum):
    active = "active"
    revoked = "revoked"


class SyncLinkStatus(str, enum.Enum):
    pending = "pending"
    approved = "approved"
    rejected = "rejected"


class SyncOutgoingStatus(str, enum.Enum):
    pending = "pending"
    uploading = "uploading"
    verifying = "verifying"
    backed_up = "backed_up"
    failed = "failed"
    # The satellite cannot send this file (e.g. a carousel, or the original
    # is missing from its own storage). Shown, never retried on its own.
    skipped = "skipped"


class SyncIncomingStatus(str, enum.Enum):
    uploading = "uploading"
    verifying = "verifying"
    verified = "verified"
    mismatch = "mismatch"
    failed = "failed"


class SyncIdentity(Base):
    """This server's own signing key. One row, created on first use.

    The private key is stored encrypted with the same JWT_SECRET-derived
    Fernet key that protects mail credentials (services/secrets_service).
    Changing JWT_SECRET therefore makes it unreadable, and every pairing
    has to be redone — the docs say so.
    """
    __tablename__ = "sync_identity"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, default=1)
    private_key_enc: Mapped[str] = mapped_column(Text, nullable=False)
    public_key: Mapped[str] = mapped_column(String(128), nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class SyncPairingCode(Base):
    """A one-time code a primary hands out so ONE satellite can pair.

    Only the SHA-256 of the code is stored. Single use, short-lived.
    """
    __tablename__ = "sync_pairing_codes"

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    code_hash: Mapped[str] = mapped_column(String(64), nullable=False, unique=True)
    created_by: Mapped[Optional[uuid.UUID]] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True,
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    used_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)
    used_by_peer_id: Mapped[Optional[uuid.UUID]] = mapped_column(UUID(as_uuid=True), nullable=True)


class SyncPeer(Base):
    """The other server of a pairing, as this server sees it."""
    __tablename__ = "sync_peers"

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    role: Mapped[SyncPeerRole] = mapped_column(Enum(SyncPeerRole, name="sync_peer_role"), nullable=False)
    status: Mapped[SyncPeerStatus] = mapped_column(
        Enum(SyncPeerStatus, name="sync_peer_status"), nullable=False, default=SyncPeerStatus.active,
    )
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    # Only set on a satellite, for its primary: where to send requests.
    base_url: Mapped[Optional[str]] = mapped_column(String(1024), nullable=True)
    # The other server's P-384 public key, base64 of the compressed point.
    public_key: Mapped[str] = mapped_column(String(128), nullable=False)
    # The id the OTHER server gave this pairing. A satellite sends it in
    # every request so the primary can find its own row for it.
    remote_peer_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    created_by: Mapped[Optional[uuid.UUID]] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True,
    )
    last_contact_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)
    last_error: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    revoked_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)


class SyncProjectLink(Base):
    """One satellite project and where its files land on the primary.

    Project ids are plain UUIDs, not foreign keys: one of the two always
    names a project on the OTHER server. The local one is checked for
    liveness wherever it is used.

    Exactly one of `requested_primary_project_id` / `requested_new_name`
    is set: "back up into this existing project" or "create a new one with
    this name". Once approved, `primary_project_id` is the real target and
    the link no longer changes; to send a project somewhere else, remove
    the link and propose a new one.
    """
    __tablename__ = "sync_project_links"

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    peer_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("sync_peers.id", ondelete="CASCADE"), nullable=False, index=True,
    )
    satellite_project_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), nullable=False)
    satellite_project_name: Mapped[str] = mapped_column(String(255), nullable=False)
    requested_primary_project_id: Mapped[Optional[uuid.UUID]] = mapped_column(UUID(as_uuid=True), nullable=True)
    requested_new_name: Mapped[Optional[str]] = mapped_column(String(255), nullable=True)
    primary_project_id: Mapped[Optional[uuid.UUID]] = mapped_column(UUID(as_uuid=True), nullable=True)
    primary_project_name: Mapped[Optional[str]] = mapped_column(String(255), nullable=True)
    status: Mapped[SyncLinkStatus] = mapped_column(
        Enum(SyncLinkStatus, name="sync_link_status"), nullable=False, default=SyncLinkStatus.pending,
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    decided_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)
    decided_by_name: Mapped[Optional[str]] = mapped_column(String(255), nullable=True)

    __table_args__ = (
        UniqueConstraint("peer_id", "satellite_project_id", name="uq_sync_link_peer_project"),
    )


class SyncOutgoingFile(Base):
    """Satellite side: one original and how far it has got to the primary."""
    __tablename__ = "sync_outgoing_files"

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    peer_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("sync_peers.id", ondelete="CASCADE"), nullable=False, index=True,
    )
    link_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("sync_project_links.id", ondelete="CASCADE"), nullable=False, index=True,
    )
    media_file_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("media_files.id", ondelete="CASCADE"), nullable=False,
    )
    s3_key: Mapped[str] = mapped_column(String(1000), nullable=False)
    size_bytes: Mapped[Optional[int]] = mapped_column(BigInteger, nullable=True)
    sha256: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
    status: Mapped[SyncOutgoingStatus] = mapped_column(
        Enum(SyncOutgoingStatus, name="sync_outgoing_status"), nullable=False,
        default=SyncOutgoingStatus.pending, index=True,
    )
    # The primary's SyncIncomingFile id once it has accepted the file.
    remote_file_id: Mapped[Optional[uuid.UUID]] = mapped_column(UUID(as_uuid=True), nullable=True)
    attempts: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    last_error: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    bytes_sent: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0, server_default="0")
    queued_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())
    backed_up_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)

    __table_args__ = (
        UniqueConstraint("peer_id", "media_file_id", name="uq_sync_outgoing_peer_media"),
    )


class SyncIncomingFile(Base):
    """Primary side: one file a satellite is sending, keyed by ITS media id.

    `(peer_id, satellite_media_file_id)` is unique, which is what makes a
    satellite's retry — after a lost response, a reboot, a hotel Wi-Fi
    drop — land on the same row instead of a second copy.
    """
    __tablename__ = "sync_incoming_files"

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    peer_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("sync_peers.id", ondelete="CASCADE"), nullable=False, index=True,
    )
    # SET NULL, not CASCADE: removing a link must not erase the record of
    # which satellite asset became which primary asset, or a later re-link
    # would create duplicates instead of new versions.
    link_id: Mapped[Optional[uuid.UUID]] = mapped_column(
        UUID(as_uuid=True), ForeignKey("sync_project_links.id", ondelete="SET NULL"), nullable=True,
    )
    satellite_media_file_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), nullable=False)
    satellite_asset_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), nullable=False, index=True)
    satellite_version_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), nullable=False)
    original_filename: Mapped[str] = mapped_column(String(500), nullable=False)
    mime_type: Mapped[str] = mapped_column(String(100), nullable=False)
    size_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False)
    expected_sha256: Mapped[str] = mapped_column(String(64), nullable=False)
    actual_sha256: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
    asset_id: Mapped[Optional[uuid.UUID]] = mapped_column(
        UUID(as_uuid=True), ForeignKey("assets.id", ondelete="SET NULL"), nullable=True,
    )
    version_id: Mapped[Optional[uuid.UUID]] = mapped_column(
        UUID(as_uuid=True), ForeignKey("asset_versions.id", ondelete="SET NULL"), nullable=True,
    )
    s3_key: Mapped[Optional[str]] = mapped_column(String(1000), nullable=True)
    upload_id: Mapped[Optional[str]] = mapped_column(String(1024), nullable=True)
    part_size: Mapped[Optional[int]] = mapped_column(BigInteger, nullable=True)
    total_parts: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    status: Mapped[SyncIncomingStatus] = mapped_column(
        Enum(SyncIncomingStatus, name="sync_incoming_status"), nullable=False,
        default=SyncIncomingStatus.uploading,
    )
    error: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())
    verified_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)

    __table_args__ = (
        UniqueConstraint("peer_id", "satellite_media_file_id", name="uq_sync_incoming_peer_media"),
    )


class SyncFolderMap(Base):
    """Primary side: a satellite folder and the folder made for it here."""
    __tablename__ = "sync_folder_map"

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    peer_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("sync_peers.id", ondelete="CASCADE"), nullable=False,
    )
    satellite_folder_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), nullable=False)
    folder_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("folders.id", ondelete="CASCADE"), nullable=False,
    )

    __table_args__ = (
        UniqueConstraint("peer_id", "satellite_folder_id", name="uq_sync_folder_peer_folder"),
    )
