"""Seven-camera smart-city demo: idempotent seeding, camera-start helper and a safe reset.

The cameras are *demonstration placements* at real Pune locations: no CCTV hardware exists there. Each plays a
prerecorded clip (synthetic hazard scenes, or the team's real recorded accident clips) through the normal
detection pipeline, so incidents land in the same database as every other incident. Reset only ever removes
incidents produced by the demo detector on demo cameras; manual reports and anything on other cameras stay.
"""
from __future__ import annotations

import logging
from dataclasses import dataclass
from pathlib import Path

from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.app.core.config import Settings
from backend.app.core.enums import CameraStatus, HazardType, IncidentSource, SourceType
from backend.app.core.errors import AppError
from backend.app.core.validators import SourceValidationError, safe_path_within
from backend.app.models import Camera, Incident, Location
from backend.app.services.audit_service import AuditAgent
from backend.app.services.detection_service import DetectionJobManager, DetectionJob, evidence_file

logger = logging.getLogger(__name__)

BROWSER_VIDEO_EXTENSIONS = {".webm", ".mp4"}   # what a <video> tag can be expected to play (H.264 / VP8 / VP9)


@dataclass(frozen=True)
class DemoCameraSpec:
    code: str
    name: str
    location: str
    address: str
    latitude: float
    longitude: float
    scenario: HazardType
    video: str                 # file in data/sample_videos
    fallback_video: str | None = None


# Coordinates were checked against OpenStreetMap (Nominatim) place lookups; the placement is a demonstration.
DEMO_CAMERAS: tuple[DemoCameraSpec, ...] = (
    DemoCameraSpec("CAM-001", "Pune Junction", "Pune Junction area", "Near Pune Railway Station, Pune",
                   18.5290, 73.8735, HazardType.FIRE, "demo_fire_a.webm"),
    DemoCameraSpec("CAM-002", "Hinjewadi Phase 1", "Hinjewadi Phase 1", "Rajiv Gandhi Infotech Park, Hinjawadi, Pune",
                   18.5925, 73.7389, HazardType.SMOKE, "demo_smoke_a.webm"),
    DemoCameraSpec("CAM-003", "Wakad Junction", "Wakad Junction", "Wakad Chowk, Wakad, Pune",
                   18.5924, 73.7612, HazardType.ROAD_ACCIDENT, "team_V4.mp4", "synthetic_accident_demo.webm"),
    DemoCameraSpec("CAM-004", "Kharadi IT Park", "Kharadi IT Park area", "EON IT Park area, Kharadi, Pune",
                   18.5541, 73.9516, HazardType.ELECTRICAL_SPARK, "demo_spark.webm"),
    DemoCameraSpec("CAM-005", "Baner Road", "Baner Road", "Baner Road, Baner, Pune",
                   18.5595, 73.7899, HazardType.FIRE, "demo_fire_b.webm"),
    DemoCameraSpec("CAM-006", "University Road", "University Road", "University Road (SPPU), Pune",
                   18.5528, 73.8266, HazardType.ROAD_ACCIDENT, "team_V7.mp4", "synthetic_accident_demo.webm"),
    DemoCameraSpec("CAM-007", "Hadapsar", "Hadapsar area", "Hadapsar, Pune",
                   18.5270, 73.9278, HazardType.SMOKE, "demo_smoke_b.webm"),
)

SCENARIO_LABEL = {
    HazardType.FIRE: "Fire", HazardType.SMOKE: "Smoke", HazardType.ROAD_ACCIDENT: "Road accident",
    HazardType.ELECTRICAL_SPARK: "Electrical hazard", HazardType.PERSON_FALL: "Person fall",
}


def spec_for(code: str | None) -> DemoCameraSpec | None:
    return next((s for s in DEMO_CAMERAS if s.code == code), None)


def ensure_assets(settings: Settings) -> dict:
    """Make sure every clip the demo cameras need exists (generating the synthetic ones). The team's real accident
    clips are an explicit download step (scripts/setup/fetch_real_clips.py) and are never fetched implicitly."""
    from scripts.setup.generate_accident_video import generate as generate_accident
    from scripts.setup.generate_hazard_videos import ensure as ensure_hazard_clips

    sample = settings.sample_video_path
    sample.mkdir(parents=True, exist_ok=True)
    written = [p.name for p in ensure_hazard_clips(sample)]
    fallback = sample / "synthetic_accident_demo.webm"
    if not fallback.is_file():
        generate_accident(fallback)
        written.append(fallback.name)
    real = all((sample / s.video).is_file() for s in DEMO_CAMERAS if s.scenario == HazardType.ROAD_ACCIDENT)
    return {"generated": written, "real_accident_clips": real}


