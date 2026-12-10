"""Detection Agent: model interface and implementations.

Two implementations exist:

* ``YoloHazardDetector`` — wraps a *custom-trained* Ultralytics YOLO model whose
  class names are mapped to supported hazards via ``MODEL_CLASS_MAP``. The model
  classes are verified on load; a stock COCO model has no hazard classes and is
  therefore rejected with ``MODEL_NOT_AVAILABLE`` instead of producing fake
  hazard detections.
* ``DemoFireColorDetector`` — a clearly labelled **demonstration** heuristic that
  flags bright red/orange/yellow regions as "fire-like". It exists only so the
  full pipeline can be demonstrated without trained weights. It is not a fire
  detector: any orange object can trigger it, and real fire can be missed.
* ``DemoCollisionHeuristic`` — a **demonstration** motion heuristic for road
  accidents: two moving objects merge and the merged object then stays stopped.
  It does not recognise vehicles; queues, parking and occlusions can trigger it
  and many real crashes are missed.
* ``DemoHazardDetector`` — runs both demo heuristics (used when no trained model). When the team's
  accident classifier is installed (``accident_classifier.py``) every collision candidate must also be
  confirmed by it.

Weights are never downloaded automatically; only a local file is loaded.
"""
from __future__ import annotations

import threading
from abc import ABC, abstractmethod
from dataclasses import dataclass, field, replace
from pathlib import Path

import cv2
import numpy as np

from backend.app.ai.accident_classifier import AccidentCropClassifier, ClassifierStatus, crop_region
from backend.app.core.enums import HazardType, ModelStatus


class ModelNotAvailableError(RuntimeError):
    code = "MODEL_NOT_AVAILABLE"


@dataclass(frozen=True)
class Detection:
    hazard_type: HazardType
    confidence: float
    bbox: tuple[float, float, float, float]  # x1, y1, x2, y2 (pixels)
    raw_label: str
    is_demo: bool = False
    # Vision engine only: tracker ids, evidence and region info of this detection (JSON-safe; never confidence-like claims)
    meta: dict | None = field(default=None, compare=False, hash=False)

    def scaled(self, factor: float) -> "Detection":
        x1, y1, x2, y2 = self.bbox
        return replace(self, bbox=(x1 * factor, y1 * factor, x2 * factor, y2 * factor))


@dataclass
class DetectorInfo:
    status: ModelStatus
    mode: str
    name: str
    is_demo: bool
    supported_hazards: list[str] = field(default_factory=list)
    message: str = ""
    model_classes: list[str] = field(default_factory=list)
    accident_classifier: ClassifierStatus | None = None

    def as_dict(self) -> dict:
        return {
            "accident_classifier": self.accident_classifier.as_dict() if self.accident_classifier else None,
            "model_status": self.status.value,
            "mode": self.mode,
            "detector": self.name,
            "is_demo": self.is_demo,
            "supported_hazards": self.supported_hazards,
            "unsupported_hazards": sorted({h.value for h in HazardType} - set(self.supported_hazards)),
            "message": self.message,
            "model_classes": self.model_classes,
        }


class BaseDetector(ABC):
    name: str = "base"
    is_demo: bool = False

    @property
    @abstractmethod
    def supported_hazards(self) -> set[HazardType]: ...

    @abstractmethod
    def detect(self, image: np.ndarray) -> list[Detection]:
        """Return hazard detections for one BGR image."""

    def for_stream(self, *, confirm_collisions: bool = True) -> "BaseDetector":
        """Detector to use for one video stream. Stateless detectors return themselves;
        detectors that keep per-stream state (motion history) return a fresh instance.
        ``confirm_collisions=False`` skips the accident classifier for this stream (demo camera)."""
        return self

    @property
    def confirms_collisions(self) -> bool:
        """True when road-accident candidates are confirmed by the team accident classifier."""
        return False

    # A detector with its own thresholds (the vision engine applies per-class confidences itself) opts out of the
    # pipeline's per-hazard confidence filter; ``frame_state`` is the per-frame tracking overlay (vision only).
    applies_own_thresholds: bool = False
    is_vision: bool = False


