"""Rule-based road-accident *candidate* engine over tracked vehicles.

This is NOT a validated accident classifier. It looks for the temporal signature of a collision between two
tracked vehicles and reports a candidate only when several kinds of evidence agree:

1. contact       the two boxes overlap (or touch) and at least one vehicle was genuinely moving beforehand,
2. approach      a moving vehicle was heading toward the other one (a vehicle sliding past is ignored),
3. sudden stop   after contact a vehicle's speed falls to a small fraction of its pre-contact speed, and/or
4. aftermath     an involved vehicle stays stationary next to the other one (obstruction),
5. turn          its heading changes sharply (supporting evidence only).

Contact + (sudden stop or aftermath) is required; contact alone never reports. The score is a weighted sum of the
evidence present (0..1), a rule score, not a probability. Known limits: perspective can make boxes overlap
(occlusion), stop-and-go queues can resemble a sudden stop, single-vehicle crashes are invisible to it, and a
rotating/shaking camera breaks the motion cues. A human must verify every candidate.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field

from backend.app.vision.tracks import BBox, Track, TrackBook, angle_between, area, centre, heading_degrees, intersection, iou

# weights of each kind of evidence in the rule score
W_CONTACT, W_STOP, W_BOTH_STOP, W_AFTERMATH, W_TURN, W_OVERLAP = 0.15, 0.30, 0.10, 0.30, 0.15, 0.10


@dataclass(frozen=True)
class AccidentParams:
    min_contact_iou: float = 0.04
    min_pre_speed: float = 0.04        # frame widths / s
    min_closing: float = 0.03          # frame widths of centre-distance closed in the second before contact
    decel_ratio: float = 0.40
    turn_degrees: float = 40.0
    window_s: float = 2.5
    stationary_s: float = 1.0
    min_score: float = 0.55
    max_duration_s: float = 120.0
    separation_grace_s: float = 1.0

    @classmethod
    def from_settings(cls, s) -> "AccidentParams":
        return cls(min_contact_iou=s.accident_min_contact_iou, min_pre_speed=s.accident_min_pre_speed,
                   min_closing=s.accident_min_closing, decel_ratio=s.accident_decel_ratio,
                   turn_degrees=s.accident_turn_degrees, window_s=s.accident_window_seconds,
                   stationary_s=s.accident_stationary_seconds, min_score=s.accident_min_score)


@dataclass
class _Contact:
    ids: tuple[int, int]
    t0: float
    pre_speed: dict[int, float]
    pre_heading: dict[int, float | None]
    peak_iou: float = 0.0
    last_touch_t: float = 0.0
    reported_t: float | None = None
    evidence: dict = field(default_factory=dict)
    # cues are sticky: once observed they stay on the contact even if a track is later lost to occlusion
    stops: dict = field(default_factory=dict)       # track_id -> (pre, post)
    still: set = field(default_factory=set)
    turns: dict = field(default_factory=dict)       # track_id -> degrees
    classes: dict = field(default_factory=dict)
    last_box: dict = field(default_factory=dict)


@dataclass(frozen=True)
class AccidentCandidate:
    vehicle_ids: tuple[int, ...]
    vehicle_classes: tuple[str, ...]
    bbox: BBox
    score: float                 # rule score 0..1 (not a probability)
    evidence: dict               # which cues fired, with the measured values
    reasons: tuple[str, ...]
    contact_time_s: float
    time_s: float
    method: str = "rule-based collision candidate (tracked-vehicle contact + sudden stop / aftermath)"


def _union(a: BBox, b: BBox) -> BBox:
    return (min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3]))


MAX_PAIR_IOU = 0.75      # beyond this two "vehicles" are one vehicle detected twice (or an id switch), not a crash
MAX_CONTAINMENT = 0.85   # one box almost entirely inside the other = occlusion by a nearer vehicle, not contact


def _touching(a: BBox, b: BBox, min_iou: float) -> float:
    """IoU if the boxes overlap enough to be a contact candidate; 0 otherwise (also 0 for duplicates/occlusion)."""
    v = iou(a, b)
    if v < min_iou or v > MAX_PAIR_IOU:
        return 0.0
    if intersection(a, b) / max(min(area(a), area(b)), 1e-6) > MAX_CONTAINMENT:
        return 0.0
    return v


class AccidentEngine:
    def __init__(self, params: AccidentParams | None = None):
        self.p = params or AccidentParams()
        self._contacts: dict[tuple[int, int], _Contact] = {}

    def reset(self) -> None:
        self._contacts.clear()

    # ------------------------------------------------------------------
    def update(self, t: float, book: TrackBook) -> list[AccidentCandidate]:
        tracks = [tr for tr in book.active_tracks() if tr.hits >= 3]   # ignore flickering one-frame tracks
        by_id = {tr.track_id: tr for tr in tracks}
        touching: set[tuple[int, int]] = set()
        for i, a in enumerate(tracks):
            for b in tracks[i + 1:]:
                v = _touching(a.bbox, b.bbox, self.p.min_contact_iou)
                if v <= 0:
                    continue
                key = (min(a.track_id, b.track_id), max(a.track_id, b.track_id))
                touching.add(key)
                c = self._contacts.get(key)
                if c is None:
                    c = self._open_contact(key, a, b, t, book)
                    if c is None:
                        continue
                    self._contacts[key] = c
                c.peak_iou = max(c.peak_iou, v)
                c.last_touch_t = t

        out: list[AccidentCandidate] = []
        p = self.p
        for key in list(self._contacts):
            c = self._contacts[key]
            a, b = by_id.get(key[0]), by_id.get(key[1])
            if c.reported_t is None:
                expired = t - c.t0 > p.window_s + p.separation_grace_s      # evidence window closed without a report
            else:                                                         # reported: follow while they stay together
                expired = (key not in touching and t - c.last_touch_t > 5.0) or t - c.t0 > p.max_duration_s
            if expired:
                del self._contacts[key]
                continue
            cand = self._evaluate(c, [x for x in (a, b) if x is not None], t, book)
            if cand is not None:
                out.append(cand)
        return out

    # ------------------------------------------------------------------
    def _open_contact(self, key, a: Track, b: Track, t: float, book: TrackBook) -> _Contact | None:
        """Start tracking a contact if a moving vehicle approached the other one; None for parked/passing pairs."""
        pre_speed: dict[int, float] = {}
        pre_head: dict[int, float | None] = {}
        for tr in (a, b):
            # speed just BEFORE contact (not the slow creep of a queue): a crash happens at speed
            v = tr.velocity(t - 1.2, t - 0.2) or tr.velocity(t - 1.2, t)
            sp = 0.0 if v is None else math.hypot(*v) / max(book.frame_w, 1.0)
            pre_speed[tr.track_id] = sp
            pre_head[tr.track_id] = heading_degrees(*v) if v is not None and sp > 1e-6 else None
        if max(pre_speed.values()) < self.p.min_pre_speed:
            return None      # both (nearly) stationary: parked cars, a queue, or a standing crash we missed the start of
        if not self._closing(a, b, t, book.frame_w):
            return None      # co-moving traffic, or passing / diverging: they were not closing on each other
        return _Contact(key, t, pre_speed, pre_head, last_touch_t=t)

    def _closing(self, a: Track, b: Track, t: float, frame_w: float) -> bool:
        """Did the distance between the two centres shrink noticeably over the second before contact?"""
        def earliest(tr: Track):
            pts = [h for h in tr.history if t - 1.0 <= h[0] <= t - 0.3]
            return (pts[0][0], pts[0][1], pts[0][2]) if pts else None
        a0, b0 = earliest(a), earliest(b)
        if a0 is None or b0 is None:
            return True     # a track too new to judge (identity switch at impact): do not reject on missing history
        d0 = math.hypot(a0[1] - b0[1], a0[2] - b0[2])
        d1 = math.hypot(a.centre[0] - b.centre[0], a.centre[1] - b.centre[1])
        return (d0 - d1) / max(frame_w, 1.0) >= self.p.min_closing

    def _evaluate(self, c: _Contact, present: list[Track], t: float, book: TrackBook) -> AccidentCandidate | None:
        p = self.p
        if not present:
            return None
        for tr in present:
            c.classes[tr.track_id] = tr.cls
            c.last_box[tr.track_id] = tr.bbox
            pre = c.pre_speed[tr.track_id]
            if pre >= p.min_pre_speed:
                post = tr.speed(max(t - 0.8, c.t0), t, book.frame_w)
                if post is not None and t - c.t0 >= 0.3 and post <= p.decel_ratio * pre:
                    c.stops.setdefault(tr.track_id, (round(pre, 3), round(post, 3)))
                # aftermath: a vehicle that WAS moving at contact has since stayed stopped (parked vehicles that
                # were struck do not count; the sudden-stop cue is separate from this one)
                if (tr.stationary_since is not None and tr.stationary_since >= c.t0 - 0.2
                        and t - tr.stationary_since >= p.stationary_s):
                    c.still.add(tr.track_id)
            h0, h1 = c.pre_heading.get(tr.track_id), tr.heading(0.8)
            if h0 is not None and h1 is not None and t > c.t0 and angle_between(h0, h1) >= p.turn_degrees:
                c.turns.setdefault(tr.track_id, round(angle_between(h0, h1), 1))
        score, ev, reasons = self._compose(c)
        decisive = bool(c.stops or c.still)
        if c.reported_t is None:
            if not (decisive and score >= p.min_score):
                return None
            c.reported_t = t
        c.evidence = ev
        ids = tuple(c.ids)
        # draw around the vehicles that are in view now; a lost vehicle's stale box would stretch the highlight
        boxes = [tr.bbox for tr in present] or [c.last_box[i] for i in ids if i in c.last_box]
        bbox = boxes[0] if len(boxes) == 1 else _union(boxes[0], boxes[1])
        return AccidentCandidate(
            vehicle_ids=ids, vehicle_classes=tuple(c.classes.get(i, "vehicle") for i in ids),
            bbox=bbox, score=round(min(score, 0.99), 3), evidence=ev, reasons=tuple(reasons),
            contact_time_s=round(c.t0, 3), time_s=round(t, 3))

    def _compose(self, c: _Contact):
        p = self.p
        a, b = c.ids
        name = lambda i: f"#{i} ({c.classes.get(i, 'vehicle')})"       # noqa: E731
        score = W_CONTACT
        reasons = [f"vehicles {name(a)} and {name(b)} made contact (boxes overlap)"]
        ev: dict = {"contact": True, "peak_iou": round(c.peak_iou, 3),
                    "pre_speed": {str(k): round(v, 3) for k, v in c.pre_speed.items()}}
        if c.peak_iou >= 0.15:
            score += W_OVERLAP
            reasons.append(f"substantial overlap (peak IoU {c.peak_iou:.2f})")
        if c.stops:
            ev["sudden_stop"] = [{"track_id": i, "pre_speed": pre, "post_speed": post}
                                 for i, (pre, post) in c.stops.items()]
            score += W_STOP + (W_BOTH_STOP if len(c.stops) == 2 else 0.0)
            reasons.append("sudden stop after contact: " + ", ".join(
                f"#{i} {pre:.2f}->{post:.2f} frame-widths/s" for i, (pre, post) in c.stops.items()))
        if c.still:
            ev["aftermath"] = {"stationary_ids": sorted(c.still), "seconds": p.stationary_s}
            score += W_AFTERMATH
            reasons.append(f"vehicle(s) {', '.join('#' + str(i) for i in sorted(c.still))} stayed stationary for "
                           f">= {p.stationary_s:g}s after contact (possible obstruction)")
        if c.turns:
            ev["trajectory_change"] = [{"track_id": i, "degrees": d} for i, d in c.turns.items()]
            score += W_TURN
            reasons.append("heading change after contact: " + ", ".join(f"#{i} {d:.0f} deg" for i, d in c.turns.items()))
        return min(score, 1.0), ev, reasons
