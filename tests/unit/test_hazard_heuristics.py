"""Smoke and electrical-spark demo heuristics, exercised on short renders of the synthetic demo scenes."""
from __future__ import annotations

import numpy as np

from backend.app.ai.detector import DemoSmokeDetector, DemoSparkDetector
from backend.app.core.enums import HazardType
from scripts.setup import generate_hazard_videos as gen


def _frames(kind, seconds=10, stride=5, variant=3):
    rng = np.random.default_rng(variant)
    base = gen._background(variant)
    for i in range(0, int(seconds * gen.FPS), stride):
        t = i / gen.FPS
        f = base.copy()
        gen._traffic(f, t)
        if kind == "smoke":
            gen._smoke(f, t, 1.0, int(gen.W * 0.55), int(gen.H * 0.62), 1.0, variant)
        elif kind == "spark":
            gen._spark(f, t, rng)
        yield f


def _hits(det, frames):
    return sum(1 for f in frames if det.detect(f))


def test_smoke_heuristic_flags_the_plume_and_not_plain_traffic():
    assert _hits(DemoSmokeDetector(), _frames("smoke")) >= 12       # of 50 sampled frames
    assert _hits(DemoSmokeDetector(), _frames("none")) == 0
    first = next(iter(_frames("smoke")))
    assert DemoSmokeDetector().detect(first) == []   # no background model yet: a lone frame is never flagged


def test_spark_heuristic_flags_flicker_and_ignores_steady_light_and_plain_scene():
    assert _hits(DemoSparkDetector(), _frames("spark")) >= 12
    assert _hits(DemoSparkDetector(), _frames("none")) == 0
    steady = np.zeros((360, 640, 3), np.uint8)
    steady[:] = 40
    import cv2
    cv2.circle(steady, (300, 100), 8, (255, 255, 255), -1)
    cv2.circle(steady, (300, 100), 14, (60, 160, 255), 3)
    det = DemoSparkDetector()
    assert sum(1 for _ in range(10) if det.detect(steady)) == 0      # a constant lamp never flickers


def test_detections_are_labelled_demo_with_the_right_hazard():
    for det, kind, hazard in ((DemoSmokeDetector(), "smoke", HazardType.SMOKE), (DemoSparkDetector(), "spark", HazardType.ELECTRICAL_SPARK)):
        found = [d for f in _frames(kind) for d in det.detect(f)]
        assert found and all(d.hazard_type == hazard and d.is_demo and d.raw_label.startswith("demo:") for d in found)
        assert all(0 < d.confidence <= 0.95 for d in found)