# ----------------------------------------------------------------------
class YoloHazardDetector(BaseDetector):
    name = "ultralytics-yolo"
    is_demo = False

    def __init__(self, weights_path: Path, class_map: dict[str, str], device: str = "cpu", min_confidence: float = 0.1):
        weights_path = Path(weights_path)
        if not weights_path.is_file():
            raise ModelNotAvailableError(
                f"model weights not found at '{weights_path.name}'. Train a hazard model (see ml/training) "
                "and set MODEL_WEIGHTS_PATH, or use DETECTOR_MODE=demo."
            )
        try:
            from ultralytics import YOLO  # imported lazily: heavy dependency (torch)
        except ImportError as exc:
            raise ModelNotAvailableError(
                "ultralytics is not installed. Install requirements-ml.txt to enable YOLO inference."
            ) from exc

        self._model = YOLO(str(weights_path))
        self._device = device
        self._min_conf = min_confidence
        self._lock = threading.Lock()  # a single model instance is not guaranteed thread-safe
        names = self._model.names
        self.model_classes = [str(n) for n in (names.values() if isinstance(names, dict) else names)]
        self._label_to_hazard = {
            label: HazardType(class_map[label.strip().lower()])
            for label in self.model_classes
            if label.strip().lower() in class_map
        }
        if not self._label_to_hazard:
            preview = ", ".join(self.model_classes[:12])
            raise ModelNotAvailableError(
                f"none of the model's classes map to a supported hazard (classes: {preview}...). "
                "A generic COCO model cannot detect fire, smoke, accidents, sparks or falls; "
                "a custom-trained model is required."
            )

    @property
    def supported_hazards(self) -> set[HazardType]:
        return set(self._label_to_hazard.values())

    def detect(self, image: np.ndarray) -> list[Detection]:
        with self._lock:
            results = self._model.predict(image, conf=self._min_conf, device=self._device, verbose=False)
        out: list[Detection] = []
        for result in results:
            boxes = getattr(result, "boxes", None)
            if boxes is None:
                continue
            for cls_id, conf, xyxy in zip(boxes.cls.tolist(), boxes.conf.tolist(), boxes.xyxy.tolist(), strict=False):
                label = str(result.names[int(cls_id)])
                hazard = self._label_to_hazard.get(label)
                if hazard is None:
                    continue  # class the model knows but we don't treat as a hazard
                out.append(Detection(hazard, float(conf), tuple(float(v) for v in xyxy), label))
        return out


# ----------------------------------------------------------------------
class DemoFireColorDetector(BaseDetector):
    """DEMO ONLY. HSV colour heuristic for bright flame-coloured regions."""

    name = "demo-fire-colour-heuristic"
    is_demo = True
    RAW_LABEL = "demo:fire_like_colour"

    def __init__(self, min_area_ratio: float = 0.004, hue_max: int = 35, sat_min: int = 120, val_min: int = 170):
        self.min_area_ratio = min_area_ratio
        self.lower = np.array([0, sat_min, val_min], dtype=np.uint8)
        self.upper = np.array([hue_max, 255, 255], dtype=np.uint8)
        self._kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))

    @property
    def supported_hazards(self) -> set[HazardType]:
        return {HazardType.FIRE}

    def detect(self, image: np.ndarray) -> list[Detection]:
        hsv = cv2.cvtColor(image, cv2.COLOR_BGR2HSV)
        mask = cv2.inRange(hsv, self.lower, self.upper)
        mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, self._kernel)
        contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        frame_area = float(image.shape[0] * image.shape[1])
        out: list[Detection] = []
        for contour in contours:
            area = cv2.contourArea(contour)
            ratio = area / frame_area
            if ratio < self.min_area_ratio:
                continue
            x, y, w, h = cv2.boundingRect(contour)
            region = hsv[y : y + h, x : x + w]
            region_mask = mask[y : y + h, x : x + w] > 0
            brightness = float(region[..., 2][region_mask].mean()) / 255.0 if region_mask.any() else 0.0
            # Heuristic score, NOT a calibrated probability.
            score = 0.35 + 0.35 * brightness + 0.30 * min(1.0, ratio / 0.03)
            out.append(
                Detection(HazardType.FIRE, round(min(score, 0.99), 3), (float(x), float(y), float(x + w), float(y + h)),
                          self.RAW_LABEL, is_demo=True)
            )
        return out


