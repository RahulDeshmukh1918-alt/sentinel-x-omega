"""Generate a SYNTHETIC road-junction clip for the demo collision heuristic.

The clip is computer-generated (no real vehicles or crash): a top-down junction,
seen as a fixed CCTV view.

* ~1.2 s  NEAR MISS: two cars pass each other closely in opposite lanes. Their motion
          blobs touch for a moment but both keep driving: must NOT become an incident.
* ~4.0 s  COLLISION: an eastbound car hits a southbound car in the junction; both stop
          and stay stopped with debris on the road: should become ONE road-accident incident.
* ~6-9 s  another car passes the crash site (traffic keeps moving around it).

No red/orange/yellow is used, so the fire heuristic has nothing to flag.

    python scripts/setup/generate_accident_video.py   # -> data/sample_videos/synthetic_accident_demo.mp4
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[2]

ASPHALT, GRASS, MARKING = (58, 58, 58), (34, 58, 36), (170, 170, 170)


def _car(frame, cx: float, cy: float, w: int, h: int, colour, angle: float = 0.0) -> None:
    pts = cv2.boxPoints(((float(cx), float(cy)), (float(w), float(h)), float(angle))).astype(np.int32)
    cv2.fillConvexPoly(frame, pts, colour)
    cv2.polylines(frame, [pts], True, (20, 20, 20), 1)


def _background(w: int, h: int) -> np.ndarray:
    frame = np.full((h, w, 3), GRASS, dtype=np.uint8)
    cv2.rectangle(frame, (0, 170), (w, 270), ASPHALT, -1)       # east-west road
    cv2.rectangle(frame, (270, 0), (370, h), ASPHALT, -1)       # north-south road
    for x in range(0, w, 40):                                    # lane markings (not inside the junction)
        if not 262 <= x <= 370:
            cv2.line(frame, (x, 220), (x + 20, 220), MARKING, 2)
    for y in range(0, h, 40):
        if not 162 <= y <= 270:
            cv2.line(frame, (320, y), (320, y + 20), MARKING, 2)
    for y in (170, 270):                                         # kerbs
        cv2.line(frame, (0, y), (270, y), (95, 95, 95), 2)
        cv2.line(frame, (370, y), (w, y), (95, 95, 95), 2)
    cv2.rectangle(frame, (262, 154), (378, 286), (75, 75, 75), 1)  # junction box
    return frame


def generate(out_path: Path, seconds: float = 12.0, fps: int = 25, size=(640, 360), impact_at: float | None = 4.0,
             near_miss_at: float | None = 1.2, seed: int = 11) -> Path:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    w, h = size
    fourcc = cv2.VideoWriter_fourcc(*{".mp4": "mp4v", ".webm": "VP80"}.get(out_path.suffix.lower(), "MJPG"))
    writer = cv2.VideoWriter(str(out_path), fourcc, fps, (w, h))
    if not writer.isOpened():
        raise RuntimeError(f"OpenCV could not open a video writer for {out_path}")
    rng = np.random.default_rng(seed)
    base = _background(w, h)
    debris = [(int(rng.integers(262, 330)), int(rng.integers(218, 270)), int(rng.integers(2, 4))) for _ in range(14)]
    try:
        for i in range(int(seconds * fps)):
            t = i / fps
            frame = base.copy()
            if near_miss_at is not None:
                # cyan car westbound (upper lane) and green car eastbound (lower lane) pass at x~160
                _car(frame, 160 - 180 * (t - near_miss_at), 203, 64, 26, (200, 200, 60))
                _car(frame, 160 + 170 * (t - near_miss_at), 229, 64, 26, (70, 170, 60))
            if impact_at is not None:
                if t < impact_at:          # approach: blue car eastbound, white car southbound
                    _car(frame, 248 - 150 * (impact_at - t), 242, 64, 28, (200, 110, 40))
                    _car(frame, 294, 242 - 130 * (impact_at - t), 28, 60, (225, 225, 225))
                else:                      # after impact: both stopped, white car knocked askew
                    for x, y, r in debris:
                        cv2.circle(frame, (x, y), r, (150, 150, 150), -1)
                    _car(frame, 252, 244, 64, 28, (200, 110, 40), angle=-6)
                    _car(frame, 302, 238, 28, 60, (225, 225, 225), angle=18)
                # northbound car passing the crash site in the far lane
                _car(frame, 348, h + 40 - 120 * (t - 6.0), 26, 58, (180, 180, 190))
            noise = rng.integers(0, 6, size=frame.shape, dtype=np.uint8)
            writer.write(cv2.add(frame, noise))
    finally:
        writer.release()
    return out_path


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", type=Path, default=ROOT / "data" / "sample_videos" / "synthetic_accident_demo.mp4")
    ap.add_argument("--seconds", type=float, default=12.0)
    args = ap.parse_args(argv)
    print(f"wrote {generate(args.out, seconds=args.seconds)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
