from __future__ import annotations

import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, Depends, Query, Response
from fastapi.responses import FileResponse
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, selectinload

from backend.app.api.deps import get_app_settings, get_current_user, get_hls, get_job_manager, get_media_user, require_role
from backend.app.core.config import Settings
from backend.app.core.enums import ACTIVE_INCIDENT_STATUSES, CameraStatus, SourceType, UserRole
from backend.app.core.errors import AppError, conflict, not_found
from backend.app.core.validators import SourceValidationError, mask_credentials, safe_path_within, validate_source
from backend.app.database.connection import get_db
from backend.app.models import Alert, Camera, Incident, Location, User
from backend.app.schemas.camera import CameraCreate, CameraOut, CameraTest, CameraUpdate, LocationCreate, LocationOut, LocationUpdate
from backend.app.services.audit_service import AuditAgent
from backend.app.services.demo_service import detection_method, video_info
from backend.app.services.camera_status import current_hazard, detector_label, stream_status
from backend.app.services.detection_service import DetectionJobManager, resolve_source_uri
from backend.app.services.events import hub
from backend.app.services.hls import PLAYLIST, SAFE_NAME, HlsManager
from backend.app.ai.video_source import VideoSource, VideoSourceError

router = APIRouter(tags=["cameras"])


def _validated_uri(settings: Settings, source_type: SourceType, uri: str) -> str:
    try:
        return validate_source(source_type, uri, sample_dir=settings.sample_video_path,
                               allowed_ext=settings.allowed_video_extensions)
    except SourceValidationError as exc:
        raise AppError(422, "INVALID_CAMERA_SOURCE", str(exc))


def _get_camera(db: Session, camera_id: int) -> Camera:
    cam = db.scalars(select(Camera).where(Camera.id == camera_id).options(selectinload(Camera.location))).first()
    if cam is None:
        raise not_found("camera", camera_id)
    return cam


def _check_location(db: Session, location_id: int | None) -> None:
    if location_id is not None and db.get(Location, location_id) is None:
        raise not_found("location", location_id)


def _out(cam: Camera, jobs: DetectionJobManager, db: Session | None = None, settings: Settings | None = None,
         active: dict[int, int] | None = None, model_info: dict | None = None,
         alert_counts: dict[int, int] | None = None, hls: HlsManager | None = None) -> CameraOut:
    job = jobs.active_for_camera(cam.id)
    latest = job or jobs.latest_for_camera(cam.id)
    status = {"QUEUED": "ANALYSING", "RUNNING": "ANALYSING", "COMPLETED": "COMPLETED",
              "STOPPED": "STOPPED", "FAILED": "FAILED"}.get(latest.status.value, "IDLE") if latest else "IDLE"
    extra: dict = {"detection_status": status}
    if settings is not None:
        playable, label = video_info(settings, cam)
        extra.update(video_available=playable, video_label=label,
                     video_url=f"/api/v1/cameras/{cam.id}/video" if playable else None)
        if model_info is None:
            model_info = jobs.provider.get()[1].as_dict()
        extra["detection_method"] = detection_method(cam.scenario, model_info)
    if active is None and db is not None:
        active = _active_counts(db)
    extra["active_incidents"] = (active or {}).get(cam.id, 0)
    if model_info is None:
        model_info = jobs.provider.get()[1].as_dict()
    if alert_counts is None and db is not None:
        alert_counts = _alert_counts(db)
    status_now = stream_status(cam, job, latest)
    extra.update(
        stream_status=status_now, stream_label=_stream_label(cam, status_now, latest),
        last_frame_at=(latest.last_frame_at if latest and latest.last_frame_at else cam.last_seen_at),
        current_hazard=current_hazard(job), alerts_generated=(alert_counts or {}).get(cam.id, 0),
        reconnecting=bool(job and job.reconnecting), detector=detector_label(model_info),
        hls_available=bool(hls and cam.source_type == SourceType.RTSP and hls.available()),
        hls_active=bool(hls and hls.status(cam.id)["active"]))
    return CameraOut.from_camera(cam, job.id if job else None, **extra)


def _stream_label(cam: Camera, status: str, latest) -> str:
    if status == "LIVE":
        return "Live camera: connected and delivering frames"
    if status == "DEMO":
        return "Demo footage: a prerecorded clip, not a live camera"
    if status == "PROCESSING":
        return "Connecting: no frame received yet"
    if status == "ERROR":
        return (cam.last_error or (latest.error_message if latest else None) or "Processing failed")
    if latest is not None and latest.reconnecting:
        return "Connection lost; retrying"
    return cam.last_error or "Not connected (monitoring is not running)"


