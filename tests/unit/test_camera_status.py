"""Stream status: what the dashboard may truthfully call a camera (LIVE / DEMO / PROCESSING / OFFLINE / ERROR)."""
from __future__ import annotations

from collections import deque
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from backend.app.core.enums import CameraStatus, JobStatus, SourceType
from backend.app.services.camera_status import current_hazard, detector_label, stream_status

NOW = datetime(2026, 1, 1, 12, 0, 0, tzinfo=timezone.utc)


def cam(source=SourceType.RTSP, status=CameraStatus.ONLINE):
    return SimpleNamespace(source_type=source, status=status)


def job(frame_age=None, reconnecting=False, status=JobStatus.RUNNING, error_code=None, detections=()):
    return SimpleNamespace(last_frame_at=None if frame_age is None else NOW - timedelta(seconds=frame_age),
                           reconnecting=reconnecting, status=status, error_code=error_code,
                           recent_detections=deque(detections))


def test_prerecorded_clip_is_never_live():
    assert stream_status(cam(SourceType.FILE), job(frame_age=0), None, NOW) == "DEMO"
    assert stream_status(cam(SourceType.FILE, CameraStatus.UNKNOWN), None, None, NOW) == "DEMO"


def test_live_source_needs_fresh_frames():
    assert stream_status(cam(), job(frame_age=1), None, NOW) == "LIVE"
    assert stream_status(cam(), job(frame_age=60), None, NOW) == "PROCESSING"   # stalled: not LIVE
    assert stream_status(cam(), job(frame_age=None), None, NOW) == "PROCESSING"  # connecting
    assert stream_status(cam(), job(frame_age=1, reconnecting=True), None, NOW) == "OFFLINE"
    assert stream_status(cam(status=CameraStatus.OFFLINE), job(frame_age=1), None, NOW) == "OFFLINE"


def test_idle_and_failed_live_sources():
    assert stream_status(cam(status=CameraStatus.UNKNOWN), None, None, NOW) == "OFFLINE"  # not monitored: not connected
    failed = job(status=JobStatus.FAILED, error_code="CAMERA_UNAVAILABLE")
    assert stream_status(cam(), None, failed, NOW) == "OFFLINE"
    crashed = job(status=JobStatus.FAILED, error_code="PIPELINE_ERROR")
    assert stream_status(cam(), None, crashed, NOW) == "ERROR"
    assert stream_status(cam(status=CameraStatus.ERROR), None, None, NOW) == "ERROR"


def test_current_hazard_expires():
    fresh = {"hazard_type": "FIRE", "confidence": 0.8, "detected_at": (NOW - timedelta(seconds=2)).isoformat()}
    old = {**fresh, "detected_at": (NOW - timedelta(seconds=60)).isoformat()}
    assert current_hazard(job(detections=[fresh]), NOW)["hazard_type"] == "FIRE"
    assert current_hazard(job(detections=[old]), NOW) is None
    assert current_hazard(job(), NOW) is None and current_hazard(None, NOW) is None


def test_detector_label_is_honest():
    assert detector_label({"model_status": "DEMO_MODE", "is_demo": True}) == "Detector: demo heuristic"
    assert detector_label({"model_status": "READY", "is_demo": False, "detector": "yolo-hazard"}) == "Trained model: yolo-hazard"
    assert detector_label({"model_status": "MODEL_NOT_AVAILABLE"}) == "Detector unavailable"
