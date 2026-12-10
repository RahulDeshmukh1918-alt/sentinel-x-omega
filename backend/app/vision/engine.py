"""Per-stream vision engine and the detector adapter for the existing pipeline.

    frame -> YOLO vehicles -> ByteTrack -> TrackBook (history, direction, motion anomalies)
                                                   `-> AccidentEngine (contact + stop/aftermath evidence)
          -> YOLO fire/smoke -> ByteTrack per class -> region history (size trend)
          -> Detection objects (+ meta with ids and evidence) and a FrameState for drawing

``VisionHazardDetector`` has the ``BaseDetector`` interface, so the existing temporal validation, incident
management, alerts and persistence run unchanged on top of it.
"""
from __future__ import annotations

import logging
import time
from collections import deque
from dataclasses import dataclass, field

import numpy as np

from backend.app.ai.detector import BaseDetector, Detection, DetectorInfo, ModelNotAvailableError
from backend.app.core.enums import HazardType, ModelStatus
from backend.app.vision.accident import AccidentEngine, AccidentParams
from backend.app.vision.annotator import DrawRegion, DrawTrack, FrameState
from backend.app.vision.models import VEHICLE_CLASSES, RawDet, VisionModels, system_info
from backend.app.vision.tracks import TrackBook, area

logger = logging.getLogger(__name__)

GROW, SHRINK = 1.25, 0.80


def _trend(tr, lookback_s: float = 1.5) -> str:
    """Is a fire/smoke region expanding or shrinking (box area now vs ~1.5 s ago)?"""
    if tr.duration_s < lookback_s or len(tr.history) < 3:
        return "unknown"
    past = [h for h in tr.history if h[0] <= tr.last_t - lookback_s]
    if not past:
        return "unknown"
    a0, a1 = past[-1][3] * past[-1][4], tr.history[-1][3] * tr.history[-1][4]
    if a0 <= 0:
        return "unknown"
    r = a1 / a0
    return "expanding" if r >= GROW else "shrinking" if r <= SHRINK else "stable"


@dataclass
class FrameAnalysis:
    state: FrameState
    detections: list[Detection]
    vehicle_tracks: list[dict]
    region_tracks: list[dict]
    counts: dict = field(default_factory=dict)


class VisionEngine:
    """All mutable state of one stream. Not thread-safe; one instance per job."""

    def __init__(self, models: VisionModels, settings):
        self.models, self.s = models, settings
        self.vehicle_tracker = models.new_vehicle_tracker()
        self.region_trackers = ({h: models.new_vehicle_tracker() for h in ("FIRE", "SMOKE")}
                                if models.fire_smoke else {})
        self.book: TrackBook | None = None
        self.region_books: dict[str, TrackBook] = {}
        self.accident = AccidentEngine(AccidentParams.from_settings(settings))
        self._ms = deque(maxlen=20)
        self.vehicles_ever: set[int] = set()
        self.last: FrameAnalysis | None = None

    @property
    def fps(self) -> float:
        return 1000.0 / (sum(self._ms) / len(self._ms)) if self._ms else 0.0

    def process(self, image: np.ndarray, t: float, frame_index: int) -> FrameAnalysis:
        t0 = time.perf_counter()
        h, w = image.shape[:2]
        s = self.s
        if self.book is None:
            self.book = TrackBook(frame_w=float(w))
            self.region_books = {k: TrackBook(frame_w=float(w), max_lost_s=3.0, flag_motion=False)
                                 for k in self.region_trackers}

        # --- vehicles
        raw = self.models.vehicle.predict(image, conf=s.tracker_low_thresh, classes=list(VEHICLE_CLASSES))
        tracked = self.vehicle_tracker.update(raw, (h, w))
        dets = [(tid, VEHICLE_CLASSES.get(cid, "vehicle"), conf, box) for tid, conf, cid, box in tracked
                if conf >= s.vehicle_confidence]
        active = self.book.update(t, dets)
        self.vehicles_ever.update(tr.track_id for tr in active)
        candidates = self.accident.update(t, self.book)
        involved = {i for c in candidates for i in c.vehicle_ids}

        # --- fire / smoke
        detections: list[Detection] = []
        regions: list[DrawRegion] = []
        region_dicts: list[dict] = []
        present: dict[str, list] = {}
        if self.models.fire_smoke is not None:
            fs = self.models.fire_smoke
            raws = fs.predict(image, conf=min(s.tracker_low_thresh, s.fire_confidence, s.smoke_confidence))
            for hazard, tracker in self.region_trackers.items():
                mine = [d for d in raws if self.models.fire_smoke_classes.get(d.cls_id) == hazard]
                thr = s.fire_confidence if hazard == "FIRE" else s.smoke_confidence
                out = tracker.update([RawDet(d.box, d.conf, 0) for d in mine], (h, w))
                book = self.region_books[hazard]
                shown = book.update(t, [(tid, hazard.lower(), conf, box) for tid, conf, _c, box in out if conf >= thr])
                present[hazard] = shown
        co = bool(present.get("FIRE")) and bool(present.get("SMOKE"))
        for hazard, shown in present.items():
            for tr in shown:
                trend = _trend(tr)
                ratio = round(area(tr.bbox) / float(w * h), 5)
                regions.append(DrawRegion(hazard, tr.track_id, tr.conf, tr.bbox, trend, tr.trail(s.track_trail_seconds)))
                region_dicts.append({"track_id": tr.track_id, "class": hazard.lower(), "confidence": round(tr.conf, 3),
                                     "bbox": [round(v, 1) for v in tr.bbox], "area_ratio": ratio, "trend": trend,
                                     "duration_s": round(tr.duration_s, 2)})
                detections.append(Detection(
                    HazardType(hazard), tr.conf, tuple(tr.bbox), f"yolo:{hazard.lower()}",
                    meta={"track_id": tr.track_id, "area_ratio": ratio, "trend": trend, "co_hazard": co,
                          "region_duration_s": round(tr.duration_s, 2)}))

        # --- accidents
        accidents = []
        for c in candidates:
            accidents.append({"ids": list(c.vehicle_ids), "bbox": c.bbox, "score": c.score})
            detections.append(Detection(
                HazardType.ROAD_ACCIDENT, c.score, tuple(c.bbox), "rules:collision_candidate",
                meta={"vehicle_ids": list(c.vehicle_ids), "vehicle_classes": list(c.vehicle_classes),
                      "evidence": c.evidence, "reasons": list(c.reasons), "contact_time_s": c.contact_time_s,
                      "method": c.method}))

        vehicles = [DrawTrack(tr.track_id, tr.cls, tr.conf, tr.bbox, tr.trail(s.track_trail_seconds),
                              tr.track_id in involved) for tr in active]
        vehicle_dicts = []
        for tr in active:
            d = tr.as_dict(float(w))
            d["in_accident_candidate"] = tr.track_id in involved
            vehicle_dicts.append(d)
        self._ms.append((time.perf_counter() - t0) * 1000.0)
        state = FrameState(t, frame_index, vehicles, regions, accidents, round(self.fps, 1))
        self.last = FrameAnalysis(state, detections, vehicle_dicts, region_dicts, {
            "vehicles_in_view": len(active), "vehicles_tracked_total": len(self.vehicles_ever),
            "fire": len(present.get("FIRE", [])), "smoke": len(present.get("SMOKE", [])),
            "accident_candidates": len(candidates)})
        return self.last