def _alert_counts(db: Session) -> dict[int, int]:
    return dict(db.execute(select(Incident.camera_id, func.count(Alert.id))
                           .join(Incident, Alert.incident_id == Incident.id)
                           .where(Incident.camera_id.is_not(None)).group_by(Incident.camera_id)).all())


def _active_counts(db: Session) -> dict[int, int]:
    return dict(db.execute(select(Incident.camera_id, func.count(Incident.id))
                           .where(Incident.status.in_(ACTIVE_INCIDENT_STATUSES), Incident.camera_id.is_not(None))
                           .group_by(Incident.camera_id)).all())


# ------------------------------------------------------------------ cameras
@router.get("/cameras", response_model=list[CameraOut])
def list_cameras(status: CameraStatus | None = Query(None),
                 stream: Literal["LIVE", "DEMO", "PROCESSING", "OFFLINE", "ERROR"] | None = Query(
                     None, description="filter by derived stream status"), db: Session = Depends(get_db),
                 jobs: DetectionJobManager = Depends(get_job_manager), settings: Settings = Depends(get_app_settings),
                 hls: HlsManager = Depends(get_hls), _: User = Depends(get_current_user)):
    q = select(Camera).options(selectinload(Camera.location)).order_by(Camera.id)
    if status is not None:
        q = q.where(Camera.status == status)
    active, info, alerts = _active_counts(db), jobs.provider.get()[1].as_dict(), _alert_counts(db)
    cams = [_out(c, jobs, db, settings, active, info, alerts, hls) for c in db.scalars(q)]
    return [c for c in cams if stream is None or c.stream_status == stream]


@router.post("/cameras", response_model=CameraOut, status_code=201)
def create_camera(body: CameraCreate, db: Session = Depends(get_db), settings: Settings = Depends(get_app_settings),
                  jobs: DetectionJobManager = Depends(get_job_manager), hls: HlsManager = Depends(get_hls),
                  user: User = Depends(require_role(UserRole.ADMIN))):
    uri = _validated_uri(settings, body.source_type, body.source_uri)
    _check_location(db, body.location_id)
    location_id = body.location_id
    if location_id is None and body.latitude is not None and body.longitude is not None:
        location_id = _new_location(db, body.name.strip(), body.latitude, body.longitude, body.address).id
    elif (body.latitude is None) != (body.longitude is None):
        raise AppError(422, "INVALID_COORDINATES", "send latitude and longitude together")
    cam = Camera(name=body.name.strip(), source_type=body.source_type, source_uri=uri, location_id=location_id,
                 detection_enabled=body.detection_enabled,
                 hazard_types=",".join(h.value for h in body.hazard_types) if body.hazard_types else None)
    db.add(cam)
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        raise conflict("CAMERA_NAME_EXISTS", f"a camera named '{body.name}' already exists")
    AuditAgent(db).record("CAMERA_CREATED", "cameras", f"camera '{cam.name}' ({cam.source_type.value} "
                          f"{mask_credentials(uri)})", user_id=user.id, entity_type="camera", entity_id=cam.id)
    db.commit()
    hub.publish("camera.updated", camera_id=cam.id)
    return _out(_get_camera(db, cam.id), jobs, db, settings, hls=hls)


@router.post("/cameras/test", tags=["cameras"], summary="Test a camera source before saving it")
def test_new_source(body: CameraTest, settings: Settings = Depends(get_app_settings),
                    user: User = Depends(require_role(UserRole.ADMIN))) -> dict:
    uri = _validated_uri(settings, body.source_type, body.source_uri)
    return _probe(settings, body.source_type, uri)


@router.post("/cameras/{camera_id}/test", summary="Test the saved camera's connection")
def test_camera(camera_id: int, db: Session = Depends(get_db), settings: Settings = Depends(get_app_settings),
                jobs: DetectionJobManager = Depends(get_job_manager),
                _: User = Depends(require_role(UserRole.OPERATOR))) -> dict:
    """Opens the source, reads one frame and closes it again. The stored URL never appears in the answer."""
    cam = _get_camera(db, camera_id)
    job = jobs.active_for_camera(camera_id)
    if job is not None and cam.source_type != SourceType.FILE:
        status_now = stream_status(cam, job, job)
        return {"ok": status_now == "LIVE", "status": status_now, "checked_at": datetime.now(timezone.utc),
                "message": "Monitoring is running; status taken from the active stream (no second connection opened)."}
    uri = cam.source_uri
    if cam.source_type == SourceType.FILE:
        try:
            uri = str(safe_path_within(settings.sample_video_path, cam.source_uri))
        except SourceValidationError as exc:
            return {"ok": False, "status": "ERROR", "message": str(exc), "checked_at": datetime.now(timezone.utc)}
    return _probe(settings, cam.source_type, uri)


