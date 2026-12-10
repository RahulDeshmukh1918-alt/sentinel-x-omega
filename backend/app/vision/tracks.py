"""Per-stream track bookkeeping: position history, direction, motion and stationary time.

The *identities* come from the tracker (ByteTrack); this module only records what each identified object did.
Speeds are in image space (frame widths per second): without camera calibration a real-world speed cannot be
derived from CCTV footage, so none is reported.
"""
from __future__ import annotations

import math
from collections import deque
from dataclasses import dataclass, field

BBox = tuple[float, float, float, float]  # x1, y1, x2, y2

STATIONARY_SPEED = 0.012   # frame widths / second below which a vehicle counts as not moving


def centre(b: BBox) -> tuple[float, float]:
    return (b[0] + b[2]) / 2.0, (b[1] + b[3]) / 2.0


def area(b: BBox) -> float:
    return max(0.0, b[2] - b[0]) * max(0.0, b[3] - b[1])


def intersection(a: BBox, b: BBox) -> float:
    return max(0.0, min(a[2], b[2]) - max(a[0], b[0])) * max(0.0, min(a[3], b[3]) - max(a[1], b[1]))


def iou(a: BBox, b: BBox) -> float:
    inter = intersection(a, b)
    union = area(a) + area(b) - inter
    return inter / union if union > 0 else 0.0


def compass(dx: float, dy: float) -> str:
    """Direction of image-space motion; +y is down in the image, i.e. towards a typical elevated camera."""
    if math.hypot(dx, dy) < 1e-6:
        return "stationary"
    ang = (math.degrees(math.atan2(-dy, dx)) + 360.0) % 360.0   # 0 = right, 90 = up the image
    names = ["right", "up-right", "up", "up-left", "left", "down-left", "down", "down-right"]
    label = names[int(((ang + 22.5) % 360) // 45)]
    return {"up": "away from camera", "down": "toward camera"}.get(label, label)


def heading_degrees(dx: float, dy: float) -> float:
    return math.degrees(math.atan2(dy, dx))


def angle_between(h1: float, h2: float) -> float:
    d = abs(h1 - h2) % 360.0
    return 360.0 - d if d > 180.0 else d


@dataclass
class Track:
    track_id: int
    cls: str
    conf: float
    bbox: BBox
    first_t: float
    last_t: float
    hits: int = 1
    missed: int = 0
    # (t, cx, cy, w, h); long enough for the accident engine's look-back and the trail
    history: deque = field(default_factory=lambda: deque(maxlen=400))
    flags: set = field(default_factory=set)        # "sudden_stop", "trajectory_change": motion anomalies, NOT accidents
    stationary_since: float | None = None

    @property
    def centre(self) -> tuple[float, float]:
        return centre(self.bbox)

    @property
    def duration_s(self) -> float:
        return max(0.0, self.last_t - self.first_t)

    @property
    def active(self) -> bool:
        return self.missed == 0

    def velocity(self, t_from: float, t_to: float) -> tuple[float, float] | None:
        """Mean image-space velocity (px/s) over the history between two timestamps."""
        pts = [h for h in self.history if t_from <= h[0] <= t_to]
        if len(pts) < 2:
            return None
        dt = pts[-1][0] - pts[0][0]
        if dt <= 0:
            return None
        return (pts[-1][1] - pts[0][1]) / dt, (pts[-1][2] - pts[0][2]) / dt

    def speed(self, t_from: float, t_to: float, frame_w: float) -> float | None:
        v = self.velocity(t_from, t_to)
        return None if v is None else math.hypot(*v) / max(frame_w, 1.0)

    def trail(self, seconds: float) -> list[tuple[float, float]]:
        if seconds <= 0:
            return []
        cut = self.last_t - seconds
        return [(h[1], h[2]) for h in self.history if h[0] >= cut]

    def heading(self, window_s: float = 1.0) -> float | None:
        v = self.velocity(self.last_t - window_s, self.last_t)
        if v is None or math.hypot(*v) < 1e-6:
            return None
        return heading_degrees(*v)

    def as_dict(self, frame_w: float) -> dict:
        v = self.velocity(self.last_t - 1.0, self.last_t)
        cx, cy = self.centre
        speed = None if v is None else round(math.hypot(*v) / max(frame_w, 1.0), 4)
        moving = speed is not None and speed >= STATIONARY_SPEED
        return {
            "track_id": self.track_id, "class": self.cls, "confidence": round(self.conf, 3),
            "bbox": [round(x, 1) for x in self.bbox], "position": [round(cx, 1), round(cy, 1)],
            "direction": compass(*v) if v and moving else "stationary",
            "speed_frame_widths_per_s": speed,
            "duration_s": round(self.duration_s, 2), "status": "active" if self.active else "lost",
            "flags": sorted(self.flags),
        }


class TrackBook:
    """Holds every track of one stream. ``update`` is called once per analysed frame with the tracker's output."""

    def __init__(self, frame_w: float = 1.0, max_lost_s: float = 2.0, flag_motion: bool = True):
        self.frame_w = frame_w
        self.max_lost_s = max_lost_s
        self.flag_motion = flag_motion
        self.tracks: dict[int, Track] = {}
        self.ever_seen: set[int] = set()

    def update(self, t: float, detections: list[tuple[int, str, float, BBox]]) -> list[Track]:
        """``detections``: (track_id, class, confidence, bbox) from the tracker for the frame at time ``t``."""
        seen = set()
        for tid, cls, conf, bbox in detections:
            seen.add(tid)
            tr = self.tracks.get(tid)
            if tr is None:
                tr = Track(tid, cls, conf, bbox, first_t=t, last_t=t)
                self.tracks[tid] = tr
                self.ever_seen.add(tid)
            else:
                tr.cls, tr.conf, tr.bbox, tr.last_t = cls, conf, bbox, t
                tr.hits += 1
                tr.missed = 0
            cx, cy = centre(bbox)
            tr.history.append((t, cx, cy, bbox[2] - bbox[0], bbox[3] - bbox[1]))
            self._motion(tr, t)
        for tid in list(self.tracks):
            if tid in seen:
                continue
            tr = self.tracks[tid]
            tr.missed += 1
            if t - tr.last_t > self.max_lost_s:
                del self.tracks[tid]
        return [tr for tr in self.tracks.values() if tr.active]

    def _motion(self, tr: Track, t: float) -> None:
        sp = tr.speed(t - 0.8, t, self.frame_w)
        if sp is None:
            return
        if sp < STATIONARY_SPEED:
            tr.stationary_since = tr.stationary_since if tr.stationary_since is not None else t
        else:
            tr.stationary_since = None
        if not self.flag_motion:
            return
        before = tr.speed(t - 2.5, t - 0.8, self.frame_w)
        if before is not None and before >= 0.05 and sp <= 0.25 * before:
            tr.flags.add("sudden_stop")
        h_now, h_before = tr.heading(0.8), None
        v_before = tr.velocity(t - 2.5, t - 0.8)
        if v_before and math.hypot(*v_before) / max(self.frame_w, 1) >= 0.05:
            h_before = heading_degrees(*v_before)
        if h_now is not None and h_before is not None and sp >= 0.03 and angle_between(h_now, h_before) >= 60:
            tr.flags.add("trajectory_change")

    def stationary_for(self, tr: Track, t: float) -> float:
        return 0.0 if tr.stationary_since is None else max(0.0, t - tr.stationary_since)

    def active_tracks(self) -> list[Track]:
        return [tr for tr in self.tracks.values() if tr.active]
