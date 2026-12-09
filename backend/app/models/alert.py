from __future__ import annotations

from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column, relationship

from backend.app.core.enums import AlertStatus, AlertType, Severity
from backend.app.models.base import Base, CreatedAtMixin, enum_column


class Alert(CreatedAtMixin, Base):
    __tablename__ = "alerts"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    incident_id: Mapped[int] = mapped_column(ForeignKey("incidents.id", ondelete="CASCADE"), nullable=False, index=True)
    alert_type: Mapped[AlertType] = mapped_column(enum_column(AlertType), nullable=False)
    severity: Mapped[Severity] = mapped_column(enum_column(Severity), nullable=False)
    message: Mapped[str] = mapped_column(Text, nullable=False)
    # Alerts are shown on the dashboard only. No SMS/e-mail/dispatch integration exists.
    channel: Mapped[str] = mapped_column(String(32), nullable=False, default="DASHBOARD")
    status: Mapped[AlertStatus] = mapped_column(
        enum_column(AlertStatus), nullable=False, default=AlertStatus.UNACKNOWLEDGED, index=True
    )
    acknowledged_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    acknowledged_by: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))

    incident = relationship("Incident", back_populates="alerts")

    # Read-only context from the parent incident, exposed in AlertOut.
    @property
    def incident_status(self):
        return self.incident.status if self.incident is not None else None

    @property
    def incident_type(self):
        return self.incident.incident_type if self.incident is not None else None

    @property
    def camera_name(self) -> str | None:
        inc = self.incident
        return inc.camera.name if inc is not None and inc.camera is not None else None

    @property
    def location_name(self) -> str | None:
        inc = self.incident
        return inc.location.name if inc is not None and inc.location is not None else None

    # Geography and lifecycle for the map and the alert feed. The location is the parent incident's: the camera's
    # stored placement for camera incidents. Nothing is invented: no coordinates -> None ("Location unavailable").
    @property
    def camera_id(self) -> int | None:
        return self.incident.camera_id if self.incident is not None else None

    @property
    def camera_code(self) -> str | None:
        inc = self.incident
        return inc.camera.code if inc is not None and inc.camera is not None else None

    @property
    def latitude(self) -> float | None:
        inc = self.incident
        return inc.location.latitude if inc is not None and inc.location is not None else None

    @property
    def longitude(self) -> float | None:
        inc = self.incident
        return inc.location.longitude if inc is not None and inc.location is not None else None

    @property
    def has_location(self) -> bool:
        return self.latitude is not None and self.longitude is not None

    @property
    def risk_score(self) -> float | None:
        return self.incident.risk_score if self.incident is not None else None

    @property
    def is_demo(self) -> bool:
        return self.incident is not None and self.incident.source.value == "DEMO_HEURISTIC"

    @property
    def lifecycle(self) -> str:
        """ACTIVE (not yet seen) / ACKNOWLEDGED (seen, incident still open) / RESOLVED (incident closed)."""
        inc = self.incident
        if inc is not None and inc.status.value in ("RESOLVED", "FALSE_ALARM"):
            return "RESOLVED"
        return "ACKNOWLEDGED" if self.status.value == "ACKNOWLEDGED" else "ACTIVE"