# ----------------------------------------------------------------------
class DemoSmokeDetector(BaseDetector):
    """DEMO ONLY. Motion + colour heuristic for smoke: a large, *moving* (MOG2 foreground), low-saturation,
    mid-brightness, low-texture grey region. It has no notion of what smoke is: fog, steam, dust, a grey vehicle
    or a lighting change can trigger it, and thin or dark smoke is missed. Stateful: one instance per stream."""

    name = "demo-smoke-motion-heuristic"
    is_demo = True
    RAW_LABEL = "demo:smoke_like_grey_motion"

    def __init__(self, min_area_ratio: float = 0.03, sat_max: int = 70, val_range: tuple[int, int] = (70, 235),
                 max_edge_density: float = 0.06):
        self.min_area_ratio, self.sat_max, self.val_range, self.max_edge_density = min_area_ratio, sat_max, val_range, max_edge_density
        self._bg = cv2.createBackgroundSubtractorMOG2(history=60, varThreshold=22, detectShadows=False)
        self._kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))

    @property
    def supported_hazards(self) -> set[HazardType]:
        return {HazardType.SMOKE}

    def for_stream(self, *, confirm_collisions: bool = True) -> "DemoSmokeDetector":
        return DemoSmokeDetector(self.min_area_ratio, self.sat_max, self.val_range, self.max_edge_density)

    def detect(self, image: np.ndarray) -> list[Detection]:
        small = cv2.resize(image, (320, int(320 * image.shape[0] / image.shape[1])))
        fg = self._bg.apply(small)
        hsv = cv2.cvtColor(small, cv2.COLOR_BGR2HSV)
        grey = (hsv[..., 1] <= self.sat_max) & (hsv[..., 2] >= self.val_range[0]) & (hsv[..., 2] <= self.val_range[1])
        mask = ((fg > 0) & grey).astype(np.uint8) * 255
        mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, self._kernel)
        mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, self._kernel)
        contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        edges = cv2.Canny(cv2.cvtColor(small, cv2.COLOR_BGR2GRAY), 60, 140)
        total = float(small.shape[0] * small.shape[1])
        scale = image.shape[1] / small.shape[1]
        out: list[Detection] = []
        for c in contours:
            ratio = cv2.contourArea(c) / total
            if ratio < self.min_area_ratio:
                continue
            x, y, w, h = cv2.boundingRect(c)
            edge_density = float((edges[y:y + h, x:x + w] > 0).mean())
            if edge_density > self.max_edge_density:
                continue    # sharp edges: a solid object, not a soft plume
            score = 0.40 + 0.35 * min(1.0, ratio / 0.15) + 0.20 * (1.0 - edge_density / self.max_edge_density)
            out.append(Detection(HazardType.SMOKE, round(min(score, 0.95), 3),
                                 (x * scale, y * scale, (x + w) * scale, (y + h) * scale), self.RAW_LABEL, is_demo=True))
        return out


