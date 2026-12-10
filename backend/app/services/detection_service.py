"""Detection service: detector lifecycle and background detection jobs.

Inference runs in worker threads so long videos and live streams never block
the FastAPI event loop. Each job owns its ``VideoSource`` and DB sessions and
always releases them, whether it completes, is stopped, or fails.
"""
from __future__ import annotations

import dataclasses
import logging
import os
import threading
import time
import uuid
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

import cv2

from backend.app.ai.accident_classifier import load_classifier
from backend.app.ai.detector import BaseDetector, DetectorInfo, build_detector
from backend.app.ai.video_source import VideoSource, VideoSourceError
from backend.app.core.config import Settings
from backend.app.core.enums import CameraStatus, HazardType, JobStatus, LogStatus, ModelStatus, SourceType
from backend.app.core.errors import AppError
from backend.app.database import connection
from backend.app.models import Camera
from backend.app.models.base import utcnow
from backend.app.services.audit_service import AuditAgent
from backend.app.services.events import hub
from backend.app.services.incident_workflow import _WRITE_LOCK, DatabaseIncidentSink
from backend.app.services.pipeline import HazardPipeline, PipelineConfig, PipelineStats, RenderOptions, SourceContext
from backend.app.services.response_service import ResponseRecommendationAgent
from backend.app.services.risk_service import RiskAssessmentAgent, RiskConfig
from backend.app.services.vision_persistence import VisionIncidentSink
from backend.app.vision.evidence import ClipRecorder, EvidenceStore
from backend.app.vision.scoring import VisionRiskConfig, VisionRiskScorer

logger = logging.getLogger(__name__)


class _StoppedWhileReconnecting(Exception):
    """Internal: an operator stopped a job that was waiting for its camera to come back."""


def resolve_source_uri(uri: str) -> str:
    """``env:NAME`` keeps a stream URL (and its credentials) out of the database: it is read from the server's
    environment variable NAME only when the stream is opened."""
    if uri.startswith("env:"):
        value = os.environ.get(uri[4:].strip(), "")
        if not value:
            raise VideoSourceError("CAMERA_UNAVAILABLE", f"environment variable {uri[4:].strip()} is not set")
        return value
    return uri


class DetectorProvider:
    """Builds the detector lazily (first use), once, thread-safely."""

    def __init__(self, settings: Settings):
        self.settings = settings
        self._lock = threading.Lock()
        self._detector: BaseDetector | None = None
        self._info: DetectorInfo | None = None

    def get(self) -> tuple[BaseDetector | None, DetectorInfo]:
        with self._lock:
            if self._info is None:
                s = self.settings
                if s.detector_mode == "vision":
                    from backend.app.vision.engine import build_vision_detector   # torch/ultralytics load lazily
                    self._detector, self._info = build_vision_detector(s)
                    logger.info("detector resolved: %s (%s)", self._info.status.value, self._info.message)
                    return self._detector, self._info
                classifier, clf_status = None, None
                demo_path = s.detector_mode == "demo" or (s.detector_mode == "auto" and not s.weights_path.is_file())
                if demo_path:  # only the demo detectors use it; a trained model replaces them
                    classifier, clf_status = load_classifier(s.accident_classifier, s.accident_classifier_file,
                                                             s.accident_densenet_file, s.accident_classifier_threshold)
                    logger.info("accident classifier: %s (%s)", clf_status.state, clf_status.message)
                self._detector, self._info = build_detector(
                    s.detector_mode, s.weights_path, s.model_class_map, s.inference_device, s.model_min_confidence,
                    accident_classifier=classifier, classifier_status=clf_status)
                logger.info("detector resolved: %s (%s)", self._info.status.value, self._info.message)
            return self._detector, self._info


