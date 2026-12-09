"""Analytics for the dashboard charts. Every figure is computed from the database for the requested range and
filters; nothing is estimated or randomised. Empty ranges return zeros / nulls, never invented values."""
from __future__ import annotations

from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, Query
from sqlalchemy import select
from sqlalchemy.orm import Session, selectinload

from backend.app.api.deps import get_current_user, get_job_manager
from backend.app.core.enums import (
    ACTIVE_INCIDENT_STATUSES, CameraStatus, HazardType, IncidentStatus, Severity,
)
from backend.app.core.errors import bad_request
from backend.app.database.connection import get_db
from backend.app.models import Camera, Incident, User
from backend.app.models.base import as_utc
from backend.app.services.camera_status import stream_status
from backend.app.services.detection_service import DetectionJobManager

router = APIRouter(prefix="/analytics", tags=["analytics"])

CLOSED = (IncidentStatus.RESOLVED, IncidentStatus.FALSE_ALARM)
RISK_BUCKETS = [(0, 25, "0-25"), (25, 50, "25-50"), (50, 75, "50-75"), (75, 101, "75-100")]


def _mean(values: list[float]) -> float | None:
    return round(sum(values) / len(values), 1) if values else None


def _stats(values: list[float]) -> dict:
    values = sorted(values)
    if not values:
        return {"count": 0, "average_seconds": None, "median_seconds": None, "max_seconds": None}
    mid = len(values) // 2
    median = values[mid] if len(values) % 2 else (values[mid - 1] + values[mid]) / 2
    return {"count": len(values), "average_seconds": round(sum(values) / len(values), 1),
            "median_seconds": round(median, 1), "max_seconds": round(values[-1], 1)}