def _probe(settings: Settings, source_type: SourceType, uri: str) -> dict:
    """Connection test: open, decode one frame, release. Reports honest status; never returns the raw URI."""
    started = time.monotonic()
    result: dict = {"checked_at": datetime.now(timezone.utc)}
    try:
        if source_type == SourceType.FILE:
            path = safe_path_within(settings.sample_video_path, uri) if not Path(uri).is_absolute() else Path(uri)
            src = VideoSource(source_type, str(path))
        else:
            src = VideoSource(source_type, resolve_source_uri(uri), open_timeout_ms=4000)
        with src:
            result.update(ok=True, status="DEMO" if source_type == SourceType.FILE else "LIVE",
                          width=src.width, height=src.height, fps=round(src.fps, 1),
                          message=("Prerecorded file opened; it is demo footage, not a live camera."
                                   if source_type == SourceType.FILE else "Connected and a frame was decoded."))
    except VideoSourceError as exc:
        result.update(ok=False, status="OFFLINE" if exc.code in ("CAMERA_UNAVAILABLE", "STREAM_LOST") else "ERROR",
                      code=exc.code, message=exc.message)
    except (SourceValidationError, ValueError) as exc:
        result.update(ok=False, status="ERROR", message=str(exc))
    result["latency_ms"] = round((time.monotonic() - started) * 1000)
    return result


def _new_location(db: Session, camera_name: str, lat: float, lon: float, address: str | None) -> Location:
    base, n = f"{camera_name} site", 1
    name = base
    while db.scalar(select(Location.id).where(Location.name == name)) is not None:
        n += 1
        name = f"{base} {n}"
    loc = Location(name=name, address=(address or "").strip() or None, latitude=lat, longitude=lon)
    db.add(loc)
    db.flush()
    return loc


@router.get("/cameras/{camera_id}", response_model=CameraOut)
def get_camera(camera_id: int, db: Session = Depends(get_db), jobs: DetectionJobManager = Depends(get_job_manager),
               settings: Settings = Depends(get_app_settings), hls: HlsManager = Depends(get_hls),
               _: User = Depends(get_current_user)):
    return _out(_get_camera(db, camera_id), jobs, db, settings, hls=hls)


@router.get("/cameras/{camera_id}/video", responses={200: {"content": {"video/*": {}}}})
def camera_video(camera_id: int, db: Session = Depends(get_db), settings: Settings = Depends(get_app_settings),
                 _: User = Depends(get_media_user)):
    """The camera's prerecorded clip for the browser preview (supports HTTP Range, so it can be paused and
    scrubbed). Only FILE cameras have one; the path is resolved inside the sample-video folder."""
    cam = _get_camera(db, camera_id)
    playable, _label = video_info(settings, cam)
    if cam.source_type != SourceType.FILE or not playable:
        raise not_found("video for camera", camera_id)
    try:
        path = safe_path_within(settings.sample_video_path, cam.source_uri)
    except SourceValidationError:
        raise not_found("video for camera", camera_id)
    media = "video/webm" if path.suffix.lower() == ".webm" else "video/mp4"
    return FileResponse(path, media_type=media, headers={"Cache-Control": "private, max-age=300"})