def _resolve_video(settings: Settings, spec: DemoCameraSpec) -> str:
    sample = settings.sample_video_path
    if (sample / spec.video).is_file():
        return spec.video
    if spec.fallback_video and (sample / spec.fallback_video).is_file():
        return spec.fallback_video
    return spec.video


def seed_cameras(db: Session, settings: Settings) -> list[Camera]:
    """Create (or refresh) the seven demo cameras and their locations. Idempotent: keyed on the camera code,
    never creates duplicates and never touches incidents. Returns the cameras in code order."""
    out: list[Camera] = []
    for spec in DEMO_CAMERAS:
        loc = db.scalars(select(Location).where(Location.name == spec.location)).first()
        if loc is None:
            loc = Location(name=spec.location, address=spec.address, latitude=spec.latitude, longitude=spec.longitude)
            db.add(loc)
            db.flush()
        cam = db.scalars(select(Camera).where(Camera.code == spec.code)).first()
        video = _resolve_video(settings, spec)
        playable = (settings.sample_video_path / video).is_file()
        if cam is None:
            cam = db.scalars(select(Camera).where(Camera.name == spec.name)).first()   # name taken by an old camera?
            if cam is not None and cam.code is not None:
                cam = None
        if cam is None:
            cam = Camera(name=spec.name, code=spec.code, source_type=SourceType.FILE, source_uri=video,
                         location_id=loc.id, scenario=spec.scenario.value, is_demo=True,
                         status=CameraStatus.ONLINE if playable else CameraStatus.OFFLINE,
                         last_error=None if playable else f"video file {video} is missing")
            db.add(cam)
        else:
            cam.code, cam.scenario, cam.is_demo, cam.location_id = spec.code, spec.scenario.value, True, loc.id
            if cam.source_type == SourceType.FILE:
                cam.source_uri = video
            if cam.status in (CameraStatus.UNKNOWN, CameraStatus.OFFLINE):
                cam.status = CameraStatus.ONLINE if playable else CameraStatus.OFFLINE
        out.append(cam)
    db.commit()
    return out


def demo_cameras(db: Session) -> list[Camera]:
    return list(db.scalars(select(Camera).where(Camera.is_demo.is_(True)).order_by(Camera.code, Camera.id)))


def hazards_for(settings: Settings, cam: Camera, requested: list[HazardType] | None) -> list[HazardType] | None:
    """Hazards a camera job reports: explicit request > the demo camera's scenario > CAMERA_HAZARDS setting."""
    if requested:
        return requested
    if cam.hazard_types:  # configured on the camera by an administrator
        configured = []
        for value in cam.hazard_types.split(","):
            try:
                configured.append(HazardType(value))
            except ValueError:
                pass
        if configured:
            return configured
    if cam.scenario:
        try:
            return [HazardType(cam.scenario)]
        except ValueError:
            pass
    return settings.camera_hazard_map.get(cam.name)


def start_camera_job(settings: Settings, jobs: DetectionJobManager, cam: Camera,
                     hazards: list[HazardType] | None = None) -> DetectionJob:
    if not cam.detection_enabled:
        raise AppError(409, "DETECTION_DISABLED", f"detection is switched off for {cam.name}; enable it first")
    uri = cam.source_uri
    if cam.source_type == SourceType.FILE:
        try:
            uri = str(safe_path_within(settings.sample_video_path, cam.source_uri))
        except SourceValidationError as exc:
            raise AppError(422, "INVALID_CAMERA_SOURCE", str(exc))
        if not Path(uri).is_file():
            raise AppError(422, "VIDEO_UNAVAILABLE", f"the video file for {cam.name} is missing")
    return jobs.submit(kind="camera", source_type=cam.source_type, source_uri=uri, source_label=cam.name,
                       camera_id=cam.id, hazards=hazards_for(settings, cam, hazards),
                       confirm_collisions=settings.confirms_collisions_for(cam.name, cam.source_type.value, cam.source_uri))