class VisionHazardDetector(BaseDetector):
    """``BaseDetector`` adapter. ``for_stream`` returns an instance with its own engine (tracker state)."""

    name = "vision-yolo-bytetrack"
    is_demo = False
    is_vision = True
    applies_own_thresholds = True

    def __init__(self, models: VisionModels, settings, engine: VisionEngine | None = None):
        self.models, self.settings = models, settings
        self.engine = engine
        self._clock = (0, 0.0)
        self.latest: FrameAnalysis | None = None

    @property
    def supported_hazards(self) -> set[HazardType]:
        out = {HazardType.ROAD_ACCIDENT}
        if self.models.fire_smoke is not None:
            out |= {HazardType.FIRE, HazardType.SMOKE}
        return out

    def for_stream(self, *, confirm_collisions: bool = True) -> "VisionHazardDetector":
        return VisionHazardDetector(self.models, self.settings, VisionEngine(self.models, self.settings))

    def set_clock(self, frame_index: int, time_s: float) -> None:
        self._clock = (frame_index, time_s)

    def detect(self, image: np.ndarray) -> list[Detection]:
        if self.engine is None:
            self.engine = VisionEngine(self.models, self.settings)
        self.latest = self.engine.process(image, self._clock[1], self._clock[0])
        return self.latest.detections

    @property
    def frame_state(self) -> FrameState | None:
        return self.latest.state if self.latest else None


def build_vision_detector(settings) -> tuple[VisionHazardDetector | None, DetectorInfo]:
    """The vision detector or a clear MODEL_NOT_AVAILABLE; never a silent fallback to heuristics."""
    try:
        models = VisionModels(settings)
    except ModelNotAvailableError as exc:
        return None, DetectorInfo(ModelStatus.MODEL_NOT_AVAILABLE, "vision", "none", False, [], str(exc))
    det = VisionHazardDetector(models, settings)
    sysinfo = system_info()
    notes = [f"vehicles: {models.vehicle.path.name} (COCO YOLO) + ByteTrack on {models.device}",
             "accidents: RULE-BASED candidates from tracked-vehicle contact, sudden stop and aftermath "
             "(not a validated accident classifier)"]
    notes.append(f"fire/smoke: {models.fire_smoke.path.name}" if models.fire_smoke
                 else f"fire/smoke: UNAVAILABLE ({models.fire_smoke_error})")
    classes = sorted(models.vehicle.names[i] for i in VEHICLE_CLASSES) + (
        sorted(models.fire_smoke.names.values()) if models.fire_smoke else [])
    info = DetectorInfo(ModelStatus.READY, "vision", det.name, False,
                        sorted(h.value for h in det.supported_hazards), "; ".join(notes), classes)
    logger.info("vision detector ready: %s (cuda=%s)", info.message, sysinfo.get("cuda_available"))
    return det, info
