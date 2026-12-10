from __future__ import annotations

from typing import Any

from pydantic import BaseModel, Field

from backend.app.core.enums import HazardType, JobStatus, SourceType
from backend.app.schemas.common import UTCDateTime


class StartDetectionRequest(BaseModel):
    camera_id: int = Field(gt=0)
    hazards: list[HazardType] | None = Field(default=None, min_length=1,
                                             description="report only these hazards (default: all supported)")


class StopDetectionRequest(BaseModel):
    job_id: str | None = Field(default=None, min_length=4, max_length=40)
    camera_id: int | None = Field(default=None, gt=0)


class JobOut(BaseModel):
    id: str
    kind: str
    source_type: SourceType
    source: str
    camera_id: int | None
    status: JobStatus
    is_demo: bool
    created_at: UTCDateTime
    started_at: UTCDateTime | None
    finished_at: UTCDateTime | None
    frames_read: int
    frames_processed: int
    total_frames: int | None
    progress: float | None
    video_time_s: float
    incident_ids: list[int]
    recent_detections: list[dict[str, Any]]
    error_code: str | None
    error_message: str | None
    has_snapshot: bool
    hazards: list[HazardType] | None = None
    location_id: int | None = None
    accident_classifier_used: bool = False
    current_clip: str | None = None
    last_frame_at: UTCDateTime | None = None
    reconnecting: bool = False
    reconnect_attempts: int = 0
    is_vision: bool = False
    fps: float | None = None            # analysis frames per second (vision engine)
    counts: dict[str, Any] | None = None
    render: dict[str, Any] | None = None


class DetectionStatusOut(BaseModel):
    model: dict[str, Any]
    active_jobs: int
    jobs: list[JobOut]
