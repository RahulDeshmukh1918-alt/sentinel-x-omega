"""Real YOLO + ByteTrack on real footage. Assertions are limited to what has been measured and is stable:
vehicles are found and tracked with consistent ids, nothing is fabricated on an empty scene, and the accident engine
produces a candidate on clips that contain a real crash. They are NOT accuracy claims: there is no normal-traffic
ground truth in the repo, so the false-alarm rate is unmeasured (see docs/vision.md)."""
from __future__ import annotations

import numpy as np

from .conftest import need_clip, run_clip


def test_vehicles_are_detected_and_ids_are_stable(engine_factory):
    res = run_clip(engine_factory, need_clip("team_V10.mp4"))
    assert res, "no frames analysed"
    ids = {t["track_id"] for a in res for t in a.vehicle_tracks}
    assert len(ids) >= 2
    # ids come from the tracker: positive ints, per-stream, never reused for a different class within a short life
    assert all(isinstance(i, int) and i > 0 for i in ids)
    by_id: dict[int, set] = {}
    for a in res:
        for t in a.vehicle_tracks:
            by_id.setdefault(t["track_id"], set()).add(t["class"])
    flips = [i for i, c in by_id.items() if len(c) > 2]
    assert not flips, f"class flickers across {len(flips)} ids"
    longest = max(len([1 for a in res for t in a.vehicle_tracks if t["track_id"] == i]) for i in ids)
    assert longest >= 10          # at least one vehicle is followed for 10+ analysed frames


def test_real_crash_clip_yields_a_candidate_with_evidence(engine_factory):
    res = run_clip(engine_factory, need_clip("team_V10.mp4"))
    dets = [d for a in res for d in a.detections if d.hazard_type.value == "ROAD_ACCIDENT"]
    assert dets, "rule-based engine found no collision candidate in a clip that contains a real crash"
    d = dets[0]
    assert d.meta["vehicle_ids"] and d.meta["reasons"] and d.confidence <= 1.0
    assert 0.0 < d.confidence and d.meta["evidence"], "a candidate must carry the cues that triggered it"


def test_annotated_frame_state_matches_tracks(engine_factory):
    res = run_clip(engine_factory, need_clip("team_V4.mp4"), max_frames=120)
    for a in res:
        assert len(a.state.vehicles) <= len(a.vehicle_tracks)      # only currently visible tracks are drawn
        for v in a.state.vehicles:
            x1, y1, x2, y2 = v.bbox
            assert x2 > x1 and y2 > y1 and 0 <= v.conf <= 1


def test_blank_scene_produces_no_detections_at_all(engine_factory):
    eng = engine_factory()
    frame = np.full((480, 640, 3), 127, np.uint8)
    for i in range(30):
        a = eng.process(frame, i / 15, i)
        assert a.detections == [] and a.vehicle_tracks == []


def test_fire_smoke_model_runs_and_never_reports_on_an_empty_scene(engine_factory):
    eng = engine_factory()
    if not eng.region_trackers:
        import pytest
        pytest.skip("fire/smoke weights not installed")
    rng = np.random.default_rng(1)
    noise = rng.integers(0, 255, (480, 640, 3), dtype=np.uint8)
    hits = [d for i in range(15) for d in eng.process(noise, i / 15, i).detections if d.hazard_type.value in ("FIRE", "SMOKE")]
    assert hits == []
