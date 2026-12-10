"""Explainable incident risk score for the vision engine (0-100) with stored reasons.

Prototype operational categories, not a validated measure of real-world danger:

    hazard base        up to 30   what kind of hazard (fire > accident > smoke)
    confidence         up to 20   model confidence (accident: the rule score, which is not a probability)
    persistence        up to 15   how many analysed frames confirmed it
    vehicles           up to 15   accident only: number of vehicles involved
    region             up to 15   fire/smoke only: size of the region and whether it is growing
    aftermath          up to 10   accident only: vehicles stationary after contact (possible obstruction)
    co-occurrence       up to 5   fire and smoke seen together in the scene

Every term that contributes is written to ``reasons``. Severity bands are configurable (defaults LOW 0-34,
MEDIUM 35-64, HIGH 65-84, CRITICAL 85-100). Confidence alone is never the score.
"""
from __future__ import annotations

from dataclasses import dataclass

from backend.app.core.enums import HazardType, Severity
from backend.app.services.risk_service import RiskAssessment

BASE_POINTS = {HazardType.FIRE: 30.0, HazardType.ROAD_ACCIDENT: 24.0, HazardType.SMOKE: 16.0}


@dataclass(frozen=True)
class VisionRiskConfig:
    band_low_max: float = 34
    band_medium_max: float = 64
    band_high_max: float = 84
    persistence_saturation_frames: int = 15

    @classmethod
    def from_settings(cls, s) -> "VisionRiskConfig":
        return cls(s.vision_band_low_max, s.vision_band_medium_max, s.vision_band_high_max,
                   s.persistence_saturation_frames)


class VisionRiskScorer:
    def __init__(self, config: VisionRiskConfig | None = None):
        self.config = config or VisionRiskConfig()

    def severity_for_score(self, score: float) -> Severity:
        c = self.config
        if score <= c.band_low_max:
            return Severity.LOW
        if score <= c.band_medium_max:
            return Severity.MEDIUM
        if score <= c.band_high_max:
            return Severity.HIGH
        return Severity.CRITICAL

    def assess(self, hazard_type: HazardType, confidence: float, persistence_frames: int, *,
               metas: list[dict] | None = None) -> RiskAssessment:
        """``metas``: the ``Detection.meta`` of the event's sampled detections (vehicle ids, evidence, region)."""
        metas = [m for m in (metas or []) if m]
        hazard = HazardType(hazard_type)
        parts: dict[str, float] = {}
        reasons: list[str] = []

        parts["hazard"] = BASE_POINTS.get(hazard, 15.0)
        reasons.append(f"+{parts['hazard']:.0f} hazard type: {hazard.value.replace('_', ' ').lower()}")
        conf = max(0.0, min(1.0, confidence))
        parts["confidence"] = round(20.0 * conf, 1)
        kind = "rule score (not a probability)" if hazard == HazardType.ROAD_ACCIDENT else "model confidence"
        reasons.append(f"+{parts['confidence']:.1f} {kind} {conf:.2f}")
        persist = min(1.0, persistence_frames / self.config.persistence_saturation_frames)
        parts["persistence"] = round(15.0 * persist, 1)
        reasons.append(f"+{parts['persistence']:.1f} seen on {persistence_frames} analysed frames")

        if hazard == HazardType.ROAD_ACCIDENT:
            ids = {i for m in metas for i in m.get("vehicle_ids", [])}
            n = len(ids)
            parts["vehicles"] = {0: 0.0, 1: 4.0, 2: 8.0, 3: 12.0}.get(n, 15.0)
            if parts["vehicles"]:
                reasons.append(f"+{parts['vehicles']:.0f} {n} vehicle(s) involved")
            if any(m.get("evidence", {}).get("aftermath") for m in metas):
                parts["aftermath"] = 10.0
                reasons.append("+10 involved vehicle(s) stationary after contact (possible obstruction)")
        elif hazard in (HazardType.FIRE, HazardType.SMOKE):
            ratio = max((m.get("area_ratio", 0.0) for m in metas), default=0.0)
            size = min(1.0, ratio / 0.10)                        # 10 % of the frame saturates
            parts["region"] = round(9.0 * size, 1)
            reasons.append(f"+{parts['region']:.1f} region covers {ratio * 100:.1f}% of the frame")
            if any(m.get("trend") == "expanding" for m in metas):
                parts["region"] += 6.0
                reasons.append("+6 region is expanding")
            co = any(m.get("co_hazard") for m in metas)
            if co:
                parts["co_occurrence"] = 5.0
                reasons.append("+5 fire and smoke seen together")
        score = round(max(0.0, min(100.0, sum(parts.values()))), 1)
        sev = self.severity_for_score(score)
        reasons.append(f"= {score:.1f} -> {sev.value} (prototype category, needs human verification)")
        return RiskAssessment(score, sev, round(conf, 4), round(persist, 4), round(parts["hazard"] / 30.0, 4),
                              (0.0, 0.0, 0.0), reasons=tuple(reasons), components=parts)
