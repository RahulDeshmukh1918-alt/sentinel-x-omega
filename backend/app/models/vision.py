"""Tables added for the computer-vision engine: tracked objects, incident evidence files, operator actions."""
from __future__ import annotations

from datetime import datetime

from sqlalchemy import JSON, DateTime, Float, ForeignKey, Index, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column, relationship

from backend.app.models.base import Base, utcnow


class TrackedObject(Base):
    """An object (vehicle, fire region, smoke region) that took part in an incident, as identified by the tracker."""

    __tablename__ = "tracked_objects"
    __table_args__ = (Index("ix_tracked_incident_tracker", "incident_id", "tracker_id"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    incident_id: Mapped[int | None] = mapped_column(ForeignKey("incidents.id", ondelete="CASCADE"), index=True)
    camera_id: Mapped[int | None] = mapped_column(ForeignKey("cameras.id", ondelete="SET NULL"), index=True)
    tracker_id: Mapped[int] = mapped_column(Integer, nullable=False)       # id assigned by ByteTrack (per stream)
    object_class: Mapped[str] = mapped_column(String(32), nullable=False)  # car, truck, fire, smoke ...
    first_seen: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)
    last_seen: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)
    tracking_metadata: Mapped[dict | None] = mapped_column(JSON)           # trail, direction, duration, flags, region trend

    incident = relationship("Incident", back_populates="tracked_objects")


class IncidentEvidence(Base):
    """Files saved for an incident. Paths are relative to INCIDENTS_DIR; nothing is ever overwritten."""

    __tablename__ = "incident_evidence"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    incident_id: Mapped[int] = mapped_column(ForeignKey("incidents.id", ondelete="CASCADE"), nullable=False, index=True)
    original_image_path: Mapped[str | None] = mapped_column(String(500))
    annotated_image_path: Mapped[str | None] = mapped_column(String(500))
    video_clip_path: Mapped[str | None] = mapped_column(String(500))
    metadata_path: Mapped[str | None] = mapped_column(String(500))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)

    incident = relationship("Incident", back_populates="evidence")


class OperatorAction(Base):
    __tablename__ = "operator_actions"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    incident_id: Mapped[int] = mapped_column(ForeignKey("incidents.id", ondelete="CASCADE"), nullable=False, index=True)
    user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    action: Mapped[str] = mapped_column(String(32), nullable=False)         # OperatorActionType value
    operator_notes: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)

    incident = relationship("Incident", back_populates="operator_actions")
    user = relationship("User")
