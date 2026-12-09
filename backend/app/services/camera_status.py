"""Derives what the dashboard may truthfully say about a camera's stream.

``stream_status`` is one of:

* ``LIVE``       a real source (RTSP / USB webcam) that is connected and delivering frames right now
* ``DEMO``       a prerecorded clip (never reported as live, whether or not it is being analysed)
* ``PROCESSING`` a real source that has been started but has not delivered a frame yet (connecting)
* ``OFFLINE``    the connection is unavailable, lost, or the source is not being monitored
* ``ERROR``      processing failed for a reason other than losing the connection

Everything comes from the camera row and the detection job, never from assumptions.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

from backend.app.core.enums import CameraStatus, SourceType

FRAME_FRESH_SECONDS = 10      # a live camera whose last analysed frame is older than this is not "LIVE"
HAZARD_FRESH_SECONDS = 8      # a detection older than this is no longer "currently detected"
CONNECTION_ERRORS = {"CAMERA_UNAVAILABLE", "STREAM_LOST"}


def _aware(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value


def stream_status(cam, job, latest_job, now: datetime | None = None) -> str:
    now = now or datetime.now(timezone.utc)
    prerecorded = cam.source_type == SourceType.FILE
    if job is not None:  # monitoring is running
        if prerecorded:
            return "DEMO"
        last = _aware(job.last_frame_at)
        if job.reconnecting or cam.status == CameraStatus.OFFLINE:
            return "OFFLINE"
        if last is not None and now - last <= timedelta(seconds=FRAME_FRESH_SECONDS):
            return "LIVE"
        return "PROCESSING"
    if latest_job is not None and latest_job.status.value == "FAILED":
        return "OFFLINE" if latest_job.error_code in CONNECTION_ERRORS else "ERROR"
    if cam.status == CameraStatus.ERROR:
        return "ERROR"
    if prerecorded:
        return "DEMO"
    return "OFFLINE"  # a live source that is not being monitored is not connected


def current_hazard(job, now: datetime | None = None) -> dict | None:
    """The newest detection of a running job, if it is recent enough to count as 'currently detected'."""
    if job is None or not job.recent_detections:
        return None
    now = now or datetime.now(timezone.utc)
    last = job.recent_detections[-1]
    try:
        seen = datetime.fromisoformat(last["detected_at"])
    except (KeyError, ValueError):
        return None
    if now - seen > timedelta(seconds=HAZARD_FRESH_SECONDS):
        return None
    return {"hazard_type": last["hazard_type"], "confidence": last["confidence"], "detected_at": seen,
            "bbox": last.get("bbox"), "is_demo": last.get("is_demo", True)}


def detector_label(model_info: dict) -> str:
    """The honest name of what analyses frames, e.g. 'Detector: demo heuristic' or 'Trained model: yolo…'."""
    if model_info.get("model_status") == "MODEL_NOT_AVAILABLE":
        return "Detector unavailable"
    if model_info.get("is_demo", True):
        return "Detector: demo heuristic"
    return f"Trained model: {model_info.get('detector', 'unknown')}"
