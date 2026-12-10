"""Frame annotation: boxes, labels, tracking trails and hazard overlays. Pure OpenCV drawing."""
from __future__ import annotations

from dataclasses import dataclass, field

import cv2
import numpy as np

GREEN, RED, ORANGE, YELLOW = (60, 200, 60), (40, 40, 235), (0, 140, 255), (0, 225, 255)
WHITE, BLACK = (255, 255, 255), (20, 20, 20)
FONT = cv2.FONT_HERSHEY_SIMPLEX


@dataclass
class DrawTrack:
    track_id: int
    cls: str
    conf: float
    bbox: tuple
    trail: list = field(default_factory=list)
    in_accident: bool = False


@dataclass
class DrawRegion:
    hazard: str            # "FIRE" | "SMOKE"
    track_id: int
    conf: float
    bbox: tuple
    trend: str = "unknown"
    trail: list = field(default_factory=list)


@dataclass
class FrameState:
    """Everything drawn on a frame, in the coordinates of the frame it is drawn on."""
    time_s: float = 0.0
    frame_index: int = 0
    vehicles: list[DrawTrack] = field(default_factory=list)
    regions: list[DrawRegion] = field(default_factory=list)
    accidents: list[dict] = field(default_factory=list)       # {"ids": [..], "bbox": (..), "score": float}
    fps: float = 0.0

    def scaled(self, k: float) -> "FrameState":
        s = lambda b: tuple(v * k for v in b)                                    # noqa: E731
        t = lambda tr: [(x * k, y * k) for x, y in tr]                           # noqa: E731
        return FrameState(
            self.time_s, self.frame_index,
            [DrawTrack(v.track_id, v.cls, v.conf, s(v.bbox), t(v.trail), v.in_accident) for v in self.vehicles],
            [DrawRegion(r.hazard, r.track_id, r.conf, s(r.bbox), r.trend, t(r.trail)) for r in self.regions],
            [{**a, "bbox": s(a["bbox"])} for a in self.accidents], self.fps)


def _label(img, text, x, y, colour, scale=0.5):
    (w, h), base = cv2.getTextSize(text, FONT, scale, 1)
    y0 = max(h + 4, y)
    cv2.rectangle(img, (x, y0 - h - 4), (x + w + 4, y0 + base - 2), colour, -1)
    cv2.putText(img, text, (x + 2, y0 - 2), FONT, scale, BLACK if colour in (YELLOW, ORANGE) else WHITE, 1, cv2.LINE_AA)


def _trail(img, pts, colour):
    n = len(pts)
    for i in range(1, n):
        a = i / n
        cv2.line(img, (int(pts[i - 1][0]), int(pts[i - 1][1])), (int(pts[i][0]), int(pts[i][1])),
                 tuple(int(c * (0.35 + 0.65 * a)) for c in colour), 1 + int(2 * a), cv2.LINE_AA)


def class_label(cls: str, track_id: int) -> str:
    return f"{'BIKE' if cls in ('bicycle', 'motorcycle') else cls.upper()} #{track_id:03d}"


def annotate(frame: np.ndarray, state: FrameState, *, show_trails: bool = True, show_conf: bool = True,
             highlight_id: int | None = None, footer: str | None = None) -> np.ndarray:
    """Draw ``state`` on a copy of ``frame``. Green: normal vehicles; red: vehicles of a possible accident;
    orange: fire; yellow: smoke."""
    out = frame.copy()
    scale = max(0.4, min(0.8, out.shape[1] / 1600))
    for v in state.vehicles:
        colour = RED if v.in_accident else GREEN
        x1, y1, x2, y2 = (int(c) for c in v.bbox)
        if show_trails:
            _trail(out, v.trail, colour)
        thick = 3 if (v.in_accident or v.track_id == highlight_id) else 2
        cv2.rectangle(out, (x1, y1), (x2, y2), colour, thick)
        if v.track_id == highlight_id:
            cv2.rectangle(out, (x1 - 4, y1 - 4), (x2 + 4, y2 + 4), WHITE, 1)
        text = class_label(v.cls, v.track_id) + (f" {v.conf:.2f}" if show_conf else "")
        _label(out, text, x1, y1 - 2, colour, scale)
    for r in state.regions:
        colour = ORANGE if r.hazard == "FIRE" else YELLOW
        x1, y1, x2, y2 = (int(c) for c in r.bbox)
        if show_trails:
            _trail(out, r.trail, colour)
        cv2.rectangle(out, (x1, y1), (x2, y2), colour, 2)
        trend = {"expanding": " ^", "shrinking": " v"}.get(r.trend, "")
        _label(out, f"{r.hazard} #{r.track_id}" + (f" {r.conf:.2f}" if show_conf else "") + trend, x1, y1 - 2, colour, scale)
    for a in state.accidents:
        x1, y1, x2, y2 = (int(c) for c in a["bbox"])
        cv2.rectangle(out, (x1 - 6, y1 - 6), (x2 + 6, y2 + 6), RED, 2, cv2.LINE_AA)
    h, w = out.shape[:2]
    banner = []
    if state.accidents:
        ids = sorted({i for a in state.accidents for i in a["ids"]})
        banner.append((f"ACCIDENT DETECTED (candidate)  vehicles {', '.join('#%d' % i for i in ids)}", RED))
    if any(r.hazard == "FIRE" for r in state.regions):
        banner.append(("FIRE DETECTED", ORANGE))
    if any(r.hazard == "SMOKE" for r in state.regions):
        banner.append(("SMOKE DETECTED", YELLOW))
    for i, (text, colour) in enumerate(banner):
        cv2.rectangle(out, (0, i * 26), (w, i * 26 + 24), colour, -1)
        cv2.putText(out, text, (8, i * 26 + 17), FONT, 0.55, BLACK if colour in (YELLOW, ORANGE) else WHITE, 1, cv2.LINE_AA)
    if footer:
        cv2.rectangle(out, (0, h - 20), (w, h), BLACK, -1)
        cv2.putText(out, footer, (6, h - 6), FONT, 0.42, (200, 200, 200), 1, cv2.LINE_AA)
    return out