@router.put("/cameras/{camera_id}", response_model=CameraOut)
def update_camera(camera_id: int, body: CameraUpdate, db: Session = Depends(get_db),
                  settings: Settings = Depends(get_app_settings), jobs: DetectionJobManager = Depends(get_job_manager),
                  hls: HlsManager = Depends(get_hls), user: User = Depends(require_role(UserRole.ADMIN))):
    cam = _get_camera(db, camera_id)
    data = body.model_dump(exclude_unset=True)
    if not data:
        raise AppError(400, "NO_CHANGES", "request body contains no fields to update")
    if jobs.active_for_camera(camera_id) and ({"source_type", "source_uri"} & data.keys()):
        raise conflict("DETECTION_ALREADY_RUNNING", "stop monitoring before changing the camera source")
    if "source_type" in data or "source_uri" in data:
        stype = data.get("source_type") or cam.source_type
        if "source_uri" not in data:
            raise AppError(422, "INVALID_CAMERA_SOURCE", "source_uri is required when changing source_type")
        cam.source_type, cam.source_uri = stype, _validated_uri(settings, stype, data["source_uri"])
    if "location_id" in data:
        _check_location(db, data["location_id"])
        cam.location_id = data["location_id"]
    if data.get("name"):
        cam.name = data["name"].strip()
    if data.get("status"):
        cam.status = data["status"]
    if "hazard_types" in data:
        cam.hazard_types = ",".join(h.value if hasattr(h, "value") else h for h in data["hazard_types"]) \
            if data["hazard_types"] else None
    if "detection_enabled" in data and data["detection_enabled"] is not None:
        cam.detection_enabled = data["detection_enabled"]
        job = jobs.active_for_camera(camera_id)
        if not cam.detection_enabled and job is not None:
            jobs.stop(job.id)
    if "latitude" in data or "longitude" in data:
        lat, lon = data.get("latitude"), data.get("longitude")
        if lat is None or lon is None:
            raise AppError(422, "INVALID_COORDINATES", "send latitude and longitude together (both numbers)")
        shared = cam.location_id is not None and db.scalar(
            select(func.count(Camera.id)).where(Camera.location_id == cam.location_id, Camera.id != cam.id))
        if cam.location is not None and not shared and "location_id" not in data:
            cam.location.latitude, cam.location.longitude = lat, lon
            if data.get("address") is not None:
                cam.location.address = data["address"].strip() or None
        elif "location_id" not in data:
            cam.location_id = _new_location(db, cam.name, lat, lon, data.get("address")).id
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        raise conflict("CAMERA_NAME_EXISTS", f"a camera named '{data.get('name')}' already exists")
    AuditAgent(db).record("CAMERA_UPDATED", "cameras", f"camera {camera_id} updated: {sorted(data)}",
                          user_id=user.id, entity_type="camera", entity_id=camera_id)
    db.commit()
    db.refresh(cam)
    hub.publish("camera.updated", camera_id=camera_id)
    return _out(_get_camera(db, camera_id), jobs, db, settings, hls=hls)


@router.delete("/cameras/{camera_id}", status_code=204, response_class=Response)
def delete_camera(camera_id: int, db: Session = Depends(get_db), jobs: DetectionJobManager = Depends(get_job_manager),
                  hls: HlsManager = Depends(get_hls),
                  user: User = Depends(require_role(UserRole.ADMIN))):
    cam = _get_camera(db, camera_id)
    if jobs.active_for_camera(camera_id):
        raise conflict("DETECTION_ALREADY_RUNNING", "stop monitoring before deleting the camera")
    name = cam.name
    hls.stop(camera_id)
    db.delete(cam)  # incidents keep their history; camera_id becomes NULL
    AuditAgent(db).record("CAMERA_DELETED", "cameras", f"camera '{name}' deleted", user_id=user.id,
                          entity_type="camera", entity_id=camera_id)
    db.commit()
    hub.publish("camera.updated", camera_id=camera_id, deleted=True)
    return Response(status_code=204)


# ------------------------------------------------------------------ HLS video (real cameras)
def _stream_info(cam: Camera, hls: HlsManager) -> dict:
    st = hls.status(cam.id)
    return {"available": cam.source_type == SourceType.RTSP and hls.available(), **st,
            "url": f"/api/v1/cameras/{cam.id}/stream/{PLAYLIST}" if st["active"] else None}


@router.get("/cameras/{camera_id}/stream", summary="State of the camera's HLS video")
def stream_state(camera_id: int, db: Session = Depends(get_db), hls: HlsManager = Depends(get_hls),
                 _: User = Depends(get_current_user)) -> dict:
    return _stream_info(_get_camera(db, camera_id), hls)


@router.post("/cameras/{camera_id}/stream", summary="Start (or keep alive) the camera's HLS video")
def start_stream(camera_id: int, db: Session = Depends(get_db), hls: HlsManager = Depends(get_hls),
                 user: User = Depends(require_role(UserRole.OPERATOR))) -> dict:
    """RTSP cameras only: ffmpeg converts the stream to HLS for the browser. It stops by itself when unwatched."""
    cam = _get_camera(db, camera_id)
    if cam.source_type != SourceType.RTSP:
        raise AppError(422, "STREAM_NOT_SUPPORTED",
                       "HLS video is for RTSP/IP cameras; demo clips play directly and webcams are not supported")
    if not hls.available():
        raise AppError(503, "HLS_UNAVAILABLE", "ffmpeg was not found: install it, set FFMPEG_PATH, "
                       "or pip install -r requirements-hls.txt")
    try:
        hls.start(cam.id, resolve_source_uri(cam.source_uri))
    except VideoSourceError as exc:
        raise AppError(409, "CAMERA_UNAVAILABLE", exc.message)
    except RuntimeError as exc:
        raise AppError(429 if "at most" in str(exc) else 503, "HLS_START_FAILED", str(exc))
    AuditAgent(db).record("HLS_STARTED", "cameras", f"video stream requested for camera '{cam.name}'",
                          user_id=user.id, entity_type="camera", entity_id=cam.id)
    db.commit()
    return _stream_info(cam, hls)


