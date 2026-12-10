"""Computer-vision endpoints: live stream + state, tracked objects, map, dashboard stats, evidence files, operator
actions, webcam discovery. Everything is read from the running jobs or the database; nothing here is simulated."""
from __future__ import annotations

import glob
import time
from collections.abc import Iterator

import cv2
from fastapi import APIRouter, Depends, Query
from fastapi.responses import FileResponse, Response, StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from backend.app.api.deps import get_app_settings, get_current_user, get_job_manager, get_media_user, require_role
from backend.app.core.config import Settings
from backend.app.core.enums import (
    ACTIVE_INCIDENT_STATUSES, HazardType, IncidentStatus, JobStatus, OperatorActionType, Severity, UserRole,
    VerificationStatus,
)
from backend.app.core.errors import AppError
from backend.app.database.connection import get_db
from backend.app.models import Camera, Incident, IncidentEvidence, OperatorAction, TrackedObject, User
from backend.app.models.base import utcnow
from backend.app.services.audit_service import AuditAgent
from backend.app.services.detection_service import DetectionJobManager, model_status_summary
from backend.app.services.demo_service import start_camera_job
from backend.app.services.events import hub
from backend.app.services.incident_service import ALLOWED_TRANSITIONS, IncidentManagementAgent
from backend.app.vision.evidence import EvidenceStore
from backend.app.vision.models import system_info

router = APIRouter(tags=["vision"])
_MAX_STREAMS = 6
_open_streams = 0

LIMITATIONS = [
    "Accident detection is a RULE-BASED candidate engine over tracked vehicles (contact + sudden stop / stationary "
    "aftermath). It is not a validated accident classifier; it produces false alarms and misses crashes. Every "
    "candidate needs human verification.",
    "Fire and smoke detection use a third-party YOLOv8n model fine-tuned on the D-Fire dataset (reported mAP50-95 0.43); "
    "expect false alarms (lights, sun glare, fog) and misses (small/distant fire).",
    "Vehicle detection uses COCO-trained YOLOv8s; small, distant, occluded or night-time vehicles are missed or get new "
    "track ids.",
    "Speeds are image-space only (no camera calibration): no km/h value is reported.",
    "Risk scores and severity bands are prototype categories, not validated measures of real-world danger.",
]


# ------------------------------------------------------------------ status / system
@router.get("/vision/status")
def vision_status(jobs: DetectionJobManager = Depends(get_job_manager), settings: Settings = Depends(get_app_settings),
                  _: User = Depends(get_current_user)):
    return {
        "model": model_status_summary(jobs.provider),
        "system": system_info(),
        "settings": {
            "device": settings.vision_device, "imgsz": settings.vision_imgsz, "frame_stride": settings.vision_frame_stride,
            "vehicle_confidence": settings.vehicle_confidence, "fire_confidence": settings.fire_confidence,
            "smoke_confidence": settings.smoke_confidence, "tracker_high_thresh": settings.tracker_high_thresh,
            "max_concurrent_jobs": settings.max_concurrent_jobs, "clip_pre_seconds": settings.clip_pre_seconds,
            "clip_post_seconds": settings.clip_post_seconds,
            "severity_bands": {"low_max": settings.vision_band_low_max, "medium_max": settings.vision_band_medium_max,
                               "high_max": settings.vision_band_high_max},
            "evidence_retention_days": settings.evidence_retention_days,
        },
        "limitations": LIMITATIONS,
        "active_jobs": sum(1 for j in jobs.list() if j.is_active),
    }


@router.get("/vision/webcams")
def list_webcams(_: User = Depends(require_role(UserRole.OPERATOR))):
    """Local cameras the server can open (OpenCV index). Probing opens each device briefly and releases it."""
    candidates = sorted({int(p.rsplit("video", 1)[-1]) for p in glob.glob("/dev/video*") if p.rsplit("video", 1)[-1].isdigit()}) \
        or list(range(3))
    found = []
    for idx in candidates[:8]:
        cap = cv2.VideoCapture(idx)
        try:
            if cap.isOpened():
                ok, frame = cap.read()
                if ok and frame is not None:
                    found.append({"index": idx, "width": int(frame.shape[1]), "height": int(frame.shape[0])})
        finally:
            cap.release()
    return {"webcams": found, "probed": candidates[:8]}


# ------------------------------------------------------------------ live state / stream
class RenderUpdate(BaseModel):
    show_trails: bool | None = None
    show_confidence: bool | None = None
    highlight_id: int | None = Field(default=None, description="track id to emphasise; -1 clears it")


