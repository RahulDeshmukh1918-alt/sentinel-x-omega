"""Demo collision heuristic through the real pipeline: the synthetic junction clip's crash becomes exactly one
road-accident incident, the near-miss is rejected, and the two demo heuristics do not trigger each other."""
from pathlib import Path

import numpy as np
import pytest

from backend.app.ai.detector import DemoCollisionHeuristic, DemoHazardDetector
from backend.app.ai.video_source import VideoSource
from backend.app.core.enums import HazardType, SourceType
from backend.app.services.pipeline import HazardPipeline, InMemoryIncidentSink, PipelineConfig, SourceContext
from backend.app.services.response_service import ResponseRecommendationAgent
from backend.app.services.risk_service import RiskAssessmentAgent, RiskConfig
from scripts.setup.generate_accident_video import generate as generate_accident
from tests.conftest import make_settings


@pytest.fixture(scope="module")
def clips(tmp_path_factory):
    d = tmp_path_factory.mktemp("accident_clips")
    return {
        "crash": generate_accident(d / "junction.mp4"),
        "near_miss": generate_accident(d / "near_miss_only.mp4", impact_at=None),
    }


def _run(tmp_path, sample_dir, path: Path, hazards=None) -> list[dict]:
    s = make_settings(tmp_path, sample_dir)
    pipe = HazardPipeline(DemoHazardDetector(), RiskAssessmentAgent(RiskConfig.from_settings(s)),
                          ResponseRecommendationAgent(), PipelineConfig.from_settings(s))
    sink = InMemoryIncidentSink()
    with VideoSource(SourceType.FILE, str(path)) as src:
        pipe.run(src, sink, SourceContext(None, path.name), hazards=hazards)
    return list(sink.incidents.values())


def test_crash_becomes_exactly_one_road_accident_incident(tmp_path, sample_dir, clips):
    incidents = _run(tmp_path, sample_dir, clips["crash"])
    assert [i["hazard_type"] for i in incidents] == ["ROAD_ACCIDENT"]  # no fire, no near-miss incident
    inc = incidents[0]
    assert inc["is_demo"] is True
    assert 3.8 <= inc["first_time_s"] <= 4.6  # the impact at 4 s, not the near miss at ~1.2 s
    assert any(dept == "Ambulance / EMS" for dept, _, _ in inc["recommendations"])


def test_near_miss_alone_creates_no_incident(tmp_path, sample_dir, clips):
    assert _run(tmp_path, sample_dir, clips["near_miss"]) == []


def test_fire_clip_produces_no_road_accident(tmp_path, sample_dir, sample_video):
    incidents = _run(tmp_path, sample_dir, sample_video)
    assert [i["hazard_type"] for i in incidents] == ["FIRE"]


def test_hazard_selection_limits_what_is_reported(tmp_path, sample_dir, clips, sample_video):
    assert _run(tmp_path, sample_dir, clips["crash"], hazards={HazardType.FIRE}) == []
    assert _run(tmp_path, sample_dir, sample_video, hazards={HazardType.ROAD_ACCIDENT}) == []
    only = _run(tmp_path, sample_dir, clips["crash"], hazards={HazardType.ROAD_ACCIDENT})
    assert [i["hazard_type"] for i in only] == ["ROAD_ACCIDENT"]


def test_each_stream_gets_its_own_motion_state():
    shared = DemoHazardDetector()
    a, b = shared.for_stream(), shared.for_stream()
    assert a.collision is not b.collision and a.fire is b.fire  # fire heuristic is stateless, shared


def test_whole_frame_change_resets_instead_of_reporting():
    h = DemoCollisionHeuristic()
    dark = np.full((240, 320, 3), 30, dtype=np.uint8)
    for _ in range(6):
        assert h.detect(dark) == []
    bright = np.full((240, 320, 3), 220, dtype=np.uint8)  # e.g. exposure jump / scene cut
    assert h.detect(bright) == []
    assert h._impacts == [] and h._tracks == []


# ---------------------------------------------------------------- AABB collision-candidate stage
from backend.app.ai.detector import aabb_proximity, collision_pairs  # noqa: E402


def test_aabb_overlapping_boxes_are_candidates():
    assert aabb_proximity((0, 0, 40, 20), (30, 10, 70, 30))
    assert aabb_proximity((0, 0, 40, 20), (10, 5, 20, 15))  # one inside the other


def test_aabb_separated_boxes_are_not_candidates():
    assert not aabb_proximity((0, 0, 40, 20), (60, 0, 100, 20))   # 20 px gap on x
    assert not aabb_proximity((0, 0, 40, 20), (0, 40, 40, 60))    # gap on y only
    assert not aabb_proximity((0, 0, 40, 20), (45, 25, 85, 45))   # diagonal, apart on both axes


def test_aabb_near_collision_within_tolerance():
    # half-width sum 40 -> 5 % = 2 px: a 1 px gap is a candidate, a 3 px gap is not
    assert aabb_proximity((0, 0, 40, 20), (41, 0, 81, 20))
    assert not aabb_proximity((0, 0, 40, 20), (43, 0, 83, 20))
    assert aabb_proximity((0, 0, 40, 20), (43, 0, 83, 20), tolerance=0.1)
    assert aabb_proximity((0, 0, 40, 20), (40, 0, 80, 20))  # touching edges


def test_collision_pairs_checks_every_pair_of_several_vehicles():
    boxes = [(0, 0, 40, 20), (38, 0, 78, 20), (200, 200, 240, 220), (239, 200, 280, 220), (500, 0, 540, 20)]
    assert collision_pairs(boxes) == [(0, 1), (2, 3)]
    assert collision_pairs([]) == [] and collision_pairs([(0, 0, 1, 1)]) == []
