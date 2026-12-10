# Sentinel-X Omega: Algorithms and Risk Scoring

Summary of the algorithms used in the project, why they were chosen, and where the risk scoring is stored. Prepared from the source code and docs in the repository.

## 1. Vision engine (main pipeline)

| Stage | Algorithm | Why / notes |
|---|---|---|
| Vehicle detection | YOLOv8s (car, motorcycle, bus, truck, bicycle) | Real-time on CCTV frames, pretrained weights, runs locally. |
| Fire / smoke detection | YOLOv8n fire/smoke model | Separate model so fire and smoke have their own tracker and growth trend. |
| Tracking | ByteTrack, one tracker per stream | Stable object IDs, needed for speed, direction and sudden-stop analysis. |
| Motion analysis | TrackBook: trail, direction, image-space speed, sudden stop, trajectory change | Speeds are image-space (frame-widths/s); no km/h without camera calibration. |
| Accident detection | Rule-based candidate generator (`vision/accident.py`) | Two tracked vehicles touch while closing, plus a sudden stop or stationary aftermath. Scored 0-1, minimum 0.55. Not a trained classifier; the score is not a probability. |
| Fire/smoke growth | Region area-ratio trend over time | Marks a region as "expanding". |
| Validation | Temporal validation, dedup and cooldown | Reduces one-frame false positives and duplicate incidents. |

## 2. Risk scoring

**`VisionRiskScorer`** (`backend/app/vision/scoring.py`) is a weighted additive point score from 0 to 100. It was chosen because every point is traceable to a reason, so an operator can understand and verify it. There is no labelled data to train or validate an ML scorer, so it is presented as a prototype scale.

| Term | Points | Applies to |
|---|---|---|
| Hazard base | fire 30, accident 24, smoke 16 | all |
| Detection confidence | up to 20 | all (accident: the rule score) |
| Persistence (frames confirmed, saturates at 15) | up to 15 | all |
| Vehicles involved | up to 15 | accident |
| Stationary aftermath | 10 | accident |
| Region size and growth | up to 15 | fire, smoke |
| Fire and smoke together | 5 | fire, smoke |

The total is capped at 100. Bands: LOW 0-34, MEDIUM 35-64, HIGH 65-84, CRITICAL 85-100 (configurable via `VISION_BAND_*`).

**`RiskAssessmentAgent`** (`backend/app/services/risk_service.py`) is the earlier formula:

```
Risk = 100 x (0.4 x confidence + 0.3 x persistence + 0.3 x hazard severity x context)
```

Bands 30/55/75. Used by the demo and legacy pipeline.

## 3. Legacy and demo detectors (`backend/app/ai/`)

| Component | Algorithm | Status |
|---|---|---|
| `YoloHazardDetector` | Custom-trained YOLO (`hazard_yolo.pt`) with a class map | Used only if the weights exist. |
| `DemoFireColorDetector` | HSV colour threshold, morphology, contour area | Demo only; heuristic score, not a probability. |
| `DemoSmokeDetector` | MOG2 background subtraction, grey mask, Canny edge density | Demo only; fog, steam or a grey vehicle can trigger it. |
| `DemoSparkDetector` | White-hot core plus frame-to-frame flicker | Demo only; welding and headlights look the same. |
| `DemoCollisionHeuristic` | MOG2 blobs, speed matching, AABB proximity, merged blob stays put | Demo only; not a crash classifier. |
| `AccidentCropClassifier` | Grayscale 224x224 crop, DenseNet-201 features (1920), dense ANN, threshold 0.84 | Third-party model ([iamreubengm/CCTVAccidentDetection](https://github.com/iamreubengm/CCTVAccidentDetection), commit 87991eb). Optional; confirms demo collision candidates only. Accuracy figures are from that project's own data. |
| `TemporalValidator` | Sliding window of 8 frames, 5 hits needed, ends after 10 misses | Used by the pipeline. |

## 4. Where the score is stored

| What | Where |
|---|---|
| Scoring code | `backend/app/vision/scoring.py` and `backend/app/services/risk_service.py` |
| Tunable parameters | `backend/app/core/config.py`, overridable by environment variables (`risk_weight_*`, `hazard_severity_factors`, `persistence_saturation_frames`, `severity_band_*`, `vision_band_*`) |
| Results | `incidents` table: `risk_score`, `severity`; `incidents.risk_reasons` (JSON) holds the itemised reasons, e.g. "+10 vehicles stationary after contact" |
| Detections | `detections` table: `tracker_id`, `meta` |
| Documentation | `docs/vision.md`, section "Risk score and severity" |

## 5. Limitations

The weights and bands are prototype design choices and have not been experimentally validated. The accident score is a rule score, not a probability. Incidents are flagged for human verification (VERIFY / FALSE_POSITIVE); the system is not an autonomous predictor of danger.