class DemoSparkDetector(BaseDetector):
    """DEMO ONLY. Flash heuristic for an electrical spark / arc: a small, near-white core surrounded by orange-yellow
    that is flickering (strong change from the previous sampled frame at that spot); steady lamps are ignored. Welding, camera flashes, headlights,
    sun glints and lens flare look the same to it. Stateful (previous frame): one instance per stream."""

    name = "demo-spark-flash-heuristic"
    is_demo = True
    RAW_LABEL = "demo:spark_like_flash"

    def __init__(self, min_area_ratio: float = 0.0004, max_area_ratio: float = 0.03, rise: int = 70):
        self.min_area_ratio, self.max_area_ratio, self.rise = min_area_ratio, max_area_ratio, rise
        self._prev: np.ndarray | None = None
        self._kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))

    @property
    def supported_hazards(self) -> set[HazardType]:
        return {HazardType.ELECTRICAL_SPARK}

    def for_stream(self, *, confirm_collisions: bool = True) -> "DemoSparkDetector":
        return DemoSparkDetector(self.min_area_ratio, self.max_area_ratio, self.rise)

    def detect(self, image: np.ndarray) -> list[Detection]:
        small = cv2.resize(image, (320, int(320 * image.shape[0] / image.shape[1])))
        gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
        prev, self._prev = self._prev, gray
        if prev is None:
            return []
        hsv = cv2.cvtColor(small, cv2.COLOR_BGR2HSV)
        core = (hsv[..., 2] >= 235) & (hsv[..., 1] <= 110)                       # white-hot core
        changed = cv2.dilate((np.abs(gray.astype(np.int16) - prev.astype(np.int16)) >= self.rise).astype(np.uint8),
                             self._kernel, iterations=2) > 0                               # flickered since last sample
        mask = cv2.dilate((core & changed).astype(np.uint8) * 255, self._kernel, iterations=2)
        contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        total = float(small.shape[0] * small.shape[1])
        scale = image.shape[1] / small.shape[1]
        out: list[Detection] = []
        for c in contours:
            ratio = cv2.contourArea(c) / total
            if not (self.min_area_ratio <= ratio <= self.max_area_ratio):
                continue
            x, y, w, h = cv2.boundingRect(c)
            pad = max(w, h) // 2 + 2
            x0, y0, x1, y1 = max(0, x - pad), max(0, y - pad), min(small.shape[1], x + w + pad), min(small.shape[0], y + h + pad)
            ring = hsv[y0:y1, x0:x1]
            warm = float(((ring[..., 0] <= 35) & (ring[..., 1] >= 90) & (ring[..., 2] >= 150)).mean())
            if warm < 0.04:
                continue     # white flash without a warm halo: not spark-like
            score = 0.45 + 0.30 * min(1.0, warm / 0.25) + 0.20 * min(1.0, ratio / 0.004)
            out.append(Detection(HazardType.ELECTRICAL_SPARK, round(min(score, 0.95), 3),
                                 (x0 * scale, y0 * scale, x1 * scale, y1 * scale), self.RAW_LABEL, is_demo=True))
        return out


# ----------------------------------------------------------------------
def _box(x: int, y: int, w: int, h: int) -> tuple[float, float, float, float]:
    return (float(x), float(y), float(x + w), float(y + h))


def _overlap(a, b) -> float:
    """Intersection area of two (x1, y1, x2, y2) boxes."""
    return max(0.0, min(a[2], b[2]) - max(a[0], b[0])) * max(0.0, min(a[3], b[3]) - max(a[1], b[1]))


def _iou(a, b) -> float:
    inter = _overlap(a, b)
    union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / union if union > 0 else 0.0


def _centre(b) -> tuple[float, float]:
    return ((b[0] + b[2]) / 2.0, (b[1] + b[3]) / 2.0)


def aabb_proximity(a, b, tolerance: float = 0.05) -> bool:
    """Axis-aligned bounding-box (AABB) collision-candidate test from the team's CCTVAccidentDetection
    project (``proximityCheck``): two (x1, y1, x2, y2) boxes are candidates when they overlap, or when the
    gap between them is below ``tolerance`` x the sum of their half-sizes on both axes.

    This only says two objects are touching or very close; it is not evidence that they collided."""
    half_w = (a[2] - a[0]) / 2.0 + (b[2] - b[0]) / 2.0
    half_h = (a[3] - a[1]) / 2.0 + (b[3] - b[1]) / 2.0
    (ax, ay), (bx, by) = _centre(a), _centre(b)
    gap_x, gap_y = abs(ax - bx) - half_w, abs(ay - by) - half_h
    return gap_x < tolerance * half_w and gap_y < tolerance * half_h


def collision_pairs(boxes, tolerance: float = 0.05) -> list[tuple[int, int]]:
    """Index pairs of all boxes that pass ``aabb_proximity`` (every pair of several vehicles is checked)."""
    return [(i, j) for i in range(len(boxes)) for j in range(i + 1, len(boxes))
            if aabb_proximity(boxes[i], boxes[j], tolerance)]


