# Testing

## How to run

```bash
pip install -r requirements.txt
pytest                         # everything
pytest tests/unit              # pure logic: no database or web server needed
pytest tests/integration       # SQLAlchemy models, services and the REST API (TestClient)
pytest tests/system            # end-to-end pipeline + CLI demo
pytest -m "not slow"           # skip the longer end-to-end test
```

Tests generate their own **synthetic** video (`scripts/setup/generate_sample_video.py`):
a dark scene with moving grey blocks, a one-frame orange flash at 1 s (must be
rejected) and a flickering orange blob from 3 s to 8 s (must become exactly one
incident). Each test uses a temporary SQLite file and temporary upload folder;
no real footage is needed. `BCRYPT_ROUNDS=4` is set for speed in tests only.

## Coverage of the required scenarios

| Requirement | Test file(s) |
|---|---|
| Risk-score calculation | `unit/test_risk_service.py` |
| Severity assignment / band boundaries | `unit/test_risk_service.py` |
| Detection (confidence) filtering | `unit/test_postprocessor.py` |
| Temporal validation | `unit/test_postprocessor.py`, `unit/test_pipeline.py` |
| Incident creation | `integration/test_incident_alert_services.py`, `integration/test_api_detection.py`, `system/test_end_to_end.py` |
| Duplicate incident prevention | `unit/test_postprocessor.py` (track level), `integration/test_incident_alert_services.py`, `system/test_end_to_end.py` |
| Alert acknowledgement | `integration/test_incident_alert_services.py`, `integration/test_api.py`, `integration/test_operator_workflow.py` |
| Dismiss with reason, response decisions, alert states, evidence frame, real-time file playback | `integration/test_operator_workflow.py` |
| Collision heuristic: crash → one road-accident incident, near miss rejected, no cross-triggering with fire, hazard selection, per-stream state | `unit/test_collision_heuristic.py` |
| Upload with hazard choice and location, unsupported hazard, alert hazard filter, suggested department | `integration/test_operator_workflow.py` |
| Database operations | `integration/test_database.py` |
| API validation | `integration/test_api.py`, `integration/test_api_detection.py` |
| Error handling / error envelope | `integration/test_api.py`, `unit/test_video_source.py` |
| Missing model weights | `unit/test_detector.py`, `integration/test_api_detection.py` |
| Camera unavailable | `unit/test_video_source.py`, `integration/test_api_detection.py` |
| Response recommendations | `unit/test_response_service.py` |
| Auth / roles / passwords / JWT | `unit/test_security.py`, `integration/test_api.py` |
| Upload type/size limits, path traversal | `integration/test_api_detection.py`, `unit/test_preprocessor_and_validators.py` |

## Execution record

Recorded honestly; update this table whenever you run the suite.

| Date | Environment | Command | Result |
|---|---|---|---|
| 2026-10-14 | Python 3.13, OpenCV 5.0, NumPy 2.5, Pydantic 2.13, pytest 9.1 — *FastAPI, SQLAlchemy and bcrypt could not be installed in that environment (no package-index access)* | `pytest` | **126 passed, 8 skipped.** Passed: all of `tests/unit` except the bcrypt tests, plus `tests/system/test_cli_demo.py`. Skipped (not run): `tests/integration/*`, `tests/system/test_end_to_end.py`, 3 bcrypt tests in `tests/unit/test_security.py`. |
| 2026-12-06 | Linux, Python 3.14.4, FastAPI 0.165, SQLAlchemy 2.0.59, OpenCV 5.1, NumPy 2.5, bcrypt 5.1, pytest 9.2 | `pytest` | Baseline before dashboard work: **175 passed**. After: **182 passed, 0 skipped** (7 new tests in `integration/test_operator_workflow.py`). |
| 2026-12-06 | same, headless Google Chrome via Playwright | browser end-to-end run (clean database, documented setup commands) | **28/28 checks passed**: login (wrong password rejected), Live Monitoring start → one FIRE incident (flash at 1 s suppressed, first evidence frame 75), evidence frame shown, Acknowledge / Response accept + escalate / Resolve with note / second run → new incident / Dismiss with reason — each verified in the SQLite file; Overview, Analytics, Cameras, System Logs; viewer has no controls and gets 403. Only browser console messages: the intentional wrong-password 401. |
| 2026-12-06 | same | `pytest` after the road-accident demo, incident map and hazard filters | **191 passed, 0 skipped** (9 new tests; one existing detector test updated because demo mode now supports FIRE and ROAD_ACCIDENT) |
| 2026-12-06 | same, headless Chrome | browser run of the new features (fresh database, documented setup) | **31/31 checks passed**: Highway Junction camera at its own location; its clip → exactly one ROAD_ACCIDENT incident (evidence starts at the 4.0 s crash, near miss ignored, no fire); fire camera → one FIRE incident; hazard filter on queue, alerts and map, shared between pages, records unchanged; street map with 3 locations and both incidents, filter per hazard, clicking a marker opens the incident; upload of the accident clip for *Road accident* at a chosen location → incident with no camera at that location, shown as approximate and focused on the map; same clip for *Fire* → "No incident confirmed"; viewer has no upload/start controls. No console or server errors. |
| 2026-12-06 | same | original 28-check workflow run on the same build | **28/28 passed** (no regressions with the third camera) |
| 2026-12-06 | same | demo collision heuristic on 14 real CCTV clips (user-supplied, not in the repo) | Flagged 9 of 12 accident clips (moment of the crash not verified) and **2 of 2 no-accident clips** (false alarms); one accident clip also raised a FIRE incident (orange in the scene). Conclusion: demonstration only — not usable as a real accident detector. |
| | your machine | `pytest` | *run and record here* |

