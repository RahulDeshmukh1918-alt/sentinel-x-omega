"""Application configuration.

Settings are read from environment variables (optionally from a ``.env`` file in
the project root). Every field below can be overridden with an environment
variable of the same name in upper case, e.g. ``DETECTOR_MODE=demo``.

Dict/list fields accept JSON, e.g.
``HAZARD_SEVERITY_FACTORS={"FIRE": 0.95, "SMOKE": 0.5}``. List fields also
accept comma-separated values, e.g. ``CORS_ORIGINS=http://localhost:5500,http://127.0.0.1:5500``.

A deliberately small loader is used instead of ``pydantic-settings`` to keep
the dependency list short; validation is still done by Pydantic.
"""
from __future__ import annotations

import json
import logging
import os
from functools import lru_cache
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, Field, field_validator, model_validator

from backend.app.core.enums import HazardType

PROJECT_ROOT = Path(__file__).resolve().parents[3]

logger = logging.getLogger(__name__)

DEFAULT_JWT_SECRET = "CHANGE_ME_IN_DOTENV"

# Maps class names emitted by a *custom-trained* model to supported hazards.
# A stock COCO model (e.g. yolov8n.pt) has none of these classes, so it will be
# reported as MODEL_NOT_AVAILABLE rather than silently "detecting" hazards.
DEFAULT_CLASS_MAP: dict[str, str] = {
    "fire": "FIRE",
    "flame": "FIRE",
    "smoke": "SMOKE",
    "accident": "ROAD_ACCIDENT",
    "vehicle_accident": "ROAD_ACCIDENT",
    "car_crash": "ROAD_ACCIDENT",
    "spark": "ELECTRICAL_SPARK",
    "electrical_spark": "ELECTRICAL_SPARK",
    "fall": "PERSON_FALL",
    "fallen_person": "PERSON_FALL",
    "person_fall": "PERSON_FALL",
}

# Prototype design parameters (0..1). NOT measured values — see docs/architecture.
DEFAULT_SEVERITY_FACTORS: dict[str, float] = {
    "FIRE": 0.90,
    "ROAD_ACCIDENT": 0.85,
    "PERSON_FALL": 0.75,
    "ELECTRICAL_SPARK": 0.70,
    "SMOKE": 0.60,
}

_JSON_FIELDS = {"model_class_map", "hazard_severity_factors", "confidence_thresholds"}
_LIST_FIELDS = {"cors_origins", "allowed_video_extensions"}


def _parse_camera_hazards(value: str) -> dict[str, list[HazardType]]:
    """``"Highway Junction=ROAD_ACCIDENT; Gate=FIRE,SMOKE"`` -> ``{"Highway Junction": [ROAD_ACCIDENT], ...}``."""
    out: dict[str, list[HazardType]] = {}
    for entry in value.split(";"):
        if not entry.strip():
            continue
        name, sep, hazards = entry.partition("=")
        parsed = [HazardType(h.strip().upper()) for h in hazards.split(",") if h.strip()]
        if not sep or not name.strip() or not parsed:
            raise ValueError(f"CAMERA_HAZARDS entry {entry.strip()!r} must look like 'Camera name=HAZARD[,HAZARD]'")
        out[name.strip()] = parsed
    return out