@router.get("", summary="Incident, camera, risk and response analytics for a date range")
def analytics(
    days: int = Query(14, ge=1, le=365, description="window ending now; ignored when date_from is given"),
    date_from: datetime | None = None, date_to: datetime | None = None,
    hazard_type: HazardType | None = None, severity: Severity | None = None,
    camera_id: int | None = Query(None, gt=0),
    db: Session = Depends(get_db), jobs: DetectionJobManager = Depends(get_job_manager),
    _: User = Depends(get_current_user),
) -> dict:
    now = datetime.now(timezone.utc)
    end = as_utc(date_to) or now
    start = as_utc(date_from) or (end - timedelta(days=days - 1)).replace(hour=0, minute=0, second=0, microsecond=0)
    if start > end:
        raise bad_request("INVALID_DATE_RANGE", "date_from must be before date_to")
    if (end - start).days > 366:
        raise bad_request("INVALID_DATE_RANGE", "the range may not exceed 366 days")

    q = (select(Incident).where(Incident.detection_timestamp >= start, Incident.detection_timestamp <= end)
         .options(selectinload(Incident.camera), selectinload(Incident.location), selectinload(Incident.alerts)))
    if hazard_type:
        q = q.where(Incident.incident_type == hazard_type)
    if severity:
        q = q.where(Incident.severity == severity)
    if camera_id:
        q = q.where(Incident.camera_id == camera_id)
    incidents = list(db.scalars(q))

    # ---- incidents
    by_hazard = Counter(i.incident_type.value for i in incidents)
    by_severity = Counter(i.severity.value for i in incidents)
    by_status = Counter(i.status.value for i in incidents)
    n_days = (end.date() - start.date()).days + 1
    buckets = [(start + timedelta(days=d)).date().isoformat() for d in range(n_days)]
    per_day = {b: {"date": b, "total": 0, "critical": 0, "resolved": 0} for b in buckets}
    risk_values: list[float] = []
    for i in incidents:
        row = per_day.get(as_utc(i.detection_timestamp).date().isoformat())
        if row is None:
            continue
        row["total"] += 1
        row["critical"] += i.severity == Severity.CRITICAL
        row["resolved"] += i.status == IncidentStatus.RESOLVED
        if i.risk_score is not None:
            risk_values.append(i.risk_score)
    active = sum(1 for i in incidents if i.status in ACTIVE_INCIDENT_STATUSES)

    # ---- risk
    dist = [{"range": label, "count": sum(1 for v in risk_values if lo <= v < hi)} for lo, hi, label in RISK_BUCKETS]
    top = sorted((i for i in incidents if i.risk_score is not None), key=lambda i: i.risk_score, reverse=True)[:5]
    scored_by_hazard: dict[str, list[float]] = defaultdict(list)
    for i in incidents:
        if i.risk_score is not None:
            scored_by_hazard[i.incident_type.value].append(i.risk_score)

    # ---- response times (seconds); alerts/incidents that never got a response are not counted
    ack_times, resolve_times = [], []
    for i in incidents:
        created = as_utc(i.detection_timestamp)
        first_ack = min((as_utc(a.acknowledged_at) for a in i.alerts if a.acknowledged_at), default=None)
        if first_ack is not None:
            ack_times.append(max(0.0, (first_ack - as_utc(i.alerts[0].created_at)).total_seconds())
                             if i.alerts else max(0.0, (first_ack - created).total_seconds()))
        closed_at = as_utc(i.resolved_at) if i.resolved_at else (
            as_utc(i.updated_at) if i.status in CLOSED else None)  # rows closed before resolved_at existed
        if closed_at is not None and i.status in CLOSED:
            resolve_times.append(max(0.0, (closed_at - created).total_seconds()))
    alerts = [a for i in incidents for a in i.alerts]
    lifecycle = Counter(a.lifecycle for a in alerts)

    # ---- cameras (current state, not range-dependent; `detecting` = cameras with an active incident in range)
    cams = list(db.scalars(select(Camera)))
    stream_counts: Counter = Counter()
    for c in cams:
        job = jobs.active_for_camera(c.id)
        stream_counts[stream_status(c, job, job or jobs.latest_for_camera(c.id))] += 1
    detecting = {i.camera_id for i in incidents if i.camera_id and i.status in ACTIVE_INCIDENT_STATUSES}
    per_camera = Counter(i.camera.code or i.camera.name for i in incidents if i.camera)
    online_db = sum(1 for c in cams if c.status == CameraStatus.ONLINE)
    # detection activity timeline: incidents per day for the busiest cameras (real records only)
    top_cams = [name for name, _ in per_camera.most_common(6)]
    activity = {name: dict.fromkeys(buckets, 0) for name in top_cams}
    for i in incidents:
        name = i.camera and (i.camera.code or i.camera.name)
        day = as_utc(i.detection_timestamp).date().isoformat()
        if name in activity and day in activity[name]:
            activity[name][day] += 1
    activity_timeline = [{"camera": n, "points": [{"date": d, "count": c} for d, c in days.items()]}
                         for n, days in activity.items()]

    return {
        "generated_at": now, "range": {"from": start, "to": end, "days": n_days},
        "filters": {"hazard_type": hazard_type, "severity": severity, "camera_id": camera_id},
        "totals": {"incidents": len(incidents), "active": active, "resolved": by_status.get("RESOLVED", 0),
                   "false_alarm": by_status.get("FALSE_ALARM", 0), "alerts": len(alerts)},
        "incidents": {
            "by_hazard": {h.value: by_hazard.get(h.value, 0) for h in HazardType},
            "by_severity": {s.value: by_severity.get(s.value, 0) for s in Severity},
            "by_status": {s.value: by_status.get(s.value, 0) for s in IncidentStatus},
            "over_time": list(per_day.values()),
            "active_vs_resolved": {"active": active, "resolved": by_status.get("RESOLVED", 0),
                                   "false_alarm": by_status.get("FALSE_ALARM", 0)},
        },
        "cameras": {
            "total": len(cams), "online": online_db, "offline": sum(1 for c in cams if c.status == CameraStatus.OFFLINE),
            "error": sum(1 for c in cams if c.status == CameraStatus.ERROR),
            "unknown": sum(1 for c in cams if c.status == CameraStatus.UNKNOWN),
            "detecting_hazards": len(detecting), "stream_status": dict(stream_counts),
            "incidents_per_camera": [{"camera": k, "count": v} for k, v in per_camera.most_common(10)],
            "activity_timeline": activity_timeline,
        },
        "risk": {
            "average": _mean(risk_values), "max": round(max(risk_values), 1) if risk_values else None,
            "scored_incidents": len(risk_values), "distribution": dist,
            "average_by_hazard": {h: _mean(v) for h, v in scored_by_hazard.items()},
            "critical_trend": [{"date": r["date"], "count": r["critical"]} for r in per_day.values()],
            "highest": [{"id": i.id, "hazard_type": i.incident_type.value, "severity": i.severity.value,
                         "risk_score": round(i.risk_score, 1), "status": i.status.value,
                         "camera": i.camera.code or i.camera.name if i.camera else None,
                         "location": i.location.name if i.location else None,
                         "detected_at": as_utc(i.detection_timestamp)} for i in top],
        },
        "response": {
            "acknowledgement": _stats(ack_times), "resolution": _stats(resolve_times),
            "alert_lifecycle": {k: lifecycle.get(k, 0) for k in ("ACTIVE", "ACKNOWLEDGED", "RESOLVED")},
            "incident_status": {s.value: by_status.get(s.value, 0) for s in IncidentStatus},
        },
    }
