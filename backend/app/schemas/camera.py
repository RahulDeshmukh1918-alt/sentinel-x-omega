from __future__ import annotations

from typing import Any

from pydantic import BaseModel, Field, field_validator

from backend.app.core.enums import CameraStatus, HazardType, SourceType
from backend.app.core.validators import mask_credentials
from backend.app.schemas.common import ORMModel, UTCDateTime


class LocationCreate(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    address: str | None = Field(default=None, max_length=255)
    latitude: float | None = Field(default=None, ge=-90, le=90)
    longitude: float | None = Field(default=None, ge=-180, le=180)


class LocationUpdate(BaseModel):
    """Partial update; send latitude and longitude together (null for both clears the position)."""
    name: str | None = Field(default=None, min_length=1, max_length=120)
    address: str | None = Field(default=None, max_length=255)
    latitude: float | None = Field(default=None, ge=-90, le=90)
    longitude: float | None = Field(default=None, ge=-180, le=180)


class LocationOut(ORMModel):
    id: int
    name: str
    address: str | None
    latitude: float | None
    longitude: float | None
    created_at: UTCDateTime


def _unique_hazards(value):
    if value is None:
        return None
    return list(dict.fromkeys(value))


class CameraCreate(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    source_type: SourceType
    source_uri: str = Field(
        min_length=1, max_length=500,
        description="WEBCAM: device index ('0'); RTSP: stream URL; FILE: path relative to data/sample_videos",
    )
    location_id: int | None = None
    # Placement: with latitude + longitude (and no location_id) the camera gets its own location record.
    latitude: float | None = Field(default=None, ge=-90, le=90)
    longitude: float | None = Field(default=None, ge=-180, le=180)
    address: str | None = Field(default=None, max_length=255)
    detection_enabled: bool = True
    hazard_types: list[HazardType] | None = Field(default=None, description="None = every hazard the detector supports")

    _dedupe = field_validator("hazard_types")(_unique_hazards)


class CameraUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=100)
    source_type: SourceType | None = None
    source_uri: str | None = Field(default=None, min_length=1, max_length=500)
    location_id: int | None = None
    status: CameraStatus | None = None
    latitude: float | None = Field(default=None, ge=-90, le=90)
    longitude: float | None = Field(default=None, ge=-180, le=180)
    address: str | None = Field(default=None, max_length=255)
    detection_enabled: bool | None = None
    hazard_types: list[HazardType] | None = None

    _dedupe = field_validator("hazard_types")(_unique_hazards)


class CameraTest(BaseModel):
    """Connection test for a source that is not saved yet (a saved camera is tested with POST /cameras/{id}/test)."""
    source_type: SourceType
    source_uri: str = Field(min_length=1, max_length=500)


class CameraOut(BaseModel):
    id: int
    name: str
    source_type: SourceType
    source_display: str  # credentials masked; the raw URI is never returned
    location_id: int | None
    location_name: str | None
    status: CameraStatus
    last_seen_at: UTCDateTime | None
    last_error: str | None
    created_at: UTCDateTime
    updated_at: UTCDateTime
    monitoring_job_id: str | None = None
    # demo / map fields
    code: str | None = None
    address: str | None = None
    latitude: float | None = None
    longitude: float | None = None
    scenario: str | None = None            # hazard the clip is meant to show (demo cameras)
    is_demo: bool = False
    video_url: str | None = None           # browser-playable clip served by GET /cameras/{id}/video
    video_available: bool = False
    video_label: str | None = None         # what the footage really is (synthetic / real recorded clip / live)
    detection_status: str = "IDLE"         # ANALYSING | COMPLETED | STOPPED | FAILED | IDLE
    detection_method: str | None = None    # how this camera's hazard is detected, and whether it is a trained model
    active_incidents: int = 0
    # live-camera fields
    stream_status: str = "OFFLINE"         # LIVE | DEMO | PROCESSING | OFFLINE | ERROR (see services/camera_status.py)
    stream_label: str | None = None        # one honest sentence about what the stream is
    last_frame_at: UTCDateTime | None = None   # last frame the detector analysed (or the last one before a drop)
    current_hazard: dict[str, Any] | None = None   # newest detection, only while it is recent
    alerts_generated: int = 0
    detection_enabled: bool = True
    hazard_types: list[str] | None = None
    reconnecting: bool = False
    hls_available: bool = False            # RTSP camera and ffmpeg present: can be played as video via HLS
    hls_active: bool = False
    detector: str | None = None            # e.g. "Detector: demo heuristic"

    @classmethod
    def from_camera(cls, cam, job_id: str | None = None, **extra) -> "CameraOut":
        return cls(
            id=cam.id, name=cam.name, source_type=cam.source_type, source_display=mask_credentials(cam.source_uri),
            location_id=cam.location_id, location_name=cam.location.name if cam.location else None,
            status=cam.status, last_seen_at=cam.last_seen_at, last_error=cam.last_error,
            created_at=cam.created_at, updated_at=cam.updated_at, monitoring_job_id=job_id,
            code=cam.code, address=cam.location.address if cam.location else None,
            latitude=cam.location.latitude if cam.location else None,
            longitude=cam.location.longitude if cam.location else None,
            scenario=cam.scenario, is_demo=cam.is_demo, detection_enabled=cam.detection_enabled,
            hazard_types=cam.hazard_types.split(",") if cam.hazard_types else None, **extra,
        )