class Settings(BaseModel):
    # --- application -----------------------------------------------------
    app_name: str = "SENTINEL-X OMEGA"
    app_version: str = "0.1.0"
    environment: Literal["development", "test", "production"] = "development"
    log_level: str = "INFO"
    cors_origins: list[str] = Field(default_factory=lambda: ["http://localhost:8000", "http://127.0.0.1:8000"])
    serve_frontend: bool = True
    # Google Maps JavaScript API browser key (optional). Restrict it by HTTP referrer in Google Cloud; it is sent to the
    # browser by GET /api/v1/map-config, so never put a server-side/unrestricted key here. Empty = OpenStreetMap map.
    google_maps_api_key: str = ""
    # google (default): Google only - a missing/rejected key shows an error in the map area and never falls back to OpenStreetMap.
    # auto: Google when a key is set, otherwise OpenStreetMap with a visible "not configured" message (also on Google failure).
    # osm: always OpenStreetMap.
    map_provider: Literal["auto", "google", "osm"] = "google"
    # Google "Map ID" (Cloud Console > Map Management); required by the supported AdvancedMarkerElement. Empty = Google's
    # development ID "DEMO_MAP_ID" (fine locally; create your own for production and optionally attach a dark map style).
    google_maps_map_id: str = ""
    auto_create_tables: bool = True

    # --- database --------------------------------------------------------
    database_url: str = "sqlite:///./data/sentinel.db"

    # --- auth ------------------------------------------------------------
    jwt_secret_key: str = DEFAULT_JWT_SECRET
    jwt_algorithm: str = "HS256"
    access_token_expire_minutes: int = Field(default=60, ge=5, le=24 * 60)

    # --- detection model ---------------------------------------------------
    detector_mode: Literal["auto", "yolo", "demo", "vision"] = "auto"
    model_weights_path: str = "ml/models/hazard_yolo.pt"
    # Team accident classifier (second stage for demo road-accident candidates); see accident_classifier.py.
    accident_classifier: Literal["auto", "off"] = "auto"   # auto = use it when tensorflow + both files exist
    accident_classifier_path: str = "ml/models/accident_ann.h5"
    accident_densenet_path: str = "ml/models/densenet201_notop.h5"
    accident_classifier_threshold: float = Field(default=0.84, ge=0.0, le=1.0)
    # Monitored WITHOUT the classifier: cameras by name, and FILE cameras playing one of these clips
    # (comma-separated). The computer-generated sample crash is rejected by the classifier, which was
    # trained on real CCTV, so it is skipped by default; real footage is always confirmed.
    accident_classifier_skip_cameras: str = ""
    accident_classifier_skip_sources: str = "synthetic_accident_demo.mp4,synthetic_accident_demo.webm"
    # Hazards a camera checks when started without an explicit choice: "Camera name=HAZARD,HAZARD; Other=..."
    # Highway Junction plays real road footage on which the demo fire-colour heuristic raises false fires.
    camera_hazards: str = "Highway Junction=ROAD_ACCIDENT"
    model_class_map: dict[str, str] = Field(default_factory=lambda: dict(DEFAULT_CLASS_MAP))
    inference_device: str = "cpu"
    model_min_confidence: float = Field(default=0.10, ge=0.0, le=1.0)


    # --- computer-vision engine (detector_mode=vision; see backend/app/vision) ---------------------------------
    # Vehicle detection + ByteTrack tracking (COCO YOLO), trained fire/smoke YOLO and a rule-based accident
    # candidate engine. Weights are local files only (scripts/setup/fetch_vision_models.py); nothing is downloaded at runtime.
    vision_vehicle_weights: str = "ml/models/yolov8s.pt"
    vision_fire_smoke_weights: str = "ml/models/fire_smoke_yolov8n.pt"
    vision_device: str = "auto"                         # auto = CUDA when available, otherwise CPU; or "cpu" / "cuda:0"
    vision_imgsz: int = Field(default=640, ge=160, le=1920)       # YOLO inference size
    vision_frame_stride: int = Field(default=2, ge=1, le=60)      # analyse every Nth frame (tracking needs a small stride)
    vision_max_fps: float = Field(default=0.0, ge=0.0)            # cap analysis rate for live sources (0 = no cap)
    vehicle_confidence: float = Field(default=0.35, ge=0.01, le=1.0)   # minimum confidence of a displayed vehicle
    fire_confidence: float = Field(default=0.35, ge=0.01, le=1.0)
    smoke_confidence: float = Field(default=0.35, ge=0.01, le=1.0)
    tracker_high_thresh: float = Field(default=0.30, ge=0.01, le=1.0)  # ByteTrack first-stage threshold
    tracker_low_thresh: float = Field(default=0.10, ge=0.01, le=1.0)
    tracker_new_thresh: float = Field(default=0.30, ge=0.01, le=1.0)
    tracker_buffer_frames: int = Field(default=30, ge=1, le=600)       # lost tracks survive this many analysed frames
    tracker_match_thresh: float = Field(default=0.8, ge=0.1, le=1.0)
    track_trail_seconds: float = Field(default=3.0, ge=0.0, le=30.0)
    # accident candidate engine (rule based: NOT a validated accident classifier)
    accident_min_contact_iou: float = Field(default=0.04, ge=0.0, le=1.0)
    accident_min_pre_speed: float = Field(default=0.04, ge=0.0)        # frame-widths per second a vehicle must have been moving
    accident_min_closing: float = Field(default=0.03, ge=0.0)          # frame-widths the pair's centres must close in the second before contact
    accident_decel_ratio: float = Field(default=0.40, ge=0.0, le=1.0)  # post-contact speed / pre-contact speed counted as a sudden stop
    accident_turn_degrees: float = Field(default=40.0, ge=5.0, le=180.0)
    accident_window_seconds: float = Field(default=2.5, ge=0.5, le=30.0)   # evidence is gathered this long after contact
    accident_stationary_seconds: float = Field(default=1.0, ge=0.2, le=60.0)
    accident_min_score: float = Field(default=0.55, ge=0.1, le=1.0)    # evidence score needed to report a candidate
    accident_use_classifier_gate: bool = False   # True: the team DenseNet classifier must also confirm (see accident_classifier)
    # vision risk scorer bands: LOW 0..low_max, MEDIUM ..medium_max, HIGH ..high_max, CRITICAL above (prototype categories)
    vision_band_low_max: float = 34
    vision_band_medium_max: float = 64
    vision_band_high_max: float = 84
    # evidence
    incidents_dir: str = "data/incidents"             # data/incidents/YYYY/MM/DD/INC-XXXXXXXX/{original,annotated}.jpg, metadata.json
    clip_pre_seconds: float = Field(default=4.0, ge=0.0, le=60.0)
    clip_post_seconds: float = Field(default=4.0, ge=0.0, le=60.0)
    clips_enabled: bool = True
    evidence_retention_days: int = Field(default=0, ge=0)   # 0 = keep forever; otherwise purge_evidence() removes older files

    # --- frame processing -----------------------------------------------------
    frame_stride: int = Field(default=5, ge=1, le=120)
    max_frame_width: int = Field(default=960, ge=160, le=3840)
    max_frames_per_job: int = Field(default=20000, ge=1)

    # --- validation ------------------------------------------------------
    default_confidence_threshold: float = Field(default=0.50, ge=0.0, le=1.0)
    confidence_thresholds: dict[str, float] = Field(default_factory=dict)
    temporal_window_frames: int = Field(default=8, ge=1, le=500)
    temporal_min_hits: int = Field(default=5, ge=1, le=500)
    temporal_end_after_missed: int = Field(default=10, ge=1, le=1000)

    # --- risk model (prototype design parameters) -------------------------------
    risk_weight_confidence: float = Field(default=0.40, ge=0.0)
    risk_weight_persistence: float = Field(default=0.30, ge=0.0)
    risk_weight_severity: float = Field(default=0.30, ge=0.0)
    persistence_saturation_frames: int = Field(default=15, ge=1)
    hazard_severity_factors: dict[str, float] = Field(default_factory=lambda: dict(DEFAULT_SEVERITY_FACTORS))
    severity_band_low_max: float = 30
    severity_band_medium_max: float = 55
    severity_band_high_max: float = 75

    # --- incidents ---------------------------------------------------------
    # Same camera + same hazard inside this window is merged into the open incident instead of raising a new alert
    # (the cooldown). The incident stays open when the hazard disappears; an operator resolves it.
    incident_dedup_window_seconds: int = Field(default=300, ge=0)
    # Live cameras (RTSP / webcam) that drop are retried this often until stopped; 0 disables reconnecting.
    camera_reconnect_seconds: int = Field(default=5, ge=0, le=3600)
    incident_update_every_n_hits: int = Field(default=10, ge=1)
    max_detections_stored_per_event: int = Field(default=20, ge=1, le=500)

    # --- uploads / jobs ---------------------------------------------------
    max_upload_mb: int = Field(default=200, ge=1, le=4096)
    allowed_video_extensions: list[str] = Field(default_factory=lambda: [".mp4", ".avi", ".mov", ".mkv", ".webm"])
    upload_dir: str = "data/uploads"
    sample_video_dir: str = "data/sample_videos"
    keep_uploaded_videos: bool = False  # uploaded footage is deleted after analysis by default
    max_concurrent_jobs: int = Field(default=8, ge=1, le=16)   # the 7-camera demo runs all cameras at once
    snapshot_every_n_processed: int = Field(default=3, ge=1)
    # Pace FILE sources at their recorded frame rate so a dashboard demo plays like a live feed.
    # Off by default (tests and the CLI analyse files as fast as possible).
    file_playback_realtime: bool = False
    # Annotated frame that confirmed each incident (one JPEG per incident; local only, git-ignored).
    evidence_dir: str = "data/evidence"
    # --- HLS video for live cameras (needs the ffmpeg program; see services/hls.py) ----------------
    ffmpeg_path: str = ""                   # empty: FFMPEG on PATH, else the imageio-ffmpeg binary if installed
    hls_dir: str = "data/hls"
    hls_idle_seconds: int = Field(default=30, ge=5, le=3600)   # a stream nobody is watching is stopped after this
    hls_max_streams: int = Field(default=4, ge=1, le=16)
    hls_segment_seconds: int = Field(default=2, ge=1, le=10)

    # ------------------------------------------------------------------
    @field_validator("model_class_map")
    @classmethod
    def _check_class_map(cls, v: dict[str, str]) -> dict[str, str]:
        cleaned = {}
        for label, hazard in v.items():
            HazardType(hazard)  # raises ValueError on unknown hazard
            cleaned[label.strip().lower()] = hazard
        return cleaned

    @field_validator("hazard_severity_factors")
    @classmethod
    def _check_factors(cls, v: dict[str, float]) -> dict[str, float]:
        for hazard, factor in v.items():
            HazardType(hazard)
            if not 0.0 <= float(factor) <= 1.0:
                raise ValueError(f"severity factor for {hazard} must be within 0..1")
        missing = {h.value for h in HazardType} - set(v)
        if missing:
            raise ValueError(f"hazard_severity_factors missing: {sorted(missing)}")
        return v

    @field_validator("confidence_thresholds")
    @classmethod
    def _check_thresholds(cls, v: dict[str, float]) -> dict[str, float]:
        for hazard, thr in v.items():
            HazardType(hazard)
            if not 0.0 <= float(thr) <= 1.0:
                raise ValueError(f"confidence threshold for {hazard} must be within 0..1")
        return v

    @field_validator("camera_hazards")
    @classmethod
    def _check_camera_hazards(cls, v: str) -> str:
        _parse_camera_hazards(v)  # raises ValueError on a malformed entry or unknown hazard
        return v

    @field_validator("allowed_video_extensions")
    @classmethod
    def _normalise_ext(cls, v: list[str]) -> list[str]:
        return [e.lower() if e.startswith(".") else f".{e.lower()}" for e in v]

    @model_validator(mode="after")
    def _cross_checks(self) -> "Settings":
        if self.risk_weight_confidence + self.risk_weight_persistence + self.risk_weight_severity <= 0:
            raise ValueError("at least one risk weight must be > 0")
        if not (0 <= self.severity_band_low_max < self.severity_band_medium_max < self.severity_band_high_max <= 100):
            raise ValueError("severity bands must satisfy 0 <= low < medium < high <= 100")
        if self.temporal_min_hits > self.temporal_window_frames:
            raise ValueError("temporal_min_hits cannot exceed temporal_window_frames")
        if self.environment == "production" and self.jwt_secret_key == DEFAULT_JWT_SECRET:
            raise ValueError("JWT_SECRET_KEY must be set in production")
        return self

    # ------------------------------------------------------------------
    def resolve_path(self, value: str | Path) -> Path:
        """Resolve a configured path relative to the project root."""
        p = Path(value)
        return p if p.is_absolute() else (PROJECT_ROOT / p).resolve()

    @property
    def upload_path(self) -> Path:
        return self.resolve_path(self.upload_dir)

    @property
    def sample_video_path(self) -> Path:
        return self.resolve_path(self.sample_video_dir)

    @property
    def hls_path(self) -> Path:
        return self.resolve_path(self.hls_dir)

    @property
    def evidence_path(self) -> Path:
        return self.resolve_path(self.evidence_dir)

    @property
    def accident_classifier_skip_camera_names(self) -> set[str]:
        return {n.strip() for n in self.accident_classifier_skip_cameras.split(",") if n.strip()}

    @property
    def accident_classifier_skip_source_names(self) -> set[str]:
        return {n.strip() for n in self.accident_classifier_skip_sources.split(",") if n.strip()}

    @property
    def camera_hazard_map(self) -> dict[str, list[HazardType]]:
        return _parse_camera_hazards(self.camera_hazards)

    def confirms_collisions_for(self, camera_name: str, source_type: str, source_uri: str) -> bool:
        """Whether a camera's collisions go through the accident classifier (see the skip settings)."""
        if camera_name in self.accident_classifier_skip_camera_names:
            return False
        return not (source_type == "FILE" and Path(source_uri).name in self.accident_classifier_skip_source_names)

    @property
    def accident_classifier_file(self) -> Path:
        return self.resolve_path(self.accident_classifier_path)

    @property
    def accident_densenet_file(self) -> Path:
        return self.resolve_path(self.accident_densenet_path)

    @property
    def weights_path(self) -> Path:
        return self.resolve_path(self.model_weights_path)

    @property
    def incidents_path(self) -> Path:
        return self.resolve_path(self.incidents_dir)

    @property
    def vehicle_weights_path(self) -> Path:
        return self.resolve_path(self.vision_vehicle_weights)

    @property
    def fire_smoke_weights_path(self) -> Path:
        return self.resolve_path(self.vision_fire_smoke_weights)

    @property
    def max_upload_bytes(self) -> int:
        return self.max_upload_mb * 1024 * 1024

    def threshold_for(self, hazard: HazardType) -> float:
        return float(self.confidence_thresholds.get(hazard.value, self.default_confidence_threshold))

    def public_view(self) -> dict:
        """Configuration safe to show in the dashboard (no secrets, no full paths)."""
        return {
            "app_name": self.app_name,
            "app_version": self.app_version,
            "environment": self.environment,
            "detector_mode": self.detector_mode,
            "model_weights_file": Path(self.model_weights_path).name,
            "frame_stride": self.frame_stride,
            "max_frame_width": self.max_frame_width,
            "default_confidence_threshold": self.default_confidence_threshold,
            "confidence_thresholds": {h.value: self.threshold_for(h) for h in HazardType},
            "temporal_window_frames": self.temporal_window_frames,
            "temporal_min_hits": self.temporal_min_hits,
            "temporal_end_after_missed": self.temporal_end_after_missed,
            "risk_weights": {
                "confidence": self.risk_weight_confidence,
                "persistence": self.risk_weight_persistence,
                "severity": self.risk_weight_severity,
            },
            "persistence_saturation_frames": self.persistence_saturation_frames,
            "hazard_severity_factors": self.hazard_severity_factors,
            "severity_bands": {
                "LOW": [0, self.severity_band_low_max],
                "MEDIUM": [self.severity_band_low_max, self.severity_band_medium_max],
                "HIGH": [self.severity_band_medium_max, self.severity_band_high_max],
                "CRITICAL": [self.severity_band_high_max, 100],
            },
            "incident_dedup_window_seconds": self.incident_dedup_window_seconds,
            "max_upload_mb": self.max_upload_mb,
            "allowed_video_extensions": self.allowed_video_extensions,
            "external_dispatch": "NOT IMPLEMENTED - recommendations only",
        }


