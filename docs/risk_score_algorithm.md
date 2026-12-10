# Risk Score Algorithm

The risk score is a number from 0 to 100 attached to every automatically detected incident. It is a **transparent, rule-based point score**, not a trained model. Every point can be traced to a reason, which is why it was chosen: an operator can see why an incident is HIGH and decide whether to trust it. There is no labelled data to train or validate a learned scorer, so the weights and bands are **prototype design choices, not an experimentally validated measure of danger**. Incidents are flagged for human verification.

## Which scorer runs

`HazardPipeline._handle` (`backend/app/services/pipeline.py`) picks the scorer per event:

| Condition | Scorer | File |
|---|---|---|
| Vision engine is active and the event carries detection metadata | `VisionRiskScorer` | `backend/app/vision/scoring.py` |
| Otherwise (demo mode, legacy detectors) | `RiskAssessmentAgent` | `backend/app/services/risk_service.py` |

Both return the same `RiskAssessment` type (score, severity, components, reasons).

## 1. Vision scorer (`VisionRiskScorer`)

The score is the **sum of the terms below, clamped to 0-100**.

| Term | Points | Applies to | Rule |
|---|---|---|---|
| Hazard base | fire 30, road accident 24, smoke 16 (other: 15) | all | Fixed by hazard type |
| Confidence | up to 20 | all | `20 x confidence` (accident: the rule score, which is not a probability) |
| Persistence | up to 15 | all | `15 x min(1, frames / 15)`, so 15 analysed frames saturates it |
| Vehicles involved | 0 / 4 / 8 / 12 / 15 | accident | 0, 1, 2, 3, 4 or more distinct vehicle IDs |
| Aftermath | 10 | accident | Involved vehicles stationary after contact (possible obstruction) |
| Region size | up to 9 | fire, smoke | `9 x min(1, area_ratio / 0.10)`, so 10 % of the frame saturates it |
| Region growth | 6 | fire, smoke | Region trend is "expanding" |
| Co-occurrence | 5 | fire, smoke | Fire and smoke seen together |

Confidence alone is never the score. Every contributing term is written to a reason string.

### Severity bands

| Score | Severity |
|---|---|
| 0-34 | LOW |
| 35-64 | MEDIUM |
| 65-84 | HIGH |
| 85-100 | CRITICAL |

Configurable with `VISION_BAND_LOW_MAX`, `VISION_BAND_MEDIUM_MAX` and `VISION_BAND_HIGH_MAX`. The persistence saturation point is `PERSISTENCE_SATURATION_FRAMES` (default 15).

### Worked examples

**Road accident**: rule score 0.80, seen on 12 frames, 2 vehicles, aftermath detected.

```
+24.0  hazard type: road accident
+16.0  rule score 0.80 (20 x 0.80)
+12.0  seen on 12 frames (15 x 12/15)
 +8.0  2 vehicles involved
+10.0  vehicles stationary after contact
= 70.0 -> HIGH
```

**Fire**: confidence 0.90, 15 frames, region covers 5 % of the frame, expanding, smoke also present.

```
+30.0  hazard type: fire
+18.0  model confidence 0.90 (20 x 0.90)
+15.0  seen on 15 frames
 +4.5  region covers 5.0 % of the frame (9 x 0.05/0.10)
 +6.0  region is expanding
 +5.0  fire and smoke seen together
= 78.5 -> HIGH
```

## 2. Legacy formula (`RiskAssessmentAgent`)

```
Risk = 100 x (w_c x C + w_p x P + w_s x S)

C = detection confidence                          (0..1)
P = min(1, persistence_frames / saturation_frames)  (0..1)
S = hazard severity factor x context multiplier   (0..1, clamped)
w = weights, normalised to sum to 1
```

Defaults: `w_c = 0.40`, `w_p = 0.30`, `w_s = 0.30`, saturation 15 frames, context multiplier 1.0.

Hazard severity factors: FIRE 0.90, ROAD_ACCIDENT 0.85, PERSON_FALL 0.75, ELECTRICAL_SPARK 0.70, SMOKE 0.60 (unknown hazards use 0.5).

Bands (upper limits, inclusive): LOW up to 30, MEDIUM up to 55, HIGH up to 75, CRITICAL above 75.

Example: fire, confidence 0.90, 15 frames: `100 x (0.4 x 0.90 + 0.3 x 1.0 + 0.3 x 0.90) = 93.0` -> CRITICAL.

Validation at startup: weights must be non-negative and not all zero, saturation at least 1, bands strictly increasing within 0-100, severity factors within 0-1.

## 3. How the score is stored and updated

| What | Where |
|---|---|
| Score and severity | `incidents.risk_score`, `incidents.severity` |
| Itemised reasons (vision scorer) | `incidents.risk_reasons` (JSON list, e.g. `"+10 involved vehicle(s) stationary after contact"`) |
| Parameters | `backend/app/core/config.py`, overridable by environment variables (`risk_weight_*`, `hazard_severity_factors`, `persistence_saturation_frames`, `severity_band_*`, `vision_band_*`) |

Update rules for a continuing incident (`incident_service._apply_event`, `vision_persistence`):

- `risk_score` only ever **increases** to the peak seen; a weaker later event does not lower it.
- `severity` only ever **escalates** automatically; it is never lowered automatically.
- `risk_reasons` are replaced only when the new score is at least the stored one, so the stored explanation always belongs to the stored (peak) score.

## 4. Limitations

- Weights, base points and bands are design parameters, not fitted to data.
- The accident confidence term is a rule score, not a calibrated probability.
- The score ranks incidents for operator attention. It is not an autonomous prediction of real-world danger, and every incident needs human verification.