class DemoCollisionHeuristic:
    """DEMO ONLY. Motion heuristic for a road collision, evaluated on the sampled frames of one stream.

    1. Background subtraction (MOG2) gives moving foreground blobs; blobs are matched to the
       previous frame's blobs to estimate their speed (pixels per sampled frame).
    2. A blob that overlaps two previously separate, *moving* blobs whose predicted boxes pass the
       AABB proximity test (``aabb_proximity``) is an impact candidate.
    3. The candidate is reported only while the merged blob stays put (centre moves less than
       ``stop_ratio`` x the pre-impact speed) and keeps its size. Vehicles that merge while
       passing each other keep moving or change shape, and are discarded.

    Temporal validation in the pipeline then requires the report on several consecutive samples.
    It is not a vehicle or crash classifier; see the module docstring for its limits.
    """

    RAW_LABEL = "demo:collision_motion"

    def __init__(self, min_area_ratio: float = 0.002, min_speed_ratio: float = 0.012, stop_ratio: float = 0.25,
                 max_size_change: float = 0.2, warmup_frames: int = 3, learning_rate: float = 0.005,
                 max_area_ratio: float = 0.2, global_change_ratio: float = 0.35, aabb_tolerance: float = 0.05):
        self.min_area_ratio = min_area_ratio
        self.aabb_tolerance = aabb_tolerance
        self.min_speed_ratio = min_speed_ratio
        self.stop_ratio = stop_ratio
        self.max_size_change = max_size_change
        self.warmup_frames = warmup_frames
        # Fixed slow learning rate after warm-up: MOG2's automatic rate (1/frames seen) would absorb
        # stopped vehicles into the background within a few samples early in a clip.
        self.learning_rate = learning_rate
        self.max_area_ratio = max_area_ratio            # larger blobs are not a vehicle (lighting, shadows)
        self.global_change_ratio = global_change_ratio  # this much foreground = camera moved / scene changed
        self._bg = cv2.createBackgroundSubtractorMOG2(history=300, varThreshold=36, detectShadows=False)
        self._open = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
        self._dilate = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))
        self._tracks: list[dict] = []    # blobs of the previous sampled frame: box, speed, velocity
        self._impacts: list[dict] = []   # impact candidates being followed
        self._frames = 0

    def _blobs(self, image: np.ndarray) -> list[tuple[float, float, float, float]] | None:
        """Foreground blobs, or None when most of the frame changed at once (camera shake, cut, exposure)."""
        gray = cv2.GaussianBlur(cv2.cvtColor(image, cv2.COLOR_BGR2GRAY), (5, 5), 0)
        fg = self._bg.apply(gray, learningRate=-1 if self._frames <= self.warmup_frames else self.learning_rate)
        frame_area = float(image.shape[0] * image.shape[1])
        if cv2.countNonZero(fg) > self.global_change_ratio * frame_area:
            return None
        fg = cv2.morphologyEx(fg, cv2.MORPH_OPEN, self._open)
        fg = cv2.dilate(fg, self._dilate)
        contours, _ = cv2.findContours(fg, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        min_area, max_area = self.min_area_ratio * frame_area, self.max_area_ratio * frame_area
        boxes = [_box(*cv2.boundingRect(c)) for c in contours if cv2.contourArea(c) >= min_area]
        return [b for b in boxes if (b[2] - b[0]) * (b[3] - b[1]) <= max_area]

    def detect(self, image: np.ndarray) -> list[Detection]:
        self._frames += 1
        blobs = self._blobs(image)
        if blobs is None:  # whole-scene change: motion history is meaningless, start over
            self._tracks, self._impacts = [], []
            return []
        width = float(image.shape[1])
        min_speed = self.min_speed_ratio * width
        if self._frames <= self.warmup_frames:  # background model still settling
            self._tracks = [{"box": b, "speed": 0.0, "v": (0.0, 0.0)} for b in blobs]
            return []

        tracks = []
        for b in blobs:
            # match against where previous blobs are expected to be now
            prev = [t for t in self._tracks
                    if _overlap(b, (t["box"][0] + t["v"][0], t["box"][1] + t["v"][1],
                                    t["box"][2] + t["v"][0], t["box"][3] + t["v"][1])) > 0]
            cx, cy = _centre(b)
            if len(prev) == 1:
                px, py = _centre(prev[0]["box"])
                v = (cx - px, cy - py)
                tracks.append({"box": b, "speed": float(np.hypot(*v)), "v": v})
            else:
                tracks.append({"box": b, "speed": max((t["speed"] for t in prev), default=0.0), "v": (0.0, 0.0)})
            moving = [t for t in prev if t["speed"] >= min_speed]
            # AABB stage: two of the moving objects must touch / nearly touch where they are expected now
            predicted = [(t["box"][0] + t["v"][0], t["box"][1] + t["v"][1],
                          t["box"][2] + t["v"][0], t["box"][3] + t["v"][1]) for t in moving]
            if (len(moving) >= 2 and collision_pairs(predicted, self.aabb_tolerance)
                    and not any(_iou(b, i["box"]) > 0.3 for i in self._impacts)):
                self._impacts.append({"box": b, "pre_speed": max(t["speed"] for t in moving), "still": 0, "missing": 0})
        self._tracks = tracks

        out: list[Detection] = []
        kept = []
        for imp in self._impacts:
            match = max(blobs, key=lambda b: _iou(b, imp["box"]), default=None)
            if match is None or _iou(match, imp["box"]) < 0.3:
                imp["missing"] += 1
                if imp["missing"] <= 2:
                    kept.append(imp)
                continue
            imp["missing"] = 0
            (ox, oy), (nx, ny) = _centre(imp["box"]), _centre(match)
            moved = float(np.hypot(nx - ox, ny - oy))
            old_area = (imp["box"][2] - imp["box"][0]) * (imp["box"][3] - imp["box"][1])
            new_area = (match[2] - match[0]) * (match[3] - match[1])
            size_change = abs(new_area - old_area) / max(old_area, 1.0)
            if moved <= self.stop_ratio * imp["pre_speed"] and size_change <= self.max_size_change:
                imp["still"] += 1
            elif moved > 0.6 * imp["pre_speed"] or size_change > 2 * self.max_size_change:
                continue  # merged blob keeps moving or reshapes: vehicles passed each other
            else:
                imp["still"] = 0
            imp["box"] = match
            kept.append(imp)
            if imp["still"] >= 1:
                # Heuristic score, NOT a calibrated probability.
                score = 0.55 + 0.25 * min(1.0, imp["pre_speed"] / (0.03 * width)) + 0.04 * min(imp["still"], 5)
                out.append(Detection(HazardType.ROAD_ACCIDENT, round(min(score, 0.99), 3), match,
                                     self.RAW_LABEL, is_demo=True))
        self._impacts = kept
        return out


class DemoHazardDetector(BaseDetector):
    """DEMO ONLY. Fire colour, collision motion, smoke motion/colour and spark-flash heuristics. One instance per
    stream (``for_stream``).

    With ``classifier`` set, a collision candidate is reported only if the team's accident classifier
    scores its crop at or above its threshold; the reported confidence is then that score."""

    name = "demo-heuristics"
    is_demo = True
    CONFIRMED_LABEL = "motion+team_classifier:accident"
    MAX_SCORED_PER_FRAME = 3   # largest candidates only: DenseNet-201 is ~0.5 s per crop on a CPU
    REUSE_IOU = 0.7            # a stopped crash keeps (almost) the same box ...
    REUSE_FRAMES = 4           # ... so its score is reused for a few sampled frames instead of recomputed

    def __init__(self, fire: DemoFireColorDetector | None = None, classifier: AccidentCropClassifier | None = None):
        self.fire = fire or DemoFireColorDetector()
        self.classifier = classifier
        self.collision = DemoCollisionHeuristic()
        self.smoke = DemoSmokeDetector()
        self.spark = DemoSparkDetector()
        self._frame = 0
        self._scored: list[tuple[tuple[float, float, float, float], float, int]] = []  # box, score, frame

    @property
    def supported_hazards(self) -> set[HazardType]:
        return {HazardType.FIRE, HazardType.ROAD_ACCIDENT, HazardType.SMOKE, HazardType.ELECTRICAL_SPARK}

    def for_stream(self, *, confirm_collisions: bool = True) -> "DemoHazardDetector":
        # the fire heuristic and the classifier are stateless (classifier is thread-safe) and shared
        return DemoHazardDetector(self.fire, self.classifier if confirm_collisions else None)

    @property
    def confirms_collisions(self) -> bool:
        return self.classifier is not None

    def detect(self, image: np.ndarray) -> list[Detection]:
        self._frame += 1
        collisions = self.collision.detect(image)
        if self.classifier is not None and collisions:
            collisions = self._confirm(image, collisions)
        return self.fire.detect(image) + collisions + self.smoke.detect(image) + self.spark.detect(image)

    def _confirm(self, image: np.ndarray, candidates: list[Detection]) -> list[Detection]:
        area = lambda d: (d.bbox[2] - d.bbox[0]) * (d.bbox[3] - d.bbox[1])  # noqa: E731
        candidates = sorted(candidates, key=area, reverse=True)[: self.MAX_SCORED_PER_FRAME]
        self._scored = [e for e in self._scored if self._frame - e[2] <= self.REUSE_FRAMES]
        scores: list[float | None] = []
        for d in candidates:
            prev = max(self._scored, key=lambda e: _iou(e[0], d.bbox), default=None)
            scores.append(prev[1] if prev is not None and _iou(prev[0], d.bbox) >= self.REUSE_IOU else None)
        todo = [i for i, sc in enumerate(scores) if sc is None]
        if todo:
            fresh = self.classifier.score([crop_region(image, candidates[i].bbox) for i in todo])
            for i, sc in zip(todo, fresh, strict=True):
                scores[i] = sc
                self._scored.append((candidates[i].bbox, sc, self._frame))
        return [replace(d, confidence=round(min(sc, 0.999), 3), raw_label=self.CONFIRMED_LABEL)
                for d, sc in zip(candidates, scores, strict=True) if sc >= self.classifier.threshold]


# ----------------------------------------------------------------------
def build_detector(mode: str, weights_path: Path, class_map: dict[str, str], device: str = "cpu",
                   min_confidence: float = 0.1, accident_classifier: AccidentCropClassifier | None = None,
                   classifier_status: ClassifierStatus | None = None) -> tuple[BaseDetector | None, DetectorInfo]:
    """Create the configured detector.

    * ``yolo``: trained model or nothing (``MODEL_NOT_AVAILABLE``).
    * ``demo``: the labelled demo heuristic.
    * ``auto``: trained model if usable, otherwise the demo heuristic (status ``DEMO_MODE``).
    """
    if mode in ("yolo", "auto"):
        try:
            det = YoloHazardDetector(weights_path, class_map, device, min_confidence)
            return det, DetectorInfo(
                ModelStatus.READY, mode, det.name, False,
                sorted(h.value for h in det.supported_hazards),
                f"loaded {Path(weights_path).name}", det.model_classes,
            )
        except ModelNotAvailableError as exc:
            if mode == "yolo":
                return None, DetectorInfo(ModelStatus.MODEL_NOT_AVAILABLE, mode, "none", False, [], str(exc))
            reason = str(exc)
    else:
        reason = "DETECTOR_MODE=demo"

    demo = DemoHazardDetector(classifier=accident_classifier)
    confirm = (" Collision candidates are confirmed by the team accident classifier."
               if accident_classifier is not None else "")
    return demo, DetectorInfo(
        ModelStatus.DEMO_MODE, mode, demo.name, True, sorted(h.value for h in demo.supported_hazards),
        "DEMONSTRATION MODE: colour heuristic for fire-like regions, motion heuristic for vehicle collisions, "
        f"grey-motion heuristic for smoke and flash heuristic for electrical sparks; not validated hazard detectors.{confirm} Reason: {reason}",
        accident_classifier=classifier_status,
    )