# ----------------------------------------------------------------------
def _read_dotenv(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.is_file():
        return values
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, val = line.partition("=")
        val = val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in "\"'":
            val = val[1:-1]
        values[key.strip()] = val
    return values


def _coerce(name: str, raw: str):
    if name in _JSON_FIELDS:
        return json.loads(raw)
    if name in _LIST_FIELDS:
        raw = raw.strip()
        if raw.startswith("["):
            return json.loads(raw)
        return [item.strip() for item in raw.split(",") if item.strip()]
    return raw


def load_settings(env: dict[str, str] | None = None, dotenv_path: Path | None = None) -> Settings:
    """Build settings from (in priority order) ``env`` / os.environ, then .env."""
    source: dict[str, str] = _read_dotenv(dotenv_path or PROJECT_ROOT / ".env")
    source.update(os.environ if env is None else env)
    data = {}
    for name in Settings.model_fields:
        key = name.upper()
        if key in source:
            data[name] = _coerce(name, source[key])
    if not data.get("google_maps_api_key") and source.get("VITE_GOOGLE_MAPS_API_KEY", "").strip():
        data["google_maps_api_key"] = source["VITE_GOOGLE_MAPS_API_KEY"].strip()      # accepted alias (this app has no Vite build)
    settings = Settings.model_validate(data)
    logger.info("Google Maps key: %s; map provider: %s", "configured" if settings.google_maps_api_key.strip() else "NOT configured", settings.map_provider)
    if settings.jwt_secret_key == DEFAULT_JWT_SECRET:
        logger.warning("JWT_SECRET_KEY is using the placeholder value; set it in .env")
    return settings


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return load_settings()
