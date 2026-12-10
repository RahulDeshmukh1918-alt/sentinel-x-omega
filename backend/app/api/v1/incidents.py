from __future__ import annotations

from datetime import datetime

from fastapi import APIRouter, Depends, Query, Response
from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.app.api.deps import Pagination, get_app_settings, get_current_user, require_role
from backend.app.core.config import Settings
from backend.app.core.errors import AppError
from backend.app.core.enums import AlertType, HazardType, IncidentStatus, Severity, UserRole
from backend.app.core.labels import label
from backend.app.database.connection import get_db
from backend.app.models import SystemLog, User
from backend.app.schemas.common import Page
from backend.app.schemas.incident import (
    AlertOut, AuditEntryOut, DetectionOut, IncidentCreate, IncidentDetail, IncidentOut, IncidentUpdate,
    ResponseActionOut, ResponseDecisionIn,
)
from backend.app.services.alert_service import AlertAgent
from backend.app.services.events import hub
from backend.app.services.detection_service import evidence_file
from backend.app.services.incident_service import IncidentFilters, IncidentManagementAgent
from backend.app.services.incident_workflow import persist_recommendations
from backend.app.services.response_service import ResponseRecommendationAgent

router = APIRouter(prefix="/incidents", tags=["incidents"])


def evidence_out(incident_id: int, e) -> dict:
    base = f"/api/v1/incidents/{incident_id}/evidence"
    return {"id": e.id, "created_at": e.created_at,
            "original_url": f"{base}/original" if e.original_image_path else None,
            "annotated_url": f"{base}/annotated" if e.annotated_image_path else None,
            "clip_url": f"{base}/clip" if e.video_clip_path else None,
            "metadata_url": f"{base}/metadata" if e.metadata_path else None}


def operator_action_out(a) -> dict:
    return {"id": a.id, "action": a.action, "operator_notes": a.operator_notes, "created_at": a.created_at,
            "operator": a.user.name if a.user is not None else None}


def _detail(db: Session, agent: IncidentManagementAgent, incident_id: int) -> IncidentDetail:
    inc = agent.get(incident_id, with_relations=True)
    history = db.scalars(select(SystemLog).where(SystemLog.entity_type == "incident", SystemLog.entity_id == inc.id)
                         .order_by(SystemLog.timestamp, SystemLog.id))
    return IncidentDetail(
        **IncidentOut.from_incident(inc).model_dump(),
        detections=[DetectionOut.model_validate(d) for d in inc.detections],
        alerts=[AlertOut.model_validate(a) for a in inc.alerts],
        response_actions=[ResponseActionOut.model_validate(r) for r in inc.response_actions],
        history=[AuditEntryOut.model_validate(h) for h in history],
        tracked_objects=[{"id": t.id, "tracker_id": t.tracker_id, "object_class": t.object_class,
                          "first_seen": t.first_seen, "last_seen": t.last_seen,
                          "tracking_metadata": t.tracking_metadata} for t in inc.tracked_objects],
        evidence=[evidence_out(inc.id, e) for e in inc.evidence],
        operator_actions=[operator_action_out(a) for a in inc.operator_actions],
    )


@router.get("", response_model=Page[IncidentOut])
def list_incidents(
    hazard_type: HazardType | None = None,
    severity: Severity | None = None,
    status: IncidentStatus | None = None,
    camera_id: int | None = Query(None, gt=0),
    location_id: int | None = Query(None, gt=0),
    active_only: bool = False,
    date_from: datetime | None = Query(None, description="ISO 8601, inclusive"),
    date_to: datetime | None = Query(None, description="ISO 8601, inclusive"),
    search: str | None = Query(None, max_length=20, description="incident id, e.g. 42 or INC-00000042"),
    verification_status: str | None = Query(None, pattern="^(UNVERIFIED|VERIFIED|FALSE_POSITIVE)$"),
    sort: str = Query("newest", pattern="^(newest|oldest)$"),
    pagination: Pagination = Depends(),
    db: Session = Depends(get_db),
    _: User = Depends(get_current_user),
):
    wanted_id = None
    if search and search.strip():
        digits = search.strip().upper().removeprefix("INC").lstrip("-# ").strip()
        if not digits.isdigit():
            raise AppError(422, "VALIDATION_ERROR", "search must be an incident id such as 42 or INC-00000042")
        wanted_id = int(digits)
    filters = IncidentFilters(hazard_type, severity, status, camera_id, location_id, active_only, date_from, date_to,
                              wanted_id, verification_status, sort == "oldest")
    rows, total = IncidentManagementAgent(db).list(filters, pagination.offset, pagination.page_size)
    return Page[IncidentOut].build([IncidentOut.from_incident(r) for r in rows], total, pagination.page, pagination.page_size)


