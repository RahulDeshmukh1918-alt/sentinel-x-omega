from __future__ import annotations

import numpy as np
import pytest

from backend.app.core.enums import HazardType, Severity
from backend.app.vision.annotator import GREEN, ORANGE, RED, YELLOW, DrawRegion, DrawTrack, FrameState, annotate, class_label
from backend.app.vision.scoring import VisionRiskConfig, VisionRiskScorer


# ---------------------------------------------------------------- scoring
@pytest.mark.parametrize("score,sev", [(0, Severity.LOW), (34, Severity.LOW), (34.1, Severity.MEDIUM), (64, Severity.MEDIUM),
                                       (64.1, Severity.HIGH), (84, Severity.HIGH), (84.1, Severity.CRITICAL), (100, Severity.CRITICAL)])
def test_default_severity_bands(score, sev):
    assert VisionRiskScorer().severity_for_score(score) == sev


def test_bands_are_configurable():
    s = VisionRiskScorer(VisionRiskConfig(band_low_max=10, band_medium_max=20, band_high_max=30))
    assert s.severity_for_score(25) == Severity.HIGH and s.severity_for_score(31) == Severity.CRITICAL


def test_fire_score_has_reasons_and_grows_with_region_size_and_expansion():
    s = VisionRiskScorer()
    small = s.assess(HazardType.FIRE, 0.6, 8, metas=[{"area_ratio": 0.005, "trend": "stable"}])
    big = s.assess(HazardType.FIRE, 0.6, 8, metas=[{"area_ratio": 0.12, "trend": "expanding", "co_hazard": True}])
    assert big.score > small.score
    assert any("expanding" in r for r in big.reasons) and any("fire and smoke" in r for r in big.reasons)
    assert all(r for r in small.reasons) and small.reasons[-1].startswith("=")
    assert 0 <= small.score <= 100 and 0 <= big.score <= 100


def test_confidence_alone_is_not_the_score():
    s = VisionRiskScorer()
    a = s.assess(HazardType.SMOKE, 0.99, 2, metas=[{"area_ratio": 0.001}])
    b = s.assess(HazardType.FIRE, 0.60, 15, metas=[{"area_ratio": 0.10, "trend": "expanding"}])
    assert b.score > a.score and b.severity.rank > a.severity.rank


def test_accident_score_uses_vehicle_count_and_aftermath():
    s = VisionRiskScorer()
    two = s.assess(HazardType.ROAD_ACCIDENT, 0.6, 10, metas=[{"vehicle_ids": [1, 2], "evidence": {}}])
    four = s.assess(HazardType.ROAD_ACCIDENT, 0.6, 10, metas=[{"vehicle_ids": [1, 2, 3, 4], "evidence": {"aftermath": {"stationary_ids": [1]}}}])
    assert four.score > two.score
    assert any("4 vehicle" in r for r in four.reasons) and any("obstruction" in r for r in four.reasons)
    assert any("not a probability" in r for r in two.reasons)


# ---------------------------------------------------------------- annotator
def _px(img, x, y):
    return tuple(int(v) for v in img[y, x])


def test_colours_per_class_and_banners():
    frame = np.zeros((360, 640, 3), np.uint8)
    state = FrameState(
        vehicles=[DrawTrack(1, "car", 0.9, (20, 120, 100, 180)), DrawTrack(2, "truck", 0.8, (200, 120, 300, 200), in_accident=True)],
        regions=[DrawRegion("FIRE", 1, 0.7, (400, 120, 480, 200)), DrawRegion("SMOKE", 2, 0.5, (500, 120, 580, 200), trend="expanding")],
        accidents=[{"ids": [2], "bbox": (200, 120, 300, 200), "score": 0.7}])
    out = annotate(frame, state)
    assert out.shape == frame.shape and not np.array_equal(out, frame) and np.all(frame == 0)   # input untouched
    assert _px(out, 60, 120) == GREEN and _px(out, 250, 120) == RED
    assert _px(out, 440, 120) == ORANGE and _px(out, 540, 120) == YELLOW
    assert _px(out, 320, 8) in (RED,)               # accident banner row
    assert class_label("car", 3) == "CAR #003" and class_label("motorcycle", 4) == "BIKE #004"


def test_trails_and_confidence_can_be_switched_off():
    frame = np.zeros((360, 640, 3), np.uint8)
    state = FrameState(vehicles=[DrawTrack(1, "car", 0.9, (300, 150, 380, 210), trail=[(100, 300), (200, 280), (340, 180)])])
    with_all = annotate(frame, state)
    no_trail = annotate(frame, state, show_trails=False)
    no_conf = annotate(frame, state, show_conf=False)
    assert not np.array_equal(with_all, no_trail) and not np.array_equal(with_all, no_conf)
    assert tuple(with_all[290, 150]) != (0, 0, 0) or tuple(with_all[285, 190]) != (0, 0, 0)   # trail pixels present
    assert np.all(no_trail[250:310, 80:200] == 0)                                           # ... and gone


def test_scaling_a_state_maps_boxes_and_trails():
    st = FrameState(vehicles=[DrawTrack(1, "car", 0.9, (10, 10, 20, 20), trail=[(5, 5)])], accidents=[{"ids": [1], "bbox": (10, 10, 20, 20), "score": 0.6}])
    big = st.scaled(2.0)
    assert big.vehicles[0].bbox == (20, 20, 40, 40) and big.vehicles[0].trail == [(10, 10)] and big.accidents[0]["bbox"] == (20, 20, 40, 40)