@router.get("/vision/jobs/{job_id}/state")
def job_state(job_id: str, jobs: DetectionJobManager = Depends(get_job_manager), _: User = Depends(get_current_user)):
    job = jobs.get(job_id)
    a = job.analysis or {}
    return {"job": {"id": job.id, "status": job.status.value, "source": job.source_label, "source_type": job.source_type.value,
                    "camera_id": job.camera_id, "is_vision": job.is_vision, "video_time_s": job.video_time_s,
                    "reconnecting": job.reconnecting, "incident_ids": job.incident_ids, "error": job.error_message},
            "fps": a.get("fps"), "counts": a.get("counts"), "tracks": a.get("tracks", []),
            "render": {"show_trails": job.render.show_trails, "show_confidence": job.render.show_confidence,
                       "highlight_id": job.render.highlight_id}}


@router.patch("/vision/jobs/{job_id}/render")
def set_render(job_id: str, body: RenderUpdate, jobs: DetectionJobManager = Depends(get_job_manager),
               _: User = Depends(require_role(UserRole.OPERATOR))):
    job = jobs.get(job_id)
    if body.show_trails is not None:
        job.render.show_trails = body.show_trails
    if body.show_confidence is not None:
        job.render.show_confidence = body.show_confidence
    if body.highlight_id is not None:
        job.render.highlight_id = None if body.highlight_id < 0 else body.highlight_id
    return job_state(job_id, jobs)


@router.get("/vision/jobs/{job_id}/stream", responses={200: {"content": {"multipart/x-mixed-replace": {}}}})
def job_stream(job_id: str, max_fps: float = Query(10.0, gt=0, le=25), jobs: DetectionJobManager = Depends(get_job_manager),
               _: User = Depends(get_media_user)):
    """Annotated frames as MJPEG (<img src=...?access_token=...>). Bandwidth is bounded by ``max_fps``; only frames the
    detector actually analysed are sent, and a frame is never sent twice."""
    global _open_streams
    job = jobs.get(job_id)
    if _open_streams >= _MAX_STREAMS:
        raise AppError(429, "TOO_MANY_STREAMS", f"at most {_MAX_STREAMS} live video streams at once")
    _open_streams += 1

    def frames() -> Iterator[bytes]:
        global _open_streams
        last, gap = -1, 1.0 / max_fps
        try:
            idle_since = time.monotonic()
            while True:
                jpeg, seq = job.snapshot_jpeg, job.snapshot_seq
                if jpeg is not None and seq != last:
                    last = seq
                    idle_since = time.monotonic()
                    yield b"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: " + str(len(jpeg)).encode() + b"\r\n\r\n" + jpeg + b"\r\n"
                    time.sleep(gap)
                    continue
                if not job.is_active and (jpeg is None or seq == last):
                    return
                if time.monotonic() - idle_since > 120:
                    return
                time.sleep(0.03)
        finally:
            _open_streams -= 1

    return StreamingResponse(frames(), media_type="multipart/x-mixed-replace; boundary=frame",
                             headers={"Cache-Control": "no-store"})


# ------------------------------------------------------------------ cameras: start / stop aliases
@router.post("/cameras/{camera_id}/start", status_code=202, tags=["cameras"])
def camera_start(camera_id: int, db: Session = Depends(get_db), settings: Settings = Depends(get_app_settings),
                 jobs: DetectionJobManager = Depends(get_job_manager), _: User = Depends(require_role(UserRole.OPERATOR))):
    cam = db.get(Camera, camera_id)
    if cam is None:
        raise AppError(404, "NOT_FOUND", f"camera {camera_id} not found")
    return start_camera_job(settings, jobs, cam, None).as_dict()


@router.post("/cameras/{camera_id}/stop", tags=["cameras"])
def camera_stop(camera_id: int, jobs: DetectionJobManager = Depends(get_job_manager),
                _: User = Depends(require_role(UserRole.OPERATOR))):
    active = jobs.active_for_camera(camera_id)
    if active is None:
        raise AppError(409, "JOB_NOT_RUNNING", f"camera {camera_id} is not being monitored")
    return jobs.stop(active.id).as_dict()


