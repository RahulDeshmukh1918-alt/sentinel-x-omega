from __future__ import annotations

from pydantic import BaseModel, Field

from backend.app.core.enums import CameraStatus, SourceType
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


class CameraCreate(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    source_type: SourceType
    source_uri: str = Field(
        min_length=1, max_length=500,
        description="WEBCAM: device index ('0'); RTSP: stream URL; FILE: path relative to data/sample_videos",
    )
    location_id: int | None = None


class CameraUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=100)
    source_type: SourceType | None = None
    source_uri: str | None = Field(default=None, min_length=1, max_length=500)
    location_id: int | None = None
    status: CameraStatus | None = None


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
            scenario=cam.scenario, is_demo=cam.is_demo, **extra,
        )