@router.post("", response_model=IncidentDetail, status_code=201)
def report_incident(body: IncidentCreate, db: Session = Depends(get_db),
                    user: User = Depends(require_role(UserRole.OPERATOR))):
    """Manual incident report by an operator (``source=MANUAL``, no model risk score)."""
    agent = IncidentManagementAgent(db)
    inc = agent.create_manual(hazard_type=body.incident_type, severity=body.severity, description=body.description,
                              camera_id=body.camera_id, location_id=body.location_id, user_id=user.id)
    persist_recommendations(db, inc, ResponseRecommendationAgent().recommend(inc.incident_type, inc.severity))
    AlertAgent(db).create_for_incident(inc, AlertType.MANUAL_REPORT,
                                       f"{label(inc.severity)} {label(inc.incident_type).lower()} reported manually "
                                       f"by {user.name}")
    db.commit()
    hub.publish("incident.created", incident_id=inc.id, camera_id=inc.camera_id, severity=inc.severity.value,
                hazard_type=inc.incident_type.value, is_demo=False)
    hub.publish("alert.created", incident_id=inc.id, camera_id=inc.camera_id)
    return _detail(db, agent, inc.id)


@router.get("/{incident_id}", response_model=IncidentDetail)
def get_incident(incident_id: int, db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    return _detail(db, IncidentManagementAgent(db), incident_id)


@router.patch("/{incident_id}", response_model=IncidentDetail)
def update_incident(incident_id: int, body: IncidentUpdate, db: Session = Depends(get_db),
                    user: User = Depends(require_role(UserRole.OPERATOR))):
    agent = IncidentManagementAgent(db)
    agent.update(incident_id, user_id=user.id, status=body.status, severity=body.severity,
                 description=body.description, note=body.note, acknowledge_alerts=body.acknowledge_alerts)
    db.expire_all()
    hub.publish("incident.updated", incident_id=incident_id, status=body.status.value if body.status else None)
    hub.publish("alert.updated", incident_id=incident_id)
    return _detail(db, agent, incident_id)


@router.patch("/{incident_id}/response-actions/{action_id}", response_model=IncidentDetail,
              summary="Record an operator decision on a response recommendation")
def decide_response(incident_id: int, action_id: int, body: ResponseDecisionIn, db: Session = Depends(get_db),
                    user: User = Depends(require_role(UserRole.OPERATOR))):
    """ACCEPTED / COMPLETED / DISMISSED change the recommendation's status; ESCALATED marks it for a
    second human review. Every decision is written to the audit trail. Advisory only: no emergency
    service is contacted and ``dispatch_status`` stays ``NOT_DISPATCHED``."""
    agent = IncidentManagementAgent(db)
    agent.decide_response(incident_id, action_id, user_id=user.id, decision=body.decision.value, note=body.note)
    db.expire_all()
    return _detail(db, agent, incident_id)


@router.get("/{incident_id}/evidence", responses={200: {"content": {"image/jpeg": {}}}},
            summary="Annotated frame on which the incident was confirmed")
def incident_evidence(incident_id: int, db: Session = Depends(get_db), settings: Settings = Depends(get_app_settings),
                      _: User = Depends(get_current_user)):
    """The frame the pipeline was analysing when it confirmed the incident, with detection boxes drawn.
    Manual reports and incidents created before evidence capture have none (404 EVIDENCE_NOT_AVAILABLE)."""
    IncidentManagementAgent(db).get(incident_id)
    path = evidence_file(settings, incident_id)
    if not path.is_file():
        raise AppError(404, "EVIDENCE_NOT_AVAILABLE", f"no evidence frame stored for incident {incident_id}")
    return Response(content=path.read_bytes(), media_type="image/jpeg", headers={"Cache-Control": "no-store"})