# ------------------------------------------------------------------ tracked objects / map / stats
@router.get("/objects/tracked")
def tracked_objects(job_id: str | None = None, camera_id: int | None = None, incident_id: int | None = None,
                    limit: int = Query(100, ge=1, le=500), db: Session = Depends(get_db),
                    jobs: DetectionJobManager = Depends(get_job_manager), _: User = Depends(get_current_user)):
    """Live objects of running jobs (``live``) and the objects stored with incidents (``recorded``)."""
    live = []
    for j in jobs.list():
        if not j.is_active or (job_id and j.id != job_id) or (camera_id and j.camera_id != camera_id):
            continue
        for t in (j.analysis or {}).get("tracks", []):
            live.append({**t, "job_id": j.id, "camera_id": j.camera_id})
    q = select(TrackedObject).order_by(TrackedObject.id.desc()).limit(limit)
    if camera_id:
        q = q.where(TrackedObject.camera_id == camera_id)
    if incident_id:
        q = q.where(TrackedObject.incident_id == incident_id)
    recorded = [{"id": t.id, "incident_id": t.incident_id, "camera_id": t.camera_id, "tracker_id": t.tracker_id,
                 "object_class": t.object_class, "first_seen": t.first_seen, "last_seen": t.last_seen,
                 "tracking_metadata": t.tracking_metadata} for t in db.scalars(q)]
    return {"live": live, "recorded": recorded}


