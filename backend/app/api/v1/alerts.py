from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from backend.app.api.deps import Pagination, get_current_user, require_role
from backend.app.core.enums import AlertStatus, HazardType, IncidentStatus, Severity, UserRole
from backend.app.database.connection import get_db
from backend.app.models import User
from backend.app.schemas.common import Page
from backend.app.schemas.incident import AlertOut
from backend.app.services.alert_service import AlertAgent
from backend.app.services.events import hub

router = APIRouter(prefix="/alerts", tags=["alerts"])


@router.get("", response_model=Page[AlertOut])
def list_alerts(status: AlertStatus | None = None, severity: Severity | None = None,
                incident_id: int | None = Query(None, gt=0),
                incident_status: IncidentStatus | None = Query(None, description="status of the parent incident"),
                hazard_type: HazardType | None = Query(None, description="hazard of the parent incident"),
                lifecycle: Literal["ACTIVE", "ACKNOWLEDGED", "RESOLVED"] | None = Query(
                    None, description="ACTIVE = unseen, ACKNOWLEDGED = seen but the incident is still active, RESOLVED = incident closed"),
                q: str | None = Query(None, max_length=100, description="incident/alert id, camera name or code"),
                camera_id: int | None = Query(None, gt=0),
                has_location: bool | None = Query(None, description="only alerts with / without coordinates"),
                pagination: Pagination = Depends(),
                db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    rows, total = AlertAgent(db).list(status=status, severity=severity, incident_id=incident_id,
                                      incident_status=incident_status, hazard_type=hazard_type, lifecycle=lifecycle, search=q,
                                      camera_id=camera_id, has_location=has_location,
                                      offset=pagination.offset,
                                      limit=pagination.page_size)
    return Page[AlertOut].build([AlertOut.model_validate(a) for a in rows], total, pagination.page, pagination.page_size)


@router.patch("/{alert_id}/acknowledge", response_model=AlertOut)
def acknowledge_alert(alert_id: int, db: Session = Depends(get_db),
                      user: User = Depends(require_role(UserRole.OPERATOR))):
    """Marks the alert as seen. Returns 409 if it was already acknowledged."""
    alert = AlertAgent(db).acknowledge(alert_id, user.id)
    hub.publish("alert.updated", alert_id=alert_id, incident_id=alert.incident_id, lifecycle="ACKNOWLEDGED")
    return AlertOut.model_validate(alert)


@router.patch("/{alert_id}/resolve", response_model=AlertOut)
def resolve_alert(alert_id: int, db: Session = Depends(get_db),
                  user: User = Depends(require_role(UserRole.OPERATOR))):
    """Resolves the alert's incident (its alerts are acknowledged too). The alert and incident stay in the history
    and on the map as resolved. Returns 409 if the incident is already closed."""
    alert = AlertAgent(db).resolve(alert_id, user.id)
    hub.publish("incident.updated", incident_id=alert.incident_id, status="RESOLVED")
    hub.publish("alert.updated", alert_id=alert_id, incident_id=alert.incident_id, lifecycle="RESOLVED")
    return AlertOut.model_validate(alert)
