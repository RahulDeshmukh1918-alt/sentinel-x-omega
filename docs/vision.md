# Computer-vision CCTV engine (`DETECTOR_MODE=vision`)

Everything here is an **AI observation that needs human verification**. Nothing is sent to emergency services.

## Install and run
```bash
source .venv/bin/activate
pip install -r requirements.txt -r requirements-ml.txt     # torch (pick your CUDA build first), ultralytics, lap, scipy, psutil
python scripts/setup/fetch_vision_models.py                # yolov8s.pt + fire_smoke_yolov8n.pt -> ml/models/ (hash verified)
python scripts/setup/create_admin.py                       # first user, if the database is new
scripts/run_vision.sh                                      # http://localhost:8010  -> "CCTV vision (AI)"
```
`run_vision.sh` sets `DETECTOR_MODE=vision` for that process only. To make it permanent set it in `.env`. CUDA is used
when available (`VISION_DEVICE=auto|cpu|cuda`); on CPU raise `VISION_FRAME_STRIDE`.

## Video sources
* **Webcam**: *Connect webcam* on the vision page (lists `/dev/video*`), or add a WEBCAM camera. Needs a physical device.
* **Upload**: *Upload video* (analysed through the normal job queue; evidence is saved as for live cameras).
* **RTSP**: *Add RTSP camera*. Credentials in the URL are stored server-side and are never returned by the API,
  written to evidence metadata or logs.
* Video is processed locally. Nothing is uploaded anywhere.

## Pipeline
`frame → YOLOv8s (car/motorcycle/bus/truck/bicycle) → ByteTrack ids → TrackBook (trail, direction, image-space speed, sudden-stop, trajectory change) → AccidentEngine`
and in parallel `frame → fire/smoke YOLO → own ByteTrack + growth trend`. Results feed the existing `HazardPipeline`
(temporal validation, dedup/cooldown, `VisionRiskScorer`, `VisionIncidentSink`), the MJPEG stream (annotated: green
vehicles, red accident, orange fire, yellow smoke) and the `vision.tracks` WebSocket event.

## Accident detection: what it is
A **rule-based candidate generator**, not a trained or validated accident classifier. A candidate needs two tracked
vehicles whose boxes touch while closing on each other, **plus** a sudden stop or a stationary aftermath, scored 0–1 from
those cues (`min_score` 0.55). Duplicate boxes of one vehicle and vehicles moving together are rejected. The score is not a
probability. Speeds are image-space (frame-widths/s); no km/h without camera calibration.

## Risk score and severity
0–100 with listed reasons stored in `incidents.risk_reasons`. LOW 0–34, MEDIUM 35–64, HIGH 65–84, CRITICAL 85–100
(configurable `VISION_BAND_*`). Components: hazard type, detector confidence, persistence, vehicles involved, fire/smoke
region size and growth, aftermath, fire+smoke together. Prototype scale, not a validated measure of danger.

## Evidence and data
`data/incidents/YYYY/MM/DD/INC-XXXXXXXX/{original.jpg, annotated.jpg, clip.webm, metadata.json}`. Files are never
overwritten (suffix `_2`, …); one set per incident (cooldown dedup). Clips are VP8 WebM (this OpenCV build has no H.264
encoder). `EVIDENCE_RETENTION_DAYS>0` removes old evidence folders at startup (database rows are kept).
New tables: `tracked_objects`, `incident_evidence`, `operator_actions`; new columns on `incidents`
(`verification_status`, `risk_reasons`, `involved_object_ids`, `detection_method`) and `detections` (`tracker_id`, `meta`).
Existing databases are migrated additively on start; no data is deleted.

## API (all under `/api/v1`, JWT required)
| | |
|---|---|
| `GET /vision/status`, `/vision/webcams` | engine/model/GPU status + limitations; local webcams (operator+) |
| `POST /cameras/{id}/start`, `/stop` | start/stop monitoring a camera |
| `GET /vision/jobs/{id}/state`, `PATCH …/render` | live tracks/counts; toggle trails/confidence/details |
| `GET /vision/jobs/{id}/stream` | annotated MJPEG (`?access_token=` for `<img>`) |
| `GET /objects/tracked`, `/map/incidents`, `/dashboard/stats` | tracked objects, map data (only stored coordinates), counters |
| `GET /incidents` | + `search` (id/INC-code), `verification_status`, `sort=newest\|oldest`, location/camera/hazard filters |
| `GET /incidents/{id}/evidence/files`, `…/evidence/{original\|annotated\|clip\|metadata}` | evidence |
| `GET/POST /incidents/{id}/operator-actions` | `VERIFY`, `FALSE_POSITIVE`, `RESOLVE`, `REOPEN`, `NOTE` (operator+, audited) |

The spec's `/api/video/*` upload/stream endpoints map onto the existing `/detection/analyze`, `/detection/jobs` and the stream above.

## Models
| file | source | licence | note |
|---|---|---|---|
| `yolov8s.pt` | Ultralytics assets v8.3.0 | AGPL-3.0 | COCO; sha256 `1f47a78b…` |
| `fire_smoke_yolov8n.pt` | HF `rabahdev/fire-smoke-yolov8n` (D-Fire fine-tune) | AGPL-3.0 | self-reported mAP50-95 0.43; sha256 `b9163379…` |

## Tests
`pytest tests` (unit + integration, no weights needed) and `pytest tests/vision` (real weights + clips; skipped when absent).

## Known limitations (measured, not hedged)
* Accident candidates fired on 10 of 14 real crash clips I tried (the engine missed 4) with extra/early pairs in crowded scenes.
  The **false-alarm rate on normal traffic is unmeasured** (no such footage in the repo). Expect high recall, low precision.
* The fire/smoke model produced almost no detections on the demo/synthetic clips and **has not been evaluated on real fire footage**.
  Fire colour alone is never used, but this model's real-world accuracy here is unknown.
* The webcam path is implemented but was not exercised (no device confirmed). RTSP was not tested against a live stream.
* Fixed camera assumed; heavy camera motion (drones/news helicopters) inflates false sudden-stop cues.
* Severity is a prototype scale; do not use it for dispatch decisions.