@router.delete("/cameras/{camera_id}/stream", status_code=204, response_class=Response)
def stop_stream(camera_id: int, hls: HlsManager = Depends(get_hls),
                _: User = Depends(require_role(UserRole.OPERATOR))):
    hls.stop(camera_id)
    return Response(status_code=204)


@router.get("/cameras/{camera_id}/stream/{name}", responses={200: {"content": {"application/vnd.apple.mpegurl": {}}}})
def stream_file(camera_id: int, name: str, hls: HlsManager = Depends(get_hls), _: User = Depends(get_media_user)):
    """The playlist or a segment of the running HLS stream (the name is checked; nothing outside the stream folder)."""
    if not SAFE_NAME.match(name):
        raise not_found("stream file", name)
    stream = hls.get(camera_id)
    path = (stream.out_dir / name) if stream is not None else None
    if path is None or not path.is_file():
        raise not_found("stream file", name)
    hls.touch(camera_id)
    media = "application/vnd.apple.mpegurl" if name.endswith(".m3u8") else "video/mp2t"
    return FileResponse(path, media_type=media, headers={"Cache-Control": "no-store"})


# ------------------------------------------------------------------ locations
@router.get("/locations", tags=["locations"])
def list_locations(db: Session = Depends(get_db), _: User = Depends(get_current_user)) -> list[dict]:
    active = dict(db.execute(
        select(Incident.location_id, func.count(Incident.id))
        .where(Incident.status.in_(ACTIVE_INCIDENT_STATUSES), Incident.location_id.is_not(None))
        .group_by(Incident.location_id)).all())
    cams = dict(db.execute(select(Camera.location_id, func.count(Camera.id)).group_by(Camera.location_id)).all())
    out = []
    for loc in db.scalars(select(Location).order_by(Location.name)):
        item = LocationOut.model_validate(loc).model_dump(mode="json")
        item["active_incidents"] = active.get(loc.id, 0)
        item["camera_count"] = cams.get(loc.id, 0)
        out.append(item)
    return out


@router.post("/locations", response_model=LocationOut, status_code=201, tags=["locations"])
def create_location(body: LocationCreate, db: Session = Depends(get_db),
                    user: User = Depends(require_role(UserRole.ADMIN))):
    loc = Location(**body.model_dump())
    db.add(loc)
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        raise conflict("LOCATION_NAME_EXISTS", f"a location named '{body.name}' already exists")
    AuditAgent(db).record("LOCATION_CREATED", "cameras", f"location '{loc.name}'", user_id=user.id,
                          entity_type="location", entity_id=loc.id)
    db.commit()
    return loc


@router.put("/locations/{location_id}", response_model=LocationOut, tags=["locations"])
def update_location(location_id: int, body: LocationUpdate, db: Session = Depends(get_db),
                    user: User = Depends(require_role(UserRole.ADMIN))):
    loc = db.get(Location, location_id)
    if loc is None:
        raise not_found("location", location_id)
    data = body.model_dump(exclude_unset=True)
    if not data:
        raise AppError(400, "NO_CHANGES", "request body contains no fields to update")
    if ("latitude" in data) != ("longitude" in data) or (data.get("latitude") is None) != (data.get("longitude") is None):
        raise AppError(422, "INVALID_COORDINATES", "send latitude and longitude together (both numbers, or both null)")
    if "name" in data:
        if data["name"] is None or not data["name"].strip():
            raise AppError(422, "VALIDATION_ERROR", "name cannot be empty")
        data["name"] = data["name"].strip()
    if "address" in data:
        data["address"] = (data["address"] or "").strip() or None
    for key, value in data.items():
        setattr(loc, key, value)
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        raise conflict("LOCATION_NAME_EXISTS", f"a location named '{data.get('name')}' already exists")
    AuditAgent(db).record("LOCATION_UPDATED", "cameras", f"location {location_id} updated: {sorted(data)}",
                          user_id=user.id, entity_type="location", entity_id=location_id)
    db.commit()
    db.refresh(loc)
    return loc
