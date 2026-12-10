"""YOLO model adapters and per-stream ByteTrack.

Loaded weights are shared between streams (one lock per model); every stream owns its trackers, so track ids never
leak between cameras. Ids are re-numbered 1, 2, 3 ... per stream, but always come from ByteTrack's output, never
from a counter of ours. Missing torch / ultralytics / weights raise ``ModelNotAvailableError`` with the reason; nothing is
downloaded here (see scripts/setup/fetch_vision_models.py).
"""
from __future__ import annotations

import logging
import threading
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace

import numpy as np

from backend.app.ai.detector import ModelNotAvailableError

logger = logging.getLogger(__name__)

# COCO classes treated as road vehicles (id -> label)
VEHICLE_CLASSES = {1: "bicycle", 2: "car", 3: "motorcycle", 5: "bus", 7: "truck"}
FIRE_SMOKE_ALIASES = {"fire": "FIRE", "flame": "FIRE", "flames": "FIRE", "smoke": "SMOKE"}


def resolve_device(requested: str) -> str:
    try:
        import torch
    except ImportError as exc:
        raise ModelNotAvailableError("torch is not installed (pip install -r requirements-ml.txt)") from exc
    if requested and requested != "auto":
        if requested.startswith("cuda") and not torch.cuda.is_available():
            raise ModelNotAvailableError(f"VISION_DEVICE={requested} but CUDA is not available")
        return requested
    return "cuda:0" if torch.cuda.is_available() else "cpu"


def system_info() -> dict:
    """CPU / RAM / CUDA facts for the dashboard (best effort; nothing is assumed)."""
    import os
    info: dict = {"cpu_count": os.cpu_count(), "cuda_available": False, "gpu": None}
    try:
        import psutil
        vm = psutil.virtual_memory()
        info["ram_total_gb"], info["ram_available_gb"] = round(vm.total / 2**30, 1), round(vm.available / 2**30, 1)
    except ImportError:
        pass
    try:
        import torch
        info["torch"] = torch.__version__
        info["cuda_available"] = bool(torch.cuda.is_available())
        if info["cuda_available"]:
            info["gpu"] = torch.cuda.get_device_name(0)
    except ImportError:
        info["torch"] = None
    return info


@dataclass
class RawDet:
    box: tuple[float, float, float, float]
    conf: float
    cls_id: int


class YoloModel:
    """One loaded Ultralytics model with a lock around inference."""

    def __init__(self, weights: Path, device: str, imgsz: int):
        weights = Path(weights)
        if not weights.is_file():
            raise ModelNotAvailableError(
                f"weights not found at '{weights.name}'; run scripts/setup/fetch_vision_models.py")
        try:
            from ultralytics import YOLO
        except ImportError as exc:
            raise ModelNotAvailableError("ultralytics is not installed (pip install -r requirements-ml.txt)") from exc
        self.path = weights
        self.device = device
        self.imgsz = imgsz
        self.half = device.startswith("cuda")
        self._model = YOLO(str(weights))
        self.names = {int(k): str(v) for k, v in dict(self._model.names).items()}
        self._lock = threading.Lock()
        self._model.predict(np.zeros((imgsz, imgsz, 3), np.uint8), imgsz=imgsz, device=device, half=self.half,
                            verbose=False)    # warm-up: first call allocates/compiles

    def predict(self, image: np.ndarray, conf: float, classes: list[int] | None = None) -> list[RawDet]:
        with self._lock:
            res = self._model.predict(image, conf=conf, imgsz=self.imgsz, device=self.device, half=self.half,
                                      classes=classes, verbose=False)[0]
        b = res.boxes
        if b is None or len(b) == 0:
            return []
        xyxy, cf, cl = b.xyxy.cpu().numpy(), b.conf.cpu().numpy(), b.cls.cpu().numpy()
        return [RawDet(tuple(float(v) for v in xyxy[i]), float(cf[i]), int(cl[i])) for i in range(len(cf))]


class ByteTrackStream:
    """ByteTrack (Ultralytics implementation) for one stream and one family of objects."""

    def __init__(self, high: float, low: float, new: float, buffer: int, match: float):
        try:
            from ultralytics.trackers.byte_tracker import BYTETracker
        except ImportError as exc:
            raise ModelNotAvailableError("ultralytics is not installed (pip install -r requirements-ml.txt)") from exc
        args = SimpleNamespace(tracker_type="bytetrack", track_high_thresh=high, track_low_thresh=low,
                               new_track_thresh=new, track_buffer=buffer, match_thresh=match, fuse_score=True)
        self._tracker = BYTETracker(args)
        self._local: dict[int, int] = {}

    def update(self, dets: list[RawDet], shape: tuple[int, int]) -> list[tuple[int, float, int, tuple]]:
        """Returns (local_track_id, confidence, class_id, xyxy) for every confirmed track matched in this frame."""
        from ultralytics.engine.results import Boxes
        arr = (np.array([[*d.box, d.conf, d.cls_id] for d in dets], dtype=np.float32)
               if dets else np.zeros((0, 6), np.float32))
        out = self._tracker.update(Boxes(arr, shape))
        res = []
        for row in out:   # x1, y1, x2, y2, track_id, score, cls, idx
            raw = int(row[4])
            local = self._local.setdefault(raw, len(self._local) + 1)
            res.append((local, float(row[5]), int(row[6]), tuple(float(v) for v in row[:4])))
        return res


class VisionModels:
    """The shared, loaded models of the process."""

    def __init__(self, settings):
        self.settings = settings
        self.device = resolve_device(settings.vision_device)
        self.vehicle = YoloModel(settings.vehicle_weights_path, self.device, settings.vision_imgsz)
        missing = [v for v in VEHICLE_CLASSES.values() if v not in self.vehicle.names.values()]
        if missing:
            raise ModelNotAvailableError(
                f"vehicle model '{self.vehicle.path.name}' has no COCO class(es) {missing}; use a COCO-trained YOLO")
        self.fire_smoke: YoloModel | None = None
        self.fire_smoke_error: str | None = None
        self.fire_smoke_classes: dict[int, str] = {}
        try:
            fs = YoloModel(settings.fire_smoke_weights_path, self.device, settings.vision_imgsz)
            mapped = {i: FIRE_SMOKE_ALIASES[n.strip().lower()] for i, n in fs.names.items()
                      if n.strip().lower() in FIRE_SMOKE_ALIASES}
            if not set(mapped.values()) >= {"FIRE", "SMOKE"}:
                raise ModelNotAvailableError(
                    f"fire/smoke model classes {list(fs.names.values())} must include fire and smoke")
            self.fire_smoke, self.fire_smoke_classes = fs, mapped
        except ModelNotAvailableError as exc:
            self.fire_smoke_error = str(exc)
            logger.warning("fire/smoke detection unavailable: %s", exc)

    def new_vehicle_tracker(self) -> ByteTrackStream:
        s = self.settings
        return ByteTrackStream(s.tracker_high_thresh, s.tracker_low_thresh, s.tracker_new_thresh,
                               s.tracker_buffer_frames, s.tracker_match_thresh)
