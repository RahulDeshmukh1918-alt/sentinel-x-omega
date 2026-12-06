"""Generate SYNTHETIC hazard clips for the seven demo cameras (browser-playable VP8 .webm).

    python scripts/setup/generate_hazard_videos.py            # writes any missing clips to data/sample_videos/
    python scripts/setup/generate_hazard_videos.py --force    # regenerate

Every clip is computer-generated: a dusk street scene with moving traffic and one staged hazard. They are NOT
real footage of fire, smoke or electrical faults. They exist so the demo detectors have something that behaves
like the hazard (and so each camera card can play a video in the browser). Road-accident cameras do not use
these: they play the team's real CCTV clips (scripts/setup/fetch_real_clips.py) or, if those are not
installed, the synthetic crash from generate_accident_video.py.

Clips: demo_fire_a / demo_fire_b, demo_smoke_a / demo_smoke_b, demo_spark.
"""
from __future__ import annotations

import argparse
import math
import sys
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[2]
W, H, FPS, SECONDS = 640, 360, 25, 16


def _background(variant: int) -> np.ndarray:
    """Dusk street: sky gradient, building silhouettes with lit windows, road."""
    rng = np.random.default_rng(100 + variant)
    img = np.zeros((H, W, 3), np.uint8)
    for y in range(H):
        t = y / H
        img[y, :] = (int(46 + 30 * t), int(34 + 20 * t), int(26 + 10 * t))      # BGR: deep blue-grey
    x = 0
    while x < W:
        bw, bh = int(rng.integers(50, 110)), int(rng.integers(90, 190))
        top = int(H * 0.68) - bh
        cv2.rectangle(img, (x, top), (x + bw, int(H * 0.68)), (30 + variant * 4, 28, 26), -1)
        for wy in range(top + 8, int(H * 0.68) - 8, 16):
            for wx in range(x + 8, x + bw - 8, 14):
                if rng.random() < 0.35:
                    cv2.rectangle(img, (wx, wy), (wx + 6, wy + 8), (70, 150, 190), -1)
        x += bw + int(rng.integers(0, 8))
    cv2.rectangle(img, (0, int(H * 0.68)), (W, H), (52, 52, 54), -1)
    for lx in range(0, W, 70):
        cv2.line(img, (lx, int(H * 0.84)), (lx + 34, int(H * 0.84)), (150, 150, 150), 2)
    return img


def _traffic(frame: np.ndarray, t: float) -> None:
    for lane, speed, col in ((0.74, 70, (110, 110, 118)), (0.9, -95, (96, 100, 108))):
        x = int((t * speed) % (W + 150)) - 75
        if speed < 0:
            x = W - x
        cv2.rectangle(frame, (x, int(H * lane)), (x + 64, int(H * lane) + 20), col, -1)
        cv2.rectangle(frame, (x + 14, int(H * lane) - 9), (x + 48, int(H * lane)), tuple(int(c * 0.8) for c in col), -1)


def _fire(frame: np.ndarray, t: float, rng: np.random.Generator, cx: int, cy: int, scale: float) -> None:
    flicker = 1.0 + 0.14 * math.sin(t * 17) + 0.06 * rng.standard_normal()
    r = int(30 * scale * flicker)
    glow = frame.copy()
    cv2.circle(glow, (cx, cy), int(r * 3), (20, 70, 150), -1)
    cv2.addWeighted(cv2.GaussianBlur(glow, (0, 0), 25), 0.5, frame, 0.5, 0, frame)
    cv2.ellipse(frame, (cx, cy), (r, int(r * 1.6)), 0, 0, 360, (0, 85, 250), -1)
    cv2.ellipse(frame, (cx + int(4 * math.sin(t * 9)), cy + 6), (int(r * 0.62), int(r * 1.05)), 0, 0, 360, (0, 175, 255), -1)
    cv2.ellipse(frame, (cx, cy + 12), (int(r * 0.3), int(r * 0.55)), 0, 0, 360, (140, 235, 255), -1)
    for k in range(6):                                              # rising embers
        ph = (t * 1.3 + k * 0.37) % 1.0
        ex = cx + int(math.sin(k * 7 + t * 3) * r * 0.9)
        cv2.circle(frame, (ex, cy - int(ph * r * 3.2)), 2, (40, 160, 255), -1)


def _smoke(frame: np.ndarray, t: float, t0: float, cx: int, cy: int, scale: float, variant: int) -> None:
    age = max(0.0, t - t0)
    layer = np.zeros((H, W), np.float32)
    n = 16
    for k in range(n):
        ph = age - k * 0.32
        if ph <= 0:
            continue
        rise = min(ph, 6.0) * 26 * scale
        px = cx + int(math.sin(k * 1.9 + t * 0.6 + variant) * (14 + ph * 9) * scale)
        py = cy - int(rise)
        rad = int((22 + ph * 17) * scale)
        cv2.circle(layer, (px, py), rad, min(1.0, 0.55 + 0.04 * k), -1)
    layer = cv2.GaussianBlur(layer, (0, 0), 14)
    layer = np.clip(layer * (0.92 + 0.08 * math.sin(t * 2.3)), 0, 1)[..., None]
    grey = np.full_like(frame, (148, 148, 152), np.uint8)
    frame[:] = (frame * (1 - 0.88 * layer) + grey * 0.88 * layer).astype(np.uint8)