@dataclass
class DetectionJob:
    id: str
    kind: str                      # "upload" | "camera"
    source_type: SourceType
    source_uri: str = field(repr=False)
    source_label: str
    camera_id: int | None = None
    status: JobStatus = JobStatus.QUEUED
    created_at: datetime = field(default_factory=lambda: datetime.now(timezone.utc))
    started_at: datetime | None = None
    finished_at: datetime | None = None
    error_code: str | None = None
    error_message: str | None = None
    is_demo: bool = False
    frames_processed: int = 0
    frames_read: int = 0
    total_frames: int | None = None
    video_time_s: float = 0.0
    incident_ids: list[int] = field(default_factory=list)
    recent_detections: deque = field(default_factory=lambda: deque(maxlen=20))
    delete_source_after: bool = False
    hazards: list[str] | None = None    # hazards this job reports (None = everything the detector supports)
    location_id: int | None = None      # location for incidents of a camera-less upload
    confirm_collisions: bool = True     # False: accident classifier skipped for this job (demo camera)
    accident_classifier_used: bool = False  # set when the job starts: collisions confirmed by the classifier
    current_clip: str | None = None     # playlist cameras: the clip being analysed
    last_frame_at: datetime | None = None   # wall-clock time of the last frame the detector analysed
    reconnecting: bool = False              # live source lost; waiting to reconnect (camera shows OFFLINE)
    reconnect_attempts: int = 0
    evidence_saved: set = field(default_factory=set, repr=False)
    stop_event: threading.Event = field(default_factory=threading.Event, repr=False)
    snapshot_jpeg: bytes | None = field(default=None, repr=False)
    snapshot_seq: int = 0                       # increments with every new snapshot (the MJPEG stream waits on it)
    is_vision: bool = False
    render: RenderOptions = field(default_factory=RenderOptions)
    analysis: dict | None = field(default=None, repr=False)   # latest tracks / counts / fps (vision engine)
    thread: threading.Thread | None = field(default=None, repr=False)

    @property
    def is_active(self) -> bool:
        return self.status in (JobStatus.QUEUED, JobStatus.RUNNING)

    def as_dict(self) -> dict:
        progress = None
        if self.total_frames:
            progress = round(min(1.0, self.frames_read / self.total_frames), 3)
        return {
            "id": self.id, "kind": self.kind, "source_type": self.source_type.value, "source": self.source_label,
            "camera_id": self.camera_id, "status": self.status.value, "is_demo": self.is_demo,
            "created_at": self.created_at, "started_at": self.started_at, "finished_at": self.finished_at,
            "frames_read": self.frames_read, "frames_processed": self.frames_processed,
            "total_frames": self.total_frames, "progress": progress, "video_time_s": self.video_time_s,
            "incident_ids": list(self.incident_ids), "recent_detections": list(self.recent_detections),
            "error_code": self.error_code, "error_message": self.error_message,
            "has_snapshot": self.snapshot_jpeg is not None,
            "hazards": list(self.hazards) if self.hazards else None, "location_id": self.location_id,
            "accident_classifier_used": self.accident_classifier_used,
            "current_clip": self.current_clip,
            "last_frame_at": self.last_frame_at, "reconnecting": self.reconnecting,
            "reconnect_attempts": self.reconnect_attempts,
            "is_vision": self.is_vision,
            "fps": (self.analysis or {}).get("fps"), "counts": (self.analysis or {}).get("counts"),
            "render": {"show_trails": self.render.show_trails, "show_confidence": self.render.show_confidence,
                       "highlight_id": self.render.highlight_id},
        }


