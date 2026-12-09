from __future__ import annotations

from collections import Counter
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, Query
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from backend.app.api.deps import get_current_user, get_job_manager
from backend.app.core.enums import (
    ACTIVE_INCIDENT_STATUSES, AlertStatus, CameraStatus, HazardType, IncidentSource, IncidentStatus, Severity,
)
from backend.app.database.connection import get_db
from backend.app.models import Alert, Camera, Incident, User
from backend.app.models.base import as_utc
from backend.app.schemas.dashboard import DailyCount, DashboardSummary
from backend.app.services.camera_status import stream_status
from backend.app.services.detection_service import DetectionJobManager, model_status_summary

router = APIRouter(prefix="/dashboard", tags=["dashboard"])

# City safety score = 100 - (penalty per ACTIVE incident by severity) - (penalty per offline camera, capped), clamped to 0..100.
# It is an explainable index of the current situation, not a prediction and not validated against real outcomes.
SAFETY_INCIDENT_PENALTY = {"CRITICAL": 25.0, "HIGH": 15.0, "MEDIUM": 8.0, "LOW": 3.0}
SAFETY_OFFLINE_PENALTY, SAFETY_OFFLINE_CAP = 4.0, 20.0


def _count(db: Session, *where) -> int:
    return db.scalar(select(func.count(Incident.id)).where(*where)) or 0


@router.get("/summary", response_model=DashboardSummary)
def summary(days: int = Query(14, ge=1, le=90), db: Session = Depends(get_db),
            jobs: DetectionJobManager = Depends(get_job_manager), _: User = Depends(get_current_user)):
    """All figures are computed from the database at request time."""
    now = datetime.now(timezone.utc)
    active = Incident.status.in_(ACTIVE_INCIDENT_STATUSES)

    by_hazard = dict(db.execute(select(Incident.incident_type, func.count()).group_by(Incident.incident_type)).all())
    by_severity = dict(db.execute(select(Incident.severity, func.count()).where(active)
                                  .group_by(Incident.severity)).all())
    by_status = dict(db.execute(select(Incident.status, func.count()).group_by(Incident.status)).all())
    avg_risk = dict(db.execute(select(Incident.incident_type, func.avg(Incident.risk_score))
                               .group_by(Incident.incident_type)).all())

    avg_conf = db.scalar(select(func.avg(Incident.peak_confidence)).where(
        Incident.source != IncidentSource.MANUAL, Incident.peak_confidence.is_not(None)))
    unack = db.scalar(select(func.count(Alert.id)).where(Alert.status == AlertStatus.UNACKNOWLEDGED)) or 0
    acked = dict(db.execute(select(Incident.status == IncidentStatus.FALSE_ALARM, func.count(Alert.id))
                            .join(Incident, Alert.incident_id == Incident.id)
                            .where(Alert.status == AlertStatus.ACKNOWLEDGED)
                            .group_by(Incident.status == IncidentStatus.FALSE_ALARM)).all())

    start = (now - timedelta(days=days - 1)).replace(hour=0, minute=0, second=0, microsecond=0)
    stamps = db.scalars(select(Incident.detection_timestamp).where(Incident.detection_timestamp >= start))
    per_day = Counter(as_utc(ts).date().isoformat() for ts in stamps)
    daily = [DailyCount(date=(start + timedelta(days=i)).date().isoformat(),
                        count=per_day.get((start + timedelta(days=i)).date().isoformat(), 0)) for i in range(days)]

    ack_times = [(as_utc(a) - as_utc(c)).total_seconds() for a, c in db.execute(
        select(Alert.acknowledged_at, Alert.created_at).where(Alert.acknowledged_at.is_not(None)))]
    stream_counts = {k: 0 for k in ("LIVE", "DEMO", "PROCESSING", "OFFLINE", "ERROR")}
    for cam in db.scalars(select(Camera)):
        job = jobs.active_for_camera(cam.id)
        stream_counts[stream_status(cam, job, job or jobs.latest_for_camera(cam.id))] += 1
    factors = {f"active_{k.lower()}": float(by_severity.get(Severity(k), 0)) * p for k, p in SAFETY_INCIDENT_PENALTY.items()}
    factors["offline_cameras"] = min(SAFETY_OFFLINE_CAP, SAFETY_OFFLINE_PENALTY * (stream_counts["OFFLINE"] + stream_counts["ERROR"]))
    safety = max(0.0, min(100.0, 100.0 - sum(factors.values())))
    active_risk = db.scalar(select(func.avg(Incident.risk_score)).where(active, Incident.risk_score.is_not(None)))
    return DashboardSummary(
        average_response_seconds=round(sum(ack_times) / len(ack_times), 1) if ack_times else None,
        overall_risk_score=round(active_risk, 1) if active_risk is not None else None,
        stream_counts=stream_counts, city_safety_score=round(safety, 1), safety_factors=factors,
        offline_cameras=db.scalar(select(func.count(Camera.id)).where(Camera.status == CameraStatus.OFFLINE)) or 0,
        generated_at=now,
        active_incidents=_count(db, active),
        critical_incidents=_count(db, active, Incident.severity == Severity.CRITICAL),
        online_cameras=db.scalar(select(func.count(Camera.id)).where(Camera.status == CameraStatus.ONLINE)) or 0,
        total_cameras=db.scalar(select(func.count(Camera.id))) or 0,
        unacknowledged_alerts=unack,
        resolved_incidents=_count(db, Incident.status == IncidentStatus.RESOLVED),
        total_incidents=_count(db),
        demo_incidents=_count(db, Incident.source == IncidentSource.DEMO_HEURISTIC),
        by_hazard={h.value: by_hazard.get(h, 0) for h in HazardType},
        by_severity={s.value: by_severity.get(s, 0) for s in Severity},
        by_status={s.value: by_status.get(s, 0) for s in IncidentStatus},
        daily=daily,
        average_risk_by_hazard={h.value: (round(avg_risk[h], 1) if avg_risk.get(h) is not None else None)
                                for h in HazardType},
        average_peak_confidence=round(avg_conf, 3) if avg_conf is not None else None,
        alert_states={"active": unack, "acknowledged": acked.get(False, 0), "dismissed": acked.get(True, 0)},
        model=model_status_summary(jobs.provider),
        active_jobs=sum(1 for j in jobs.list() if j.is_active),
    )