The integration and end-to-end tests skipped on 2026-10-14 were executed on 2026-12-06 (see above).

### Team accident classifier (2026-12-06)

* `tests/unit/test_accident_classifier.py` (11 tests): confirm/reject logic, per-frame cap and score
  reuse, crop margin and model input format (stand-in scorer); the real model loads, scores
  deterministically and rejects the synthetic crash (skipped when TensorFlow or the model files are
  missing). Other tests set `ACCIDENT_CLASSIFIER=off` so results do not depend on local model files.
* Per-camera opt-out: `test_demo_camera_skips_accident_classifier_but_uploads_use_it` (a classifier that
  rejects everything: upload and another camera give no incident, `Highway Junction` gives one) and
  two unit tests for the stream switch and the setting.
* Full suite: **203 passed** with the classifier installed.
* Incidents per clip through the real pipeline (road accident only), heuristic alone → with classifier:
  synthetic crash 4.0 s → none; V4 1.0 s → 1.8 s; V7 5.5 s → 6.5 s; V10 1.3 s → 8.7 s; V1, V5, V6, V11,
  V12, P3 → none; V2, V3, V9 none → none; no-accident FP1 (2 incidents) and FP2 (2) → none.
* Live server on port 8010: status shows `accident_classifier.state = ACTIVE`; uploading the synthetic
  clip created no incident, uploading V7 created a demo incident with label
  `motion+team_classifier:accident`, score 0.886.

### Full demo verification (2026-12-06)

* AABB stage: 4 new unit tests (overlapping, separated, near-collision within/outside tolerance,
  several vehicles) in `tests/unit/test_collision_heuristic.py`. Full suite: **207 passed**.
* Real clips with the AABB stage, heuristic alone → with classifier: V1, P3, V5, V6, V12 flagged →
  none; V4, V7, V10 confirmed; V11 no longer flagged by the heuristic; FP1 1 incident (was 2) →
  none; FP2 2 → none. With the classifier: 3 of 12 accident clips, 0 false alarms (unchanged);
  pipeline CPU time 0.5–35 s for 7–18 s clips.
* Browser E2E on a fresh database, classifier ACTIVE (`e2e_demo`, 44 checks, **44/44**, no console
  or server errors): seed (twice, no duplicates), Highway Junction camera → one Road Accident
  incident at 4.0 s without the classifier, fire camera → one Fire incident, hazard filters on
  queue/alerts/map, map pins with ids, pin → incident detail, camera detail page, dashboard summary
  equal to database counts, upload of the team's real clip V7 → incident confirmed by the classifier
  at the chosen (approximate) location, synthetic clip upload → rejected, Fire-only upload → none,
  viewer permissions.
* Original dashboard E2E (28 checks): **28/28**.
* All 17 routes × 3 roles opened: no page errors (the only console entry is the deliberate 404 of
  `#/camera/999`, which shows a "does not exist" message).
* Fixed: a Leaflet error (`_leaflet_pos` of undefined) when leaving the map during a zoom
  animation; reproduced with a navigation stress test, clean after the fix.

## Not covered by automated tests

* The browser dashboard is not covered by `pytest`; it was exercised by a scripted browser run (above) and the manual checklist below.
* Real webcams / RTSP cameras (only the unavailable-camera path is automated).
* Model accuracy — no trained model exists yet (see `ml/README.md`).

## Manual dashboard checklist

1. Sign in with the admin created by `create_admin.py`; wrong password shows an error.
2. The status bar shows System online / AI detection idle / Demo mode; the sidebar shows Simulation mode and live counts.
3. Live Monitoring → **Start** on CAM-001 → *AI detection active*, frames update, one FIRE incident appears in the
   queue (HIGH → CRITICAL); the panel shows risk, confidence, evidence frame and audit history.
4. Acknowledge / Dismiss (reason required) / Review work from the panel; the audit history names the operator.
5. Response → Accept, Done, Reject, Escalate change the recommendation and appear in the decision log; dispatch
   status stays NOT DISPATCHED.
6. Incidents → filters by hazard/severity/status/date change the table; pagination works.
7. Alerts → Active / Acknowledged / Dismissed views; the ring counts match; the sidebar count drops.
8. Cameras (admin) → add/edit/delete; an RTSP password never appears after saving.
9. Viewer account → no edit/start/acknowledge buttons; API returns 403 if forced.
10. Resize to phone width → sidebar becomes a horizontal menu, panels stack.
