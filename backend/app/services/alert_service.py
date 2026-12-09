"""Alert Agent: creates dashboard alerts and handles acknowledgement.

Alerts are shown in the dashboard only. There is no SMS, e-mail, siren or
emergency-dispatch integration in this prototype.
"""
from __future__ import annotations

from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session, selectinload

from backend.app.core.enums import AlertStatus, AlertType, HazardType, IncidentStatus, Severity
from backend.app.core.errors import conflict, not_found
from backend.app.core.labels import incident_ref, label
from backend.app.models import Alert, Camera, Incident, Location
from backend.app.models.base import utcnow
from backend.app.services.audit_service import AuditAgent


class AlertAgent:
    def __init__(self, session: Session):
        self.session = session
        self.audit = AuditAgent(session)

    def create_for_incident(self, incident: Incident, alert_type: AlertType, message: str,
                            severity: Severity | None = None) -> Alert:
        alert = Alert(incident=incident, alert_type=alert_type, severity=severity or incident.severity,
                      message=message, status=AlertStatus.UNACKNOWLEDGED)
        self.session.add(alert)
        self.session.flush()
        self.audit.record("ALERT_CREATED", "alert_agent", f"{label(alert_type)} alert for {incident_ref(incident.id)}",
                          entity_type="incident", entity_id=incident.id)
        return alert

    def acknowledge(self, alert_id: int, user_id: int) -> Alert:
        alert = self.session.get(Alert, alert_id)
        if alert is None:
            raise not_found("alert", alert_id)
        if alert.status == AlertStatus.ACKNOWLEDGED:
            raise conflict("ALERT_ALREADY_ACKNOWLEDGED", f"Alert {alert_id} was already acknowledged",
                           {"acknowledged_at": alert.acknowledged_at.isoformat() if alert.acknowledged_at else None})
        alert.status = AlertStatus.ACKNOWLEDGED
        alert.acknowledged_at = utcnow()
        alert.acknowledged_by = user_id
        self.audit.record("ALERT_ACKNOWLEDGED", "alert_agent", f"alert {alert_id} acknowledged",
                          user_id=user_id, entity_type="incident", entity_id=alert.incident_id)
        self.session.commit()
        return alert

    def list(self, *, status: AlertStatus | None = None, severity: Severity | None = None,
             incident_id: int | None = None, incident_status: IncidentStatus | None = None,
             hazard_type: HazardType | None = None, lifecycle: str | None = None, search: str | None = None,
             camera_id: int | None = None, has_location: bool | None = None,
             offset: int = 0, limit: int = 50) -> tuple[list[Alert], int]:
        q = select(Alert)
        needs_incident = any(v is not None for v in (incident_status, hazard_type, lifecycle, search, camera_id,
                                                     has_location))
        if needs_incident:
            q = q.join(Incident, Alert.incident_id == Incident.id)
        if lifecycle is not None:
            closed = (IncidentStatus.RESOLVED, IncidentStatus.FALSE_ALARM)
            if lifecycle == "RESOLVED":
                q = q.where(Incident.status.in_(closed))
            elif lifecycle == "ACKNOWLEDGED":
                q = q.where(Incident.status.not_in(closed), Alert.status == AlertStatus.ACKNOWLEDGED)
            else:  # ACTIVE
                q = q.where(Incident.status.not_in(closed), Alert.status == AlertStatus.UNACKNOWLEDGED)
        if camera_id is not None:
            q = q.where(Incident.camera_id == camera_id)
        if has_location is not None:
            located = Incident.location_id.in_(select(Location.id).where(Location.latitude.is_not(None),
                                                                         Location.longitude.is_not(None)))
            q = q.where(located if has_location else or_(Incident.location_id.is_(None), ~located))
        if search:
            term = f"%{search.strip().lower().lstrip('#')}%"
            ref = search.strip().lower().lstrip("#")
            ref = ref[4:].lstrip("-") if ref.startswith("inc-") else ref
            clauses = [func.lower(Camera.name).like(term), func.lower(func.coalesce(Camera.code, "")).like(term),
                       func.lower(Incident.source_label).like(term)]
            if ref.isdigit():
                clauses += [Incident.id == int(ref), Alert.id == int(ref)]
            q = q.outerjoin(Camera, Incident.camera_id == Camera.id).where(or_(*clauses))
        if incident_status is not None:
            q = q.where(Incident.status == incident_status)
        if hazard_type is not None:
            q = q.where(Incident.incident_type == hazard_type)
        if status is not None:
            q = q.where(Alert.status == status)
        if severity is not None:
            q = q.where(Alert.severity == severity)
        if incident_id is not None:
            q = q.where(Alert.incident_id == incident_id)
        total = self.session.scalar(select(func.count()).select_from(q.subquery())) or 0
        rows = self.session.scalars(
            q.options(selectinload(Alert.incident).selectinload(Incident.camera),
                      selectinload(Alert.incident).selectinload(Incident.location))
            .order_by(Alert.created_at.desc(), Alert.id.desc()).offset(offset).limit(limit))
        return list(rows), total

    def resolve(self, alert_id: int, user_id: int) -> Alert:
        """Resolve the alert's incident (and acknowledge its alerts). History is kept: nothing is deleted."""
        from backend.app.services.incident_service import IncidentManagementAgent  # avoids an import cycle

        alert = self.session.get(Alert, alert_id)
        if alert is None:
            raise not_found("alert", alert_id)
        if alert.incident.status in (IncidentStatus.RESOLVED, IncidentStatus.FALSE_ALARM):
            raise conflict("ALERT_ALREADY_RESOLVED", f"Alert {alert_id}'s incident is already closed")
        IncidentManagementAgent(self.session).update(
            alert.incident_id, user_id=user_id, status=IncidentStatus.RESOLVED, acknowledge_alerts=True,
            note=f"resolved from alert {alert_id}")
        self.session.refresh(alert)
        return alert

    def acknowledge_open_for_incident(self, incident_id: int, user_id: int, reason: str) -> int:
        """Acknowledge every unacknowledged alert of one incident (caller commits). Returns the count."""
        alerts = self.session.scalars(select(Alert).where(Alert.incident_id == incident_id,
                                                          Alert.status == AlertStatus.UNACKNOWLEDGED))
        now = utcnow()
        count = 0
        for alert in alerts:
            alert.status, alert.acknowledged_at, alert.acknowledged_by = AlertStatus.ACKNOWLEDGED, now, user_id
            self.audit.record("ALERT_ACKNOWLEDGED", "alert_agent", f"alert {alert.id} acknowledged ({reason})",
                              user_id=user_id, entity_type="incident", entity_id=incident_id)
            count += 1
        return count