class DetectionJobManager:
    MAX_HISTORY = 50

    def __init__(self, settings: Settings, provider: DetectorProvider | None = None):
        self.settings = settings
        self.provider = provider or DetectorProvider(settings)
        self._jobs: dict[str, DetectionJob] = {}
        self._lock = threading.Lock()

    # ------------------------------------------------------------------ queries
    def list(self) -> list[DetectionJob]:
        with self._lock:
            return sorted(self._jobs.values(), key=lambda j: j.created_at, reverse=True)

    def get(self, job_id: str) -> DetectionJob:
        job = self._jobs.get(job_id)
        if job is None:
            raise AppError(404, "JOB_NOT_FOUND", f"detection job {job_id} not found")
        return job

    def active_for_camera(self, camera_id: int) -> DetectionJob | None:
        return next((j for j in self._jobs.values() if j.camera_id == camera_id and j.is_active), None)

    def latest_for_camera(self, camera_id: int) -> DetectionJob | None:
        """Most recent job of a camera (running or finished), for the camera's detection status."""
        with self._lock:
            return max((j for j in self._jobs.values() if j.camera_id == camera_id), key=lambda j: j.created_at,
                       default=None)

    # ------------------------------------------------------------------ control
    def submit(self, *, kind: str, source_type: SourceType, source_uri: str, source_label: str,
               camera_id: int | None = None, delete_source_after: bool = False,
               hazards: list[HazardType] | None = None, location_id: int | None = None,
               confirm_collisions: bool = True) -> DetectionJob:
        detector, info = self.provider.get()
        if detector is None:
            raise AppError(503, "MODEL_NOT_AVAILABLE", info.message, {"model_status": info.status.value})
        if hazards:
            unsupported = sorted(h.value for h in set(hazards) - detector.supported_hazards)
            if unsupported:
                raise AppError(422, "HAZARD_NOT_SUPPORTED",
                               f"the current detector cannot detect {', '.join(unsupported)}",
                               {"supported_hazards": sorted(h.value for h in detector.supported_hazards)})
        with self._lock:
            active = [j for j in self._jobs.values() if j.is_active]
            if len(active) >= self.settings.max_concurrent_jobs:
                raise AppError(429, "TOO_MANY_JOBS",
                               f"at most {self.settings.max_concurrent_jobs} detection jobs can run at once")
            if camera_id is not None and any(j.camera_id == camera_id for j in active):
                raise AppError(409, "DETECTION_ALREADY_RUNNING", f"camera {camera_id} is already being monitored")
            job = DetectionJob(id=uuid.uuid4().hex[:12], kind=kind, source_type=source_type, source_uri=source_uri,
                               source_label=source_label, camera_id=camera_id, is_demo=detector.is_demo,
                               delete_source_after=delete_source_after,
                               hazards=sorted(h.value for h in hazards) if hazards else None,
                               location_id=location_id, confirm_collisions=confirm_collisions,
                               accident_classifier_used=confirm_collisions and detector.confirms_collisions,
                               is_vision=bool(getattr(detector, "is_vision", False)))
            self._jobs[job.id] = job
            self._trim_history()
        job.thread = threading.Thread(target=self._run, args=(job, detector), name=f"detect-{job.id}", daemon=True)
        job.thread.start()
        return job

    def stop(self, job_id: str) -> DetectionJob:
        job = self.get(job_id)
        if not job.is_active:
            raise AppError(409, "JOB_NOT_RUNNING", f"job {job_id} is already {job.status.value}")
        job.stop_event.set()
        return job

    def stop_all(self, timeout: float = 5.0) -> None:
        for job in list(self._jobs.values()):
            job.stop_event.set()
        for job in list(self._jobs.values()):
            if job.thread is not None:
                job.thread.join(timeout=timeout)

    def _trim_history(self) -> None:
        finished = sorted((j for j in self._jobs.values() if not j.is_active), key=lambda j: j.created_at)
        while len(self._jobs) > self.MAX_HISTORY and finished:
            self._jobs.pop(finished.pop(0).id, None)

    # ------------------------------------------------------------------ worker
    def _run(self, job: DetectionJob, detector: BaseDetector) -> None:
        s = self.settings
        session_factory = connection.get_session_factory()
        job.status = JobStatus.RUNNING
        job.started_at = datetime.now(timezone.utc)
        self._audit(session_factory, "DETECTION_STARTED",
                    f"job {job.id} started on {job.source_label} using {detector.name}"
                    + (f" for {', '.join(job.hazards)}" if job.hazards else "")
                    + (" (DEMO MODE)" if detector.is_demo else "")
                    + (" without the accident classifier (demo camera)"
                       if detector.confirms_collisions and not job.confirm_collisions else ""),
                    camera_id=job.camera_id)

        vision = bool(getattr(detector, "is_vision", False))
        cfg = PipelineConfig.from_settings(s)
        if vision:   # tracking needs a short stride; the generic FRAME_STRIDE is tuned for the demo heuristics
            cfg = dataclasses.replace(cfg, frame_stride=s.vision_frame_stride)
        pipeline = HazardPipeline(detector, RiskAssessmentAgent(RiskConfig.from_settings(s)),
                                  ResponseRecommendationAgent(), cfg,
                                  vision_scorer=VisionRiskScorer(VisionRiskConfig.from_settings(s)) if vision else None)
        if vision:
            store = EvidenceStore(s.incidents_path)
            sink = VisionIncidentSink(session_factory, s.incident_dedup_window_seconds, store, detector.name)
        else:
            sink = DatabaseIncidentSink(session_factory, s.incident_dedup_window_seconds)
        ctx = SourceContext(camera_id=job.camera_id, source_label=job.source_label, job_id=job.id,
                            location_id=job.location_id, render=job.render)
        if vision and s.clips_enabled:
            ctx.recorder = ClipRecorder(s.clip_pre_seconds, s.clip_post_seconds)

        pace = s.file_playback_realtime and job.source_type == SourceType.FILE
        clock = {"t0": None}
        pulse = {"seen": 0.0, "event": 0.0, "tracks": 0.0}

        def on_progress(stats: PipelineStats, kept, frame_index: int, time_s: float) -> None:
            job.frames_processed, job.frames_read, job.video_time_s = stats.frames_processed, stats.frames_read, time_s
            job.current_clip = source.clip_name if source is not None else None
            job.incident_ids = list(dict.fromkeys(prior_incidents + stats.incident_ids))
            now_wall = time.monotonic()
            job.last_frame_at = datetime.now(timezone.utc)
            if job.reconnecting:
                job.reconnecting = False
                job.error_message = None
                self._camera_online(session_factory, job)
            elif now_wall - pulse["seen"] >= 5.0 and job.camera_id is not None:
                pulse["seen"] = now_wall
                self._touch_camera(session_factory, job.camera_id)
            if ctx.analysis is not None:
                job.analysis = ctx.analysis
                if now_wall - pulse["tracks"] >= 0.5:
                    pulse["tracks"] = now_wall
                    hub.publish("vision.tracks", job_id=job.id, camera_id=job.camera_id, fps=ctx.analysis["fps"],
                                counts=ctx.analysis["counts"], tracks=ctx.analysis["tracks"][:40], video_time_s=time_s)
            if kept and now_wall - pulse["event"] >= 1.0 and job.camera_id is not None:
                pulse["event"] = now_wall
                top = max(kept, key=lambda d: d.confidence)
                hub.publish("detection", camera_id=job.camera_id, hazard_type=top.hazard_type.value,
                            confidence=round(top.confidence, 3), is_demo=top.is_demo)
            for d in kept:
                job.recent_detections.append({
                    "hazard_type": d.hazard_type.value, "confidence": round(d.confidence, 3),
                    "bbox": [round(v, 1) for v in d.bbox], "frame": frame_index, "video_time_s": time_s,
                    "detected_at": datetime.now(timezone.utc).isoformat(), "is_demo": d.is_demo,
                })
            if pace:  # play the file at its own frame rate (stop requests still interrupt immediately)
                if clock["t0"] is None:
                    clock["t0"] = time.monotonic() - time_s
                delay = clock["t0"] + time_s - time.monotonic()
                if delay > 0:
                    job.stop_event.wait(delay)

        def on_snapshot(image) -> None:
            ok, buf = cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, 70])
            if ok:
                job.snapshot_jpeg = buf.tobytes()
                job.snapshot_seq += 1
                # on_progress has just recorded any incident confirmed on this frame, and a frame with
                # detections always produces a snapshot, so this is the confirming (annotated) frame.
                for incident_id in job.incident_ids:
                    if incident_id not in job.evidence_saved:
                        job.evidence_saved.add(incident_id)
                        save_evidence(s, incident_id, job.snapshot_jpeg)

        live = job.source_type in (SourceType.WEBCAM, SourceType.RTSP)
        retry_s = s.camera_reconnect_seconds if live and job.kind == "camera" else 0
        source: VideoSource | None = None
        prior_incidents: list[int] = []   # incidents of earlier connections of this job
        try:
            while True:
                try:
                    if source is None:
                        source = VideoSource(job.source_type, resolve_source_uri(job.source_uri))
                    source.open()
                    job.total_frames = source.frame_count
                    self._camera_online(session_factory, job)
                    stats = pipeline.run(source, sink, ctx, stop_event=job.stop_event, on_progress=on_progress,
                                         on_snapshot=on_snapshot, snapshot_every=1 if vision else s.snapshot_every_n_processed,
                                         hazards={HazardType(h) for h in job.hazards} if job.hazards else None,
                                         confirm_collisions=job.confirm_collisions)
                    break
                except VideoSourceError as exc:
                    # A live camera that drops (or is not reachable yet) is retried until someone stops the job.
                    if retry_s <= 0 or exc.code not in ("CAMERA_UNAVAILABLE", "STREAM_LOST"):
                        raise
                    prior_incidents[:] = list(dict.fromkeys(prior_incidents + job.incident_ids))
                    self._connection_lost(session_factory, job, exc.message)
                    if source is not None:
                        source.release()
                    source = None
                    if job.stop_event.wait(retry_s):
                        raise _StoppedWhileReconnecting()
            job.incident_ids = list(dict.fromkeys(prior_incidents + stats.incident_ids))
            job.status = JobStatus.STOPPED if stats.stopped_early else JobStatus.COMPLETED
            self._audit(session_factory, "DETECTION_FINISHED",
                        f"job {job.id} {job.status.value.lower()}: {stats.frames_processed} frames analysed, "
                        f"{stats.events_confirmed} confirmed events, incidents {job.incident_ids}",
                        camera_id=job.camera_id)
            if job.camera_id is not None and job.source_type != SourceType.FILE and job.status == JobStatus.STOPPED:
                self._set_camera_status(session_factory, job.camera_id, CameraStatus.UNKNOWN, None)
        except _StoppedWhileReconnecting:
            job.status = JobStatus.STOPPED
            self._set_camera_status(session_factory, job.camera_id, CameraStatus.UNKNOWN, None)
        except VideoSourceError as exc:
            job.status, job.error_code, job.error_message = JobStatus.FAILED, exc.code, exc.message
            new_status = CameraStatus.OFFLINE if exc.code in ("CAMERA_UNAVAILABLE", "STREAM_LOST") else CameraStatus.ERROR
            self._set_camera_status(session_factory, job.camera_id, new_status, exc.message)
            self._audit(session_factory, "DETECTION_FAILED", f"job {job.id}: {exc.code} {exc.message}",
                        status=LogStatus.FAILURE, camera_id=job.camera_id)
        except Exception as exc:  # keep the worker from dying silently
            logger.exception("detection job %s crashed", job.id)
            job.status, job.error_code, job.error_message = JobStatus.FAILED, "PIPELINE_ERROR", str(exc)[:300]
            self._audit(session_factory, "DETECTION_FAILED", f"job {job.id}: {exc}", status=LogStatus.FAILURE,
                        camera_id=job.camera_id)
        finally:
            if source is not None:
                source.release()
            job.finished_at = datetime.now(timezone.utc)
            if job.delete_source_after and not s.keep_uploaded_videos:
                Path(job.source_uri).unlink(missing_ok=True)

    def _camera_online(self, session_factory, job: DetectionJob) -> None:
        self._set_camera_status(session_factory, job.camera_id, CameraStatus.ONLINE, None)

    def _connection_lost(self, session_factory, job: DetectionJob, message: str) -> None:
        job.reconnecting = True
        job.reconnect_attempts += 1
        job.error_message = message
        if job.reconnect_attempts == 1 or job.reconnect_attempts % 12 == 0:  # do not flood the audit log
            self._audit(session_factory, "CAMERA_CONNECTION_LOST",
                        f"job {job.id}: {message}; retrying every {self.settings.camera_reconnect_seconds}s",
                        status=LogStatus.WARNING, camera_id=job.camera_id)
        self._set_camera_status(session_factory, job.camera_id, CameraStatus.OFFLINE, message)

    @staticmethod
    def _touch_camera(session_factory, camera_id: int) -> None:
        try:
            with _WRITE_LOCK, session_factory() as session:
                cam = session.get(Camera, camera_id)
                if cam is not None:
                    cam.last_seen_at = utcnow()
                    session.commit()
        except Exception:
            logger.exception("could not record the last frame time of camera %s", camera_id)

    @staticmethod
    def _set_camera_status(session_factory, camera_id: int | None, status: CameraStatus, error: str | None) -> None:
        if camera_id is None:
            return
        try:
            with _WRITE_LOCK, session_factory() as session:
                cam = session.get(Camera, camera_id)
                if cam is not None:
                    changed = cam.status != status
                    cam.status = status
                    cam.last_error = error[:255] if error else None
                    if changed and status in (CameraStatus.ONLINE, CameraStatus.OFFLINE, CameraStatus.ERROR):
                        up = status == CameraStatus.ONLINE
                        AuditAgent(session).record(
                            "CAMERA_ONLINE" if up else "CAMERA_OFFLINE", "detection_service",
                            f"{cam.name} is {'online' if up else 'offline'}" + ("" if up or not error else f": {error[:120]}"),
                            status=LogStatus.INFO if up else LogStatus.WARNING, entity_type="camera", entity_id=cam.id)
                    if status == CameraStatus.ONLINE:
                        cam.last_seen_at = utcnow()
                    session.commit()
                    hub.publish("camera.status", camera_id=camera_id, status=status.value, changed=changed)
        except Exception:
            logger.exception("could not update camera %s status", camera_id)

    @staticmethod
    def _audit(session_factory, action: str, message: str, status: LogStatus = LogStatus.INFO,
               camera_id: int | None = None) -> None:
        try:
            with session_factory() as session:
                AuditAgent(session).record(action, "detection_service", message, status=status,
                                           entity_type="camera" if camera_id else None, entity_id=camera_id)
                session.commit()
        except Exception:
            logger.exception("could not write audit log")


def evidence_file(settings: Settings, incident_id: int) -> Path:
    return settings.evidence_path / f"incident_{int(incident_id)}.jpg"


def save_evidence(settings: Settings, incident_id: int, jpeg: bytes) -> None:
    """Store the first annotated frame of an incident. Never overwrites (merged events keep the original)."""
    try:
        path = evidence_file(settings, incident_id)
        path.parent.mkdir(parents=True, exist_ok=True)
        if not path.exists():
            path.write_bytes(jpeg)
    except OSError:
        logger.exception("could not store evidence frame for incident %s", incident_id)


def model_status_summary(provider: DetectorProvider) -> dict:
    _, info = provider.get()
    d = info.as_dict()
    d["detection_enabled"] = info.status != ModelStatus.MODEL_NOT_AVAILABLE
    return d
