"""Live activity timeline for the Overview: new detections, escalations, critical alerts, acknowledgements,
resolutions and camera online/offline changes. Built from the audit trail (``system_logs``), i.e. only from things
that actually happened; nothing is generated."""
from __future__ import annotations

from fastapi import APIRouter, Depends, Query
from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.app.api.deps import get_current_user
from backend.app.core.labels import incident_ref, label
from backend.app.database.connection import get_db
from backend.app.models import Camera, Incident, SystemLog, User
from backend.app.schemas.common import UTCDateTime
from pydantic import BaseModel

router = APIRouter(prefix="/activity", tags=["activity"])

ACTIONS = ("INCIDENT_CREATED", "INCIDENT_REPORTED", "INCIDENT_ESCALATED", "INCIDENT_UPDATED", "ALERT_CREATED",
           "ALERT_ACKNOWLEDGED", "CAMERA_ONLINE", "CAMERA_OFFLINE")
# status words as written by incident_service (labels.change): "Detected → Resolved"
_STATUS_KINDS = (("→ Resolved", "resolved"), ("→ Dismissed", "dismissed"), ("→ False alarm", "dismissed"),   # older rows say False alarm
                  ("→ Acknowledged", "acknowledged"),
                 ("→ Responding", "responding"), ("→ Under review", "review"), ("→ Detected", "reopened"))


class ActivityOut(BaseModel):
    id: int
    timestamp: UTCDateTime
    kind: str            # detection | escalated | critical_alert | acknowledged | resolved | dismissed | responding |
                         # review | reopened | reported | updated | camera_online | camera_offline
    title: str
    detail: str | None = None
    severity: str | None = None
    entity_type: str | None = None
    entity_id: int | None = None
    camera_id: int | None = None
    camera_name: str | None = None
    actor: str | None = None   # operator name; None means the system


@router.get("", response_model=list[ActivityOut], summary="Recent activity, newest first")
def activity(limit: int = Query(30, ge=1, le=100), db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    rows = list(db.scalars(select(SystemLog).where(SystemLog.action.in_(ACTIONS))
                           .order_by(SystemLog.timestamp.desc(), SystemLog.id.desc()).limit(limit * 3)))
    inc_ids = {r.entity_id for r in rows if r.entity_type == "incident" and r.entity_id}
    incidents = {i.id: i for i in db.scalars(select(Incident).where(Incident.id.in_(inc_ids)))} if inc_ids else {}
    cam_ids = {r.entity_id for r in rows if r.entity_type == "camera" and r.entity_id} | {
        i.camera_id for i in incidents.values() if i.camera_id}
    cameras = {c.id: c for c in db.scalars(select(Camera).where(Camera.id.in_(cam_ids)))} if cam_ids else {}
    out: list[ActivityOut] = []
    for r in rows:
        inc = incidents.get(r.entity_id) if r.entity_type == "incident" else None
        cam = cameras.get(inc.camera_id) if inc is not None and inc.camera_id else (
            cameras.get(r.entity_id) if r.entity_type == "camera" else None)
        ref = incident_ref(inc.id) if inc is not None else None
        hazard = label(inc.incident_type) if inc is not None else ""
        sev = inc.severity.value if inc is not None else None
        kind, title = "updated", r.message
        if r.action == "INCIDENT_CREATED":
            kind, title = "detection", f"{hazard} detected{' at ' + cam.name if cam else ''}"
        elif r.action == "INCIDENT_REPORTED":
            kind, title = "reported", f"{hazard} reported manually"
        elif r.action == "INCIDENT_ESCALATED":
            kind, title = "escalated", f"{ref or 'Incident'} escalated to {label(inc.severity) if inc else 'higher severity'}"
        elif r.action == "ALERT_CREATED":
            if sev != "CRITICAL":
                continue   # only critical alerts are timeline events; others are covered by the detection entry
            kind, title = "critical_alert", f"Critical alert: {hazard}{' at ' + cam.name if cam else ''}"
        elif r.action == "ALERT_ACKNOWLEDGED":
            kind, title = "acknowledged", f"Alert acknowledged for {ref or 'an incident'}"
        elif r.action == "INCIDENT_UPDATED":
            hit = next((k for needle, k in _STATUS_KINDS if needle in r.message), None)
            if hit is None:
                continue
            kind = hit
            title = {"resolved": "resolved", "dismissed": "dismissed (false alarm)", "acknowledged": "acknowledged",
                     "responding": "marked responding", "review": "put under review",
                     "reopened": "re-opened"}[hit]
            title = f"{ref or 'Incident'} {title}"
        elif r.action in ("CAMERA_ONLINE", "CAMERA_OFFLINE"):
            kind = "camera_online" if r.action == "CAMERA_ONLINE" else "camera_offline"
            title = r.message
        out.append(ActivityOut(id=r.id, timestamp=r.timestamp, kind=kind, title=title,
                               detail=(r.message if kind not in ("camera_online", "camera_offline") else None),
                               severity=sev, entity_type=r.entity_type, entity_id=r.entity_id,
                               camera_id=cam.id if cam else None, camera_name=cam.name if cam else None,
                               actor=r.user_name))
        if len(out) >= limit:
            break
    return out
