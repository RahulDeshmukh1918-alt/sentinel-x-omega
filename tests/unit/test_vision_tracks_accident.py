"""Track bookkeeping and the rule-based accident candidate engine, on synthetic trajectories.

The synthetic scenes only exercise the *logic* (what evidence is required, what is rejected). They say nothing about
real-world accuracy; that is measured on real footage in tests/vision."""
from __future__ import annotations

import pytest

from backend.app.vision.accident import AccidentEngine, AccidentParams
from backend.app.vision.tracks import STATIONARY_SPEED, TrackBook, compass, iou

W, DT = 960.0, 1 / 15
BW, BH = 90.0, 50.0


def box(cx, cy, w=BW, h=BH):
    return (cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2)


def play(scene, seconds, params=None):
    """scene(t) -> {track_id: (cls, cx, cy)}. Returns (book, candidates seen per frame)."""
    book, eng, seen = TrackBook(frame_w=W), AccidentEngine(params or AccidentParams()), []
    for k in range(int(seconds / DT)):
        t = k * DT
        book.update(t, [(i, c, 0.9, box(x, y)) for i, (c, x, y) in scene(t).items()])
        seen.append(eng.update(t, book))
    return book, seen


def head_on(t):
    """Two cars approach each other at 300 px/s and stop dead on contact (t = 1.0 s)."""
    a = min(100 + 300 * t, 440.0)
    b = max(860 - 300 * t, 500.0)
    return {1: ("car", a, 300), 2: ("car", b, 300)}


# ---------------------------------------------------------------- tracks
def test_trail_direction_and_duration():
    book, _ = play(lambda t: {7: ("car", 100 + 200 * t, 300)}, 2.0)
    tr = book.tracks[7]
    d = tr.as_dict(W)
    assert d["direction"] == "right" and d["status"] == "active" and 1.9 <= d["duration_s"] <= 2.0
    assert d["speed_frame_widths_per_s"] == pytest.approx(200 / W, rel=0.1)
    trail = tr.trail(1.0)
    assert 14 <= len(trail) <= 17 and trail[0][0] < trail[-1][0]
    assert tr.trail(0) == []


def test_ids_come_from_the_tracker_and_lost_tracks_expire():
    book = TrackBook(frame_w=W, max_lost_s=1.0)
    book.update(0.0, [(11, "car", 0.9, box(100, 100)), (42, "bus", 0.8, box(300, 100))])
    assert set(book.tracks) == {11, 42}
    for k in range(1, 6):
        book.update(k * DT, [(11, "car", 0.9, box(100, 100))])
    assert book.tracks[42].missed == 5 and not book.tracks[42].active
    book.update(3.0, [(11, "car", 0.9, box(100, 100))])
    assert 42 not in book.tracks          # gone for longer than max_lost_s
    assert book.ever_seen == {11, 42}


def test_stationary_and_sudden_stop_flag_is_not_an_accident():
    def scene(t):
        return {1: ("car", min(100 + 300 * t, 400.0), 300)}   # drives, then stops at t=1
    book, seen = play(scene, 3.0)
    tr = book.tracks[1]
    assert "sudden_stop" in tr.flags                   # a motion anomaly ...
    assert not any(seen)                               # ... never an accident on its own
    assert book.stationary_for(tr, 2.9) > 1.0 and tr.as_dict(W)["direction"] == "stationary"


def test_compass_labels():
    assert compass(5, 0) == "right" and compass(-5, 0) == "left"
    assert compass(0, 5) == "toward camera" and compass(0, -5) == "away from camera"
    assert compass(0, 0) == "stationary"


# ---------------------------------------------------------------- accident engine
def test_head_on_collision_is_reported_with_evidence_and_involved_ids():
    _, seen = play(head_on, 5.0)
    hits = [c for frame in seen for c in frame]
    assert hits, "a collision at speed followed by a dead stop must produce a candidate"
    first = hits[0]
    assert set(first.vehicle_ids) == {1, 2} and first.score >= 0.55
    assert first.evidence["sudden_stop"] and "rule-based" in first.method
    assert any("sudden stop" in r for r in first.reasons)
    assert 0 < first.contact_time_s < 1.5


def test_contact_alone_never_reports():
    # the same approach, but both cars carry on moving through each other's lane (no stop, no aftermath)
    def scene(t):
        return {1: ("car", 100 + 300 * t, 300), 2: ("car", 860 - 300 * t, 330)}
    _, seen = play(scene, 3.0)
    assert not any(seen)


def test_parked_cars_side_by_side_do_not_report():
    _, seen = play(lambda t: {1: ("car", 300, 300), 2: ("car", 350, 310)}, 4.0)
    assert not any(seen)


def test_vehicles_moving_together_do_not_report():
    # overlapping boxes (perspective) but travelling in the same direction at the same speed: not closing
    def scene(t):
        x = 100 + 250 * t
        return {1: ("car", x, 300), 2: ("truck", x - 40, 320)}
    _, seen = play(scene, 3.0)
    assert not any(seen)


def test_duplicate_detection_of_one_vehicle_is_not_a_collision():
    def scene(t):
        x = min(100 + 300 * t, 400.0)
        return {1: ("car", x, 300), 2: ("car", x + 2, 301)}   # IoU ~ 0.95: the same car twice (or an id switch)
    assert iou(box(100, 300), box(102, 301)) > 0.75
    _, seen = play(scene, 3.0)
    assert not any(seen)


def test_stricter_params_reject_what_defaults_accept():
    strict = AccidentParams(min_score=0.99)
    _, seen = play(head_on, 5.0, strict)
    assert not any(seen)


def test_evidence_survives_a_track_being_lost_after_impact():
    def scene(t):
        s = head_on(t)
        if t > 1.2:
            s.pop(2)          # one vehicle's track is lost to occlusion after the impact
        return s
    _, seen = play(scene, 4.0)
    assert any(seen)
