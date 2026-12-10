from __future__ import annotations

from datetime import datetime

from sqlalchemy import JSON, DateTime, Float, ForeignKey, Index, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column, relationship

from backend.app.core.enums import HazardType, IncidentSource, IncidentStatus, Severity
from backend.app.models.base import Base, TimestampMixin, enum_column


class Incident(TimestampMixin, Base):
    __tablename__ = "incidents"
    __table_args__ = (
        # used by duplicate-incident lookup
        Index("ix_incident_dedup", "camera_id", "incident_type", "status", "last_detection_at"),
        Index("ix_incident_created_at", "created_at"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    incident_type: Mapped[HazardType] = mapped_column(enum_column(HazardType), nullable=False, index=True)
    severity: Mapped[Severity] = mapped_column(enum_column(Severity), nullable=False, index=True)
    # NULL for manual reports, which have no model-derived score
    risk_score: Mapped[float | None] = mapped_column(Float)
    status: Mapped[IncidentStatus] = mapped_column(
        enum_column(IncidentStatus), nullable=False, default=IncidentStatus.OPEN, index=True
    )
    source: Mapped[IncidentSource] = mapped_column(enum_column(IncidentSource), nullable=False)
    camera_id: Mapped[int | None] = mapped_column(ForeignKey("cameras.id", ondelete="SET NULL"))
    location_id: Mapped[int | None] = mapped_column(ForeignKey("locations.id", ondelete="SET NULL"), index=True)
    description: Mapped[str | None] = mapped_column(Text)
    source_label: Mapped[str | None] = mapped_column(String(255))  # e.g. uploaded file name
    detection_timestamp: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    last_detection_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    peak_confidence: Mapped[float | None] = mapped_column(Float)
    # when an operator resolved / dismissed the incident (cleared on re-open); drives resolution-time analytics
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    frames_observed: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    # Operator verdict on the AI observation, why it scored what it did, who was involved, and how it was detected.
    verification_status: Mapped[str] = mapped_column(String(20), nullable=False, default="UNVERIFIED",
                                                     server_default="UNVERIFIED", index=True)
    risk_reasons: Mapped[list | None] = mapped_column(JSON)
    involved_object_ids: Mapped[list | None] = mapped_column(JSON)     # [{"tracker_id": 3, "class": "car"}, ...]
    detection_method: Mapped[str | None] = mapped_column(String(200))

    camera = relationship("Camera", back_populates="incidents")
    location = relationship("Location")
    detections = relationship(
        "Detection", back_populates="incident", cascade="all, delete-orphan", order_by="Detection.id"
    )
    alerts = relationship("Alert", back_populates="incident", cascade="all, delete-orphan", order_by="Alert.id")
    response_actions = relationship(
        "ResponseAction", back_populates="incident", cascade="all, delete-orphan", order_by="ResponseAction.id"
    )
    tracked_objects = relationship("TrackedObject", back_populates="incident", cascade="all, delete-orphan",
                                   order_by="TrackedObject.id")
    evidence = relationship("IncidentEvidence", back_populates="incident", cascade="all, delete-orphan",
                            order_by="IncidentEvidence.id")
    operator_actions = relationship("OperatorAction", back_populates="incident", cascade="all, delete-orphan",
                                    order_by="OperatorAction.id")