def _spark(frame: np.ndarray, t: float, rng: np.random.Generator) -> None:
    """Transformer on a pole with an intermittently arcing insulator."""
    px = int(W * 0.58)
    cv2.rectangle(frame, (px - 4, int(H * 0.2)), (px + 4, int(H * 0.7)), (44, 48, 54), -1)
    cv2.rectangle(frame, (px - 46, int(H * 0.26)), (px + 46, int(H * 0.30)), (50, 54, 60), -1)
    cv2.rectangle(frame, (px + 10, int(H * 0.36)), (px + 44, int(H * 0.5)), (62, 66, 72), -1)      # transformer can
    cv2.line(frame, (0, int(H * 0.27)), (px - 46, int(H * 0.28)), (40, 40, 44), 2)
    cv2.line(frame, (px + 46, int(H * 0.28)), (W, int(H * 0.25)), (40, 40, 44), 2)
    if (t % 4.0) < 0.3 or rng.random() > 0.78:                       # brief gaps so it is not a constant lamp
        return
    ax, ay = px + int(rng.integers(-34, 34)), int(H * 0.28) + int(rng.integers(-6, 7))
    halo = frame.copy()
    cv2.circle(halo, (ax, ay), 34, (20, 90, 200), -1)
    cv2.addWeighted(cv2.GaussianBlur(halo, (0, 0), 12), 0.55, frame, 0.45, 0, frame)
    cv2.circle(frame, (ax, ay), int(rng.integers(7, 13)), (60, 160, 255), -1)       # warm ring
    cv2.circle(frame, (ax, ay), int(rng.integers(4, 8)), (255, 255, 255), -1)       # white-hot core
    for _ in range(int(rng.integers(5, 11))):                       # sparks
        ang, ln = rng.uniform(0, 2 * math.pi), rng.uniform(10, 38)
        cv2.line(frame, (ax, ay), (ax + int(math.cos(ang) * ln), ay + int(math.sin(ang) * ln) + 6), (60, 190, 255), 1)


CLIPS = {
    "demo_fire_a.webm": ("fire", dict(variant=1, fx=0.60, fy=0.50, scale=1.0, start=2.5)),
    "demo_fire_b.webm": ("fire", dict(variant=2, fx=0.35, fy=0.56, scale=1.15, start=3.5)),
    "demo_smoke_a.webm": ("smoke", dict(variant=3, fx=0.55, fy=0.62, scale=1.0, start=2.0)),
    "demo_smoke_b.webm": ("smoke", dict(variant=4, fx=0.32, fy=0.64, scale=1.2, start=3.0)),
    "demo_spark.webm": ("spark", dict(variant=5)),
}


def generate(out: Path, kind: str, variant: int, fx: float = 0.5, fy: float = 0.5, scale: float = 1.0,
             start: float = 2.0) -> Path:
    out.parent.mkdir(parents=True, exist_ok=True)
    writer = cv2.VideoWriter(str(out), cv2.VideoWriter_fourcc(*"VP80"), FPS, (W, H))
    if not writer.isOpened():
        raise RuntimeError(f"OpenCV could not open a VP8 writer for {out}")
    base = _background(variant)
    rng = np.random.default_rng(variant)
    try:
        for i in range(FPS * SECONDS):
            t = i / FPS
            frame = base.copy()
            _traffic(frame, t)
            if kind == "fire" and t >= start:
                _fire(frame, t, rng, int(W * fx), int(H * fy), scale)
            elif kind == "smoke":
                _smoke(frame, t, start, int(W * fx), int(H * fy), scale, variant)
            elif kind == "spark":
                _spark(frame, t, rng)
            writer.write(cv2.add(frame, rng.integers(0, 5, size=frame.shape, dtype=np.uint8)))
    finally:
        writer.release()
    return out


def ensure(sample_dir: Path, force: bool = False) -> list[Path]:
    """Create every missing clip (all of them with ``force``); returns the paths that were written."""
    written = []
    for name, (kind, params) in CLIPS.items():
        path = sample_dir / name
        if force or not path.is_file() or path.stat().st_size < 1000:
            generate(path, kind, **params)
            written.append(path)
    return written


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out-dir", type=Path, default=ROOT / "data" / "sample_videos")
    ap.add_argument("--force", action="store_true")
    args = ap.parse_args(argv)
    written = ensure(args.out_dir, args.force)
    for p in written:
        print(f"wrote {p}")
    if not written:
        print("all hazard clips already present (use --force to regenerate)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