@router.get("/map/incidents")
def map_incidents(include_closed: bool = False, db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    """Cameras and incidents that have coordinates. Incidents inherit their camera's location; none is invented."""
    cams = [{"id": c.id, "name": c.name, "status": c.status.value, "source_type": c.source_type.value,
             "location": c.location.name, "latitude": c.location.latitude, "longitude": c.location.longitude}
            for c in db.scalars(select(Camera)) if c.location and c.location.latitude is not None
            and c.location.longitude is not None]
    q = select(Incident)
    if not include_closed:
        q = q.where(Incident.status.in_(ACTIVE_INCIDENT_STATUSES))
    incidents = [{"id": i.id, "hazard_type": i.incident_type.value, "severity": i.severity.value,
                  "risk_score": i.risk_score, "status": i.status.value, "verification_status": i.verification_status,
                  "camera_id": i.camera_id, "location": i.location.name, "latitude": i.location.latitude,
                  "longitude": i.location.longitude, "detected_at": i.detection_timestamp}
                 for i in db.scalars(q.order_by(Incident.id.desc()).limit(500))
                 if i.location and i.location.latitude is not None and i.location.longitude is not None]
    return {"cameras": cams, "incidents": incidents}


@router.get("/dashboard/stats")
def dashboard_stats(db: Session = Depends(get_db), jobs: DetectionJobManager = Depends(get_job_manager),
                    _: User = Depends(get_current_user)):
    all_jobs = jobs.list()
    active_jobs = [j for j in all_jobs if j.is_active]
    active = Incident.status.in_(ACTIVE_INCIDENT_STATUSES)

    def n(*where) -> int:
        return db.scalar(select(func.count(Incident.id)).where(*where)) or 0

    return {
        "total_cameras": db.scalar(select(func.count(Camera.id))) or 0,
        "active_cameras": len({j.camera_id for j in active_jobs if j.camera_id}),
        "active_jobs": len(active_jobs),
        # distinct tracker ids seen by each job's vehicle tracker (per stream; ids are not unique across streams)
        "vehicles_tracked": sum((j.analysis or {}).get("counts", {}).get("vehicles_tracked_total", 0) for j in all_jobs),
        "vehicles_in_view": sum((j.analysis or {}).get("counts", {}).get("vehicles_in_view", 0) for j in active_jobs),
        "active_accidents": n(Incident.incident_type == HazardType.ROAD_ACCIDENT, active),
        "fire_detections": n(Incident.incident_type == HazardType.FIRE, active),
        "smoke_detections": n(Incident.incident_type == HazardType.SMOKE, active),
        "critical_incidents": n(Incident.severity == Severity.CRITICAL, active),
        "unverified_incidents": n(Incident.verification_status == VerificationStatus.UNVERIFIED.value, active),
        "generated_at": utcnow(),
    }


# ------------------------------------------------------------------ evidence
def _store(settings: Settings) -> EvidenceStore:
    return EvidenceStore(settings.incidents_path)


@router.get("/incidents/{incident_id}/evidence/files")
def evidence_files(incident_id: int, db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    from backend.app.api.v1.incidents import evidence_out
    IncidentManagementAgent(db).get(incident_id)
    rows = db.scalars(select(IncidentEvidence).where(IncidentEvidence.incident_id == incident_id)).all()
    return {"incident_id": incident_id, "evidence": [evidence_out(incident_id, e) for e in rows]}


@router.get("/incidents/{incident_id}/evidence/{kind}")
def evidence_file_by_kind(incident_id: int, kind: str, db: Session = Depends(get_db),
                          settings: Settings = Depends(get_app_settings), _: User = Depends(get_media_user)):
    """``kind``: original | annotated | clip | metadata. Paths come from the database and are re-checked to stay inside
    the evidence folder."""
    column = {"original": "original_image_path", "annotated": "annotated_image_path", "clip": "video_clip_path",
              "metadata": "metadata_path"}.get(kind)
    if column is None:
        raise AppError(404, "NOT_FOUND", "kind must be original, annotated, clip or metadata")
    IncidentManagementAgent(db).get(incident_id)
    ev = db.scalars(select(IncidentEvidence).where(IncidentEvidence.incident_id == incident_id)
                    .order_by(IncidentEvidence.id)).first()
    rel = getattr(ev, column) if ev else None
    path = _store(settings).resolve(rel) if rel else None
    if path is None:
        raise AppError(404, "EVIDENCE_NOT_AVAILABLE", f"no {kind} evidence stored for incident {incident_id}")
    media = {".jpg": "image/jpeg", ".webm": "video/webm", ".mp4": "video/mp4", ".json": "application/json"}[path.suffix]
    return FileResponse(path, media_type=media, headers={"Cache-Control": "no-store"})


# ------------------------------------------------------------------ operator actions
class OperatorActionIn(BaseModel):
    action: OperatorActionType
    notes: str | None = Field(default=None, max_length=1000)


@router.get("/incidents/{incident_id}/operator-actions")
def list_operator_actions(incident_id: int, db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    from backend.app.api.v1.incidents import operator_action_out
    IncidentManagementAgent(db).get(incident_id)
    rows = db.scalars(select(OperatorAction).where(OperatorAction.incident_id == incident_id)
                      .order_by(OperatorAction.id)).all()
    return [operator_action_out(a) for a in rows]


@router.post("/incidents/{incident_id}/operator-actions", status_code=201)
def operator_action(incident_id: int, body: OperatorActionIn, db: Session = Depends(get_db),
                    user: User = Depends(require_role(UserRole.OPERATOR))):
    """Verify, mark false positive, resolve, reopen or add a note. Every action is recorded with its notes. Nothing is
    dispatched and no emergency service is contacted."""
    from backend.app.api.v1.incidents import operator_action_out
    agent = IncidentManagementAgent(db)
    inc = agent.get(incident_id)
    act = body.action
    if act == OperatorActionType.NOTE and not (body.notes and body.notes.strip()):
        raise AppError(422, "VALIDATION_ERROR", "a note action needs notes")

    def move(to: IncidentStatus) -> None:
        if inc.status != to:
            if to not in ALLOWED_TRANSITIONS[inc.status]:
                raise AppError(409, "INVALID_STATUS_TRANSITION", f"cannot change status from {inc.status.value} to {to.value}")
            inc.status = to
            inc.resolved_at = utcnow() if to in (IncidentStatus.RESOLVED, IncidentStatus.FALSE_ALARM) else None

    if act == OperatorActionType.VERIFY:
        inc.verification_status = VerificationStatus.VERIFIED.value
        if inc.status in (IncidentStatus.OPEN, IncidentStatus.UNDER_REVIEW):
            move(IncidentStatus.ACKNOWLEDGED)
    elif act == OperatorActionType.FALSE_POSITIVE:
        inc.verification_status = VerificationStatus.FALSE_POSITIVE.value
        move(IncidentStatus.FALSE_ALARM)
    elif act == OperatorActionType.RESOLVE:
        move(IncidentStatus.RESOLVED)
    elif act == OperatorActionType.REOPEN:
        move(IncidentStatus.OPEN)
        inc.verification_status = VerificationStatus.UNVERIFIED.value
    row = OperatorAction(incident_id=incident_id, user_id=user.id, action=act.value,
                         operator_notes=(body.notes or "").strip() or None)
    db.add(row)
    AuditAgent(db).record("OPERATOR_ACTION", "vision", f"operator action {act.value}"
                          + (f": {body.notes.strip()}" if body.notes and body.notes.strip() else ""),
                          user_id=user.id, entity_type="incident", entity_id=incident_id)
    db.commit()
    db.refresh(row)
    hub.publish("incident.updated", incident_id=incident_id, camera_id=inc.camera_id, severity=inc.severity.value,
                verification_status=inc.verification_status)
    return {**operator_action_out(row), "incident_status": inc.status.value,
            "verification_status": inc.verification_status}