def start_demo(db: Session, settings: Settings, jobs: DetectionJobManager) -> dict:
    """Seed (idempotent) and start monitoring on every demo camera that is not already being monitored."""
    assets = ensure_assets(settings)
    cams = seed_cameras(db, settings)
    started, skipped = [], []
    for cam in cams:
        if jobs.active_for_camera(cam.id):
            skipped.append({"camera": cam.code, "reason": "already monitoring"})
            continue
        try:
            started.append({"camera": cam.code, "job_id": start_camera_job(settings, jobs, cam).id})
        except AppError as exc:
            skipped.append({"camera": cam.code, "reason": exc.message})
    return {"started": started, "skipped": skipped, **assets}


def stop_demo(db: Session, jobs: DetectionJobManager) -> dict:
    stopped = []
    for cam in demo_cameras(db):
        job = jobs.active_for_camera(cam.id)
        if job is not None:
            jobs.stop(job.id)
            stopped.append(cam.code)
    return {"stopped": stopped}


def reset_demo(db: Session, settings: Settings, jobs: DetectionJobManager, user_id: int | None = None) -> dict:
    """Stop demo-camera jobs and delete ONLY demo-detector incidents recorded on demo cameras (with their
    detections, alerts and recommendations). Manual reports, model incidents and other cameras are untouched.
    The cameras themselves stay and return to a clean, not-monitoring state."""
    stop_demo(db, jobs)
    cams = demo_cameras(db)
    ids = [c.id for c in cams]
    doomed = list(db.scalars(select(Incident).where(Incident.camera_id.in_(ids),
                                                    Incident.source == IncidentSource.DEMO_HEURISTIC))) if ids else []
    for inc in doomed:
        try:
            evidence_file(settings, inc.id).unlink(missing_ok=True)
        except OSError:
            logger.warning("could not remove evidence file of incident %s", inc.id)
        db.delete(inc)           # cascades to detections, alerts and response actions
    for cam in cams:
        cam.last_seen_at, cam.last_error = None, None
        spec = spec_for(cam.code)
        playable = spec is not None and (settings.sample_video_path / _resolve_video(settings, spec)).is_file()
        cam.status = CameraStatus.ONLINE if playable else CameraStatus.OFFLINE
    AuditAgent(db).record("DEMO_RESET", "demo", f"demo reset: {len(doomed)} demo incident(s) removed from "
                          f"{len(cams)} demo camera(s)", user_id=user_id)
    db.commit()
    return {"incidents_removed": len(doomed), "cameras_reset": len(cams)}


# ------------------------------------------------------------------ camera presentation helpers
def video_info(settings: Settings, cam: Camera) -> tuple[bool, str | None]:
    """(playable in a browser <video>, honest description of the footage)."""
    if cam.source_type != SourceType.FILE:
        return False, "Live webcam/RTSP source (not previewed in the browser)"
    path = settings.sample_video_path / cam.source_uri
    ok = path.is_file() and path.suffix.lower() in BROWSER_VIDEO_EXTENSIONS
    name = path.name
    if name.startswith("team_"):
        label = "Prerecorded real CCTV clip (team's CCTVAccidentDetection repository), played as a demo feed, not live"
    elif name.startswith(("demo_", "synthetic_")):
        label = "Synthetic computer-generated clip, not real footage and not a live feed"
    else:
        label = "Prerecorded video file, not a live feed"
    return ok, label if ok or path.is_file() else "Video file missing"


def detection_method(scenario: str | None, model_info: dict) -> str | None:
    if not scenario:
        return None
    demo = model_info.get("is_demo", True)
    clf = (model_info.get("accident_classifier") or {}).get("state")
    trained = "" if demo else "Trained model. "
    if scenario == HazardType.ROAD_ACCIDENT.value:
        stage2 = ("candidates confirmed by the team's DenseNet-201 + ANN classifier (ACTIVE)" if clf == "ACTIVE"
                  else f"classifier {clf or 'unavailable'}: candidates are NOT confirmed")
        return ("Demo heuristic: motion blobs + the reference AABB collision test, " + stage2
                + ". YOLOv4 stage not available (weights not published).")
    return trained + {
        HazardType.FIRE.value: "Demo heuristic: flame-colour regions (HSV). Not a trained fire model.",
        HazardType.SMOKE.value: "Demo heuristic: moving, low-saturation, low-texture grey region. Not a trained smoke model.",
        HazardType.ELECTRICAL_SPARK.value: "Demo heuristic: flickering white-hot core with warm halo. Not a trained model.",
    }.get(scenario, "Demo heuristic")
