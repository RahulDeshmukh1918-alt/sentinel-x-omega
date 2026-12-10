# SENTINEL-X OMEGA

**Agentic AI-Powered Autonomous Multi-Hazard Detection, Prediction and Emergency Response System for Smart Cities**

B.E. Computer Engineering project · Academic Year 2026–2027 · Guide: Prof. Smita Chavan

> **Prototype status.** The full software workflow — video input → detection → temporal
> validation → risk scoring → incident storage → response recommendation → dashboard
> alerts → audit log — is implemented. **No trained hazard model is included yet**, so out
> of the box the system runs clearly labelled *demo detectors* (heuristics for fire-like colour,
> vehicle collisions, smoke-like grey motion and spark-like flashes). Response actions are
> **recommendations only**; nothing contacts an
> emergency service. See [Project status](#20-project-status).

---

## 1. Overview

SENTINEL-X OMEGA watches video sources (uploaded files, sample clips, webcams, RTSP/CCTV
streams), detects supported hazards frame by frame, confirms them over time to suppress
false positives, scores their risk, stores confirmed incidents in an SQL database,
recommends which department should respond, and presents everything on a dark
emergency-operations dashboard where operators acknowledge alerts and manage incidents.

## 2. Problem statement

City CCTV networks produce far more footage than control-room staff can watch. Fires,
road accidents, electrical faults and falls are often noticed late. A system that flags
likely hazards, ranks them by risk and suggests a response can shorten reaction time —
provided it is honest about its accuracy and keeps a human operator in control.

## 3. Objectives

1. Accept video or camera input and extract frames.
2. Detect supported hazards with computer vision.
3. Validate detections by confidence and temporal persistence.
4. Compute a configurable risk score and LOW / MEDIUM / HIGH / CRITICAL severity.
5. Create, de-duplicate and store confirmed incidents in SQL.
6. Recommend an emergency response per hazard and severity.
7. Raise dashboard alerts and track acknowledgements.
8. Keep an audit trail and incident history.
9. Clearly separate implemented, simulated and planned capabilities.

## 4. Supported hazard categories

| Hazard | Architecture | Detection available now |
|---|---|---|
| Fire | ✅ | **Demo heuristic only** (colour-based); trained model needed for real detection |
| Smoke | ✅ | **Demo heuristic only** (grey-motion); trained model needed for real detection |
| Road / vehicle accident | ✅ | **Demo heuristic** (motion-based), optionally confirmed by the team accident classifier (section 14); not reliable on real CCTV — trained model needed |
| Electrical spark | ✅ | **Demo heuristic only** (flash/flicker); trained model needed for real detection |
| Person fall | ✅ | Requires trained model (pose-based approach recommended) |
| Crowd panic | ❌ | Future extension |

A stock COCO YOLO model does **not** recognise any of these hazards. The detector checks
the loaded model's class names and reports `MODEL_NOT_AVAILABLE` if none match.

## 5. System architecture

```mermaid
flowchart LR
    IN[Video file / webcam / RTSP] --> FE[Frame extraction<br/>OpenCV]
    FE --> PRE[Preprocessing]
    PRE --> DET[Detection Agent<br/>YOLO or labelled demo]
    DET --> CONF[Confidence filter]
    CONF --> TEMP[Temporal validation]
    TEMP --> RISK[Risk Assessment Agent]
    RISK --> INC[Incident Management Agent]
    INC --> DB[(SQL database)]
    INC --> RESP[Response Recommendation Agent]
    RESP --> ALERT[Alert Agent]
    ALERT --> DB
    DB --> API[FastAPI /api/v1]
    API --> UI[Web dashboard]
    INC -.-> AUD[Audit Agent]
    ALERT -.-> AUD
    AUD --> DB
```

**Workflow:** an operator starts monitoring a camera (or uploads a clip) → a background
job reads every *N*-th frame → the detector returns boxes and confidences → detections
below the hazard's threshold are dropped → the temporal validator confirms a hazard only
after it persists across several frames → the risk agent scores it → the incident agent
creates a new incident or merges it into an open one for the same camera → response
recommendations and a dashboard alert are stored → every decision is written to the
audit log → the dashboard polls the API and shows it.

The "agents" are separate, testable Python components with explicit inputs/outputs,
called in sequence by an orchestrator — not autonomous AI agents. Details:
[docs/architecture/architecture.md](docs/architecture/architecture.md).

## 6. Technology stack

| Layer | Technology |
|---|---|
| Computer vision | Python 3.11+, OpenCV, Ultralytics YOLO + PyTorch (optional, for trained models) |
| Backend | FastAPI, Pydantic v2, SQLAlchemy 2.0, PyJWT, bcrypt |
| Database | SQLite (prototype), PostgreSQL-compatible schema |
| Frontend | HTML5, CSS3, vanilla JavaScript (ES modules), SVG charts, Leaflet (vendored) — no build step; works offline except map tiles |
| Testing | pytest, FastAPI TestClient (httpx) |

## 7. Repository structure

```text
sentinel-x-omega/
├── README.md  LICENSE  .gitignore  .env.example  pytest.ini
├── requirements.txt          # core app + tests
├── requirements-ml.txt       # optional: ultralytics / torch
├── requirements-accident.txt # optional: TensorFlow for the team accident classifier
├── requirements-hls.txt      # optional: bundled ffmpeg for HLS camera video
├── backend/app/
│   ├── main.py               # FastAPI app factory, error envelope, static dashboard
│   ├── api/deps.py           # auth, roles, pagination dependencies
│   ├── api/v1/               # health (+map-config), auth, cameras (+locations, HLS stream), detection, incidents, alerts, analytics, events (WebSocket), dashboard, demo, system
│   ├── core/                 # config, enums, errors, labels, logging, security, validators
│   ├── models/               # SQLAlchemy models (one file per table)
│   ├── schemas/              # Pydantic request/response models
│   ├── services/             # risk, response, incident, alert, audit agents; pipeline; jobs; demo; camera_status; events (real-time hub); hls (ffmpeg video)
│   ├── ai/                   # video_source, preprocessor, detector, postprocessor, accident_classifier
│   └── database/connection.py
├── frontend/                 # index.html, incident-map.html (standalone), css/ (styles, glass), js/ (app, api, actions, dashboard, ui, mapkit, gmap, locpicker, realtime, hlsplayer, demo-data), pages/, vendor/{leaflet,hls}/
├── ml/                       # training/, evaluation/, models/ (weights, git-ignored)
├── data/                     # sample_videos/, test_data/, uploads/, evidence/, hls/ (contents git-ignored)
├── docs/                     # architecture/, api/, database/, testing/
├── scripts/                  # run_demo.py, eval_videos.py, readme.py, setup/{init_db,create_admin,seed_demo,generate_sample_video,generate_accident_video,generate_hazard_videos,fetch_real_clips,fetch_accident_classifier}.py
└── tests/                    # unit/, integration/, system/
```

Each top-level folder has its own README explaining its contents. List them with
`python scripts/readme.py` and print one with `python scripts/readme.py <folder>` (or `all`).

Changes from the suggested structure: `ai/video_source.py` (camera/file input),
`services/pipeline.py` (DB-free orchestrator), `services/incident_workflow.py` (DB sink),
`services/response_service.py` and `audit_service.py` (separate agents), `api/v1/auth.py`
and `system.py`, `core/enums.py`, `core/errors.py`, `core/validators.py`, `pytest.ini`,
`requirements-ml.txt`. `frontend/pages/` holds JavaScript page modules for the
single-page dashboard rather than separate HTML pages.

## 8. Installation requirements

* Python **3.11 or newer** (3.11–3.13 targeted)
* pip and venv; Git
* A modern browser (Chrome, Edge, Firefox)
* Optional: webcam; NVIDIA GPU + CUDA for trained-model inference/training

## 9. Environment setup

```bash
git clone https://github.com/<your-account>/sentinel-x-omega.git
cd sentinel-x-omega
python -m venv .venv
# Windows: .venv\Scripts\activate     Linux/macOS: source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env                    # Windows: copy .env.example .env
python -c "import secrets; print(secrets.token_urlsafe(48))"   # paste into JWT_SECRET_KEY in .env
```

## 10. Backend startup

```bash
python scripts/setup/init_db.py                                  # create tables
python scripts/setup/create_admin.py --email admin@example.com --name "Admin"   # prompts for password
python scripts/setup/seed_demo.py                                # the seven demo cameras (CAM-001..007) + synthetic hazard clips
uvicorn backend.app.main:app --reload                            # http://localhost:8000
```

Operator/viewer accounts: `create_admin.py --role OPERATOR` / `--role VIEWER`.

## 11. Frontend startup

The dashboard is served by the backend — open **http://localhost:8000/** and sign in.
No build step is needed. To host it separately (e.g. `python -m http.server 5500` inside
`frontend/`), add that origin to `CORS_ORIGINS` and set the API URL on the Settings page.

Look and feel: a restrained dark graphite theme with subtle glass cards and a single cyan accent
(`frontend/css/glass.css`; fonts fall back to system fonts unless Space Grotesk / Inter are installed).
A top bar carries the logo, system status, search (Ctrl K), notifications and operator profile; the
sidebar groups pages into Monitor, Manage and System.

**Overview** (*Situation overview*) is wired to the backend and refreshes every 5 s (polling; the API has
no WebSocket/SSE) by updating panels in place, so the map is never rebuilt:
- six cards: Active incidents, Critical incidents, Cameras online, Cameras offline, Incidents today,
  Average response time (alert to acknowledgement);
- a live Leaflet map (Street default, with Dark street / Satellite switcher; OpenStreetMap and Esri imagery, no API key, choice remembered) with hazard, severity, status and camera filters, a legend, per-hazard
  markers coloured by severity, camera markers (shown even with no incident) and resolved incidents faded;
- **Current Active Incident**: the most recent active incident with camera, confidence, time, evidence frame
  and *View on Map*, *View Details*, *Acknowledge*, *Mark Resolved* (saved with `PATCH /api/v1/incidents/{id}`),
  or "No active incidents detected." when there is none;
- **+ Report incident** (operators) on the Overview map and the Map page: choose hazard, severity, location and
  optional camera; it is stored as a MANUAL incident (`POST /api/v1/incidents`) and appears on the map at once;
- **Locations map** (`#/map`): street / dark / satellite base maps; layer switcher overlays for an **incident
  heatmap** (density weighted by severity) and **camera coverage** rings (an illustrative 150 m radius; real fields of
  view are not stored). A location with more than five active incidents pins the four most severe and folds the rest
  into a **+N** bubble that lists them all. The **Overview** map has the same heatmap, coverage rings and **+N** bubbles
  (there the bubble opens a list; picking an incident selects it). Admins add or **edit / move** a location in a map dialog: search an address
  (OpenStreetMap Nominatim, queried only on search or pin placement), click the map or drag the pin, or use the
  device's location; saved with `POST /api/v1/locations` / `PUT /api/v1/locations/{id}` (audited);
- camera monitoring tiles, recent incidents, unacknowledged alerts and analytics (by hazard, by severity,
  14-day trend, per-camera activity). A new incident adds its marker, updates counts and panels, raises a
  toast and highlights its camera.

Provenance is explicit: a banner counts demo-detector incidents (synthetic or prerecorded clips) versus
manual ones, and seeded locations are illustrative demo locations. Only when the API is unreachable, or
after **Show illustrative demo data**, does the page show a fixed demo set labelled
`DEMO DATA · simulated live feed`. The **Map** page adds severity, status and camera filters and a
*Mark resolved* action. Shared map code lives in `frontend/js/mapkit.js`.
`frontend/incident-map.html` is a standalone tracking map (Leaflet, OpenStreetMap tiles, 5 s polling,
tracking log, *Auto-track new*, *Track on map*, Acknowledge via `PATCH /api/v1/incidents/{id}`); open it from
the Overview or at `/incident-map.html` while signed in (it reuses the dashboard session token).

### Google Maps setup (optional)

The dashboard's Overview map can use the **Google Maps JavaScript API** (roadmap and satellite views, dark roadmap
style, camera and incident markers, info panels with video / View Camera / Acknowledge / Resolve, toolbar: Roadmap,
Satellite, Fit cameras, Active incidents, Pune, Focus selected, show/hide cameras and incidents, camera-status
filter; the hazard and severity filters above the map apply to it too). Without a key the dashboard uses the
OpenStreetMap map and says so on the map; nothing imitates Google Maps.

1. In [Google Cloud Console](https://console.cloud.google.com/) create or choose a project and **enable billing**
   (Maps usage requires a billing account; Google gives a monthly free credit, check current pricing).
2. **APIs & Services → Library → "Maps JavaScript API" → Enable.**
3. **APIs & Services → Credentials → Create credentials → API key.**
4. Restrict the key: *Application restrictions* = **Websites (HTTP referrers)**, e.g. `http://localhost:8000/*`,
   `http://localhost:8010/*` and your production origin; *API restrictions* = **Maps JavaScript API** only.
5. Put it in your local `.env` (git-ignored; never commit it): `GOOGLE_MAPS_API_KEY=your-key`, then restart the server.
   This app has no Vite/build step, so there is no `VITE_` variable: the backend serves the key to the page through
   `GET /api/v1/map-config`. A browser key is public by design, which is why step 4 matters.

`VITE_GOOGLE_MAPS_API_KEY` is also accepted as an alias (it is read by the backend, not a Vite build). There is no Docker setup
in this repository; the server reads `.env` (or real environment variables) once at start-up, so **restart it after editing**.
Server log line at start-up (never the key itself): `Google Maps key: configured|NOT configured; map provider: …`.
`MAP_PROVIDER=google` (default) never falls back: a missing or rejected key shows an error in the map area, never OpenStreetMap;
`MAP_PROVIDER=auto` uses Google when a key is set and otherwise OpenStreetMap with a visible message; `MAP_PROVIDER=osm` forces
OpenStreetMap. The map uses the supported loader (`importLibrary`) and `AdvancedMarkerElement`, which needs a Map ID:
`GOOGLE_MAPS_MAP_ID` (empty = Google's development ID `DEMO_MAP_ID`; create your own in Cloud Console → Map Management for
production). Map types: Roadmap, Satellite, Hybrid. The full-page Map page (`#/map`) follows the same provider rules as the Overview map; on Google it shows one marker per camera and incident (the 7/30-day hotspot circles are an OpenStreetMap-view feature).

If the key is wrong, restricted for another site, the API is not enabled or billing is off, the map area shows
Google's reason and falls back to OpenStreetMap. Marker coordinates always come from the backend (cameras table).

**Status of this integration:** verified without a key (the configuration message and the OpenStreetMap fallback)
and with a stand-in for `google.maps` that checks this app's own wiring (markers at stored coordinates, panels,
acknowledge/resolve, filters, toolbar, refresh, auth-failure fallback). It has **not** been run against real Google Maps
(no key was available), so check the roads, satellite view and dark style with your key before relying on it.

### Control-room upgrade: live cameras, alert lifecycle, analytics, real-time updates

* **Camera stream status** (`stream_status`, derived by `services/camera_status.py` from the real connection state):
  `LIVE` (an RTSP/IP or USB source that is connected and delivered a frame in the last 10 s), `DEMO` (a prerecorded clip;
  never reported as live, even while it is being analysed), `PROCESSING` (live source started, no frame yet),
  `OFFLINE` (unreachable, connection lost, or not being monitored) and `ERROR` (processing failed for another reason).
  Cameras also report `last_frame_at`, `current_hazard` (hazard, confidence and time, only while recent),
  `alerts_generated`, `detection_enabled`, `hazard_types` and the detector label (`Detector: demo heuristic`, or
  `Trained model: <name>` when a model is loaded).
* **Live sources.** `RTSP` cameras accept RTSP/RTSPS/HTTP(S) stream URLs and `WEBCAM` cameras a local device index; both are read
  by OpenCV in the backend (the browser never plays RTSP). Real cameras are shown in the browser as their *latest analysed frame*
  (boxes drawn from the detector's real output). **RTSP cameras can also be watched as video:** when `ffmpeg` is available the Camera page offers *Live video* (HLS, see below). Prerecorded
  clips play in a `<video>` and carry a `DEMO FOOTAGE · not live` label. Uploaded files are analysed on **Live monitoring**.
* **Overview, everything in one place.** Below the map and camera grid the Overview now has a *Live camera video* panel (pick an RTSP camera, Play/Stop; same HLS player as the camera page), the *Alert history* list (All / Active / Acknowledged / Resolved tabs, search, acknowledge and resolve) and the full *Analytics* report for the last 14 days (the same charts as the Analytics page). A sticky bar jumps between sections. The Locations page gives the map the full width and most of the screen height.
* **Control-room Overview.** Seven KPI cards (total / online / offline cameras, active incidents, critical alerts, resolved incidents,
  city safety score); the map takes about two thirds of the width with a right-hand panel (selected camera or incident, critical incidents, live alert
  feed); map tools: Cameras and Incidents layer toggles, hazard / severity / status / camera / camera-status filters, *Fit all cameras*, *Fit all incidents*,
  *Centre on active incident*, fullscreen and the layer menu (heatmap, coverage). Camera markers: green online and normal, red active incident, yellow
  warning (connecting), grey offline. Below: camera cards (coordinates, last detection time and confidence), the **live activity timeline**
  (`GET /activity`, built from the audit trail: detections, escalations, critical alerts, acknowledgements, resolutions, camera online/offline), live video,
  alert history and the analytics report. The top bar shows `DEMO MODE` or `REAL MODE` (only when a trained model is loaded) and a notification centre (bell).
* **Incident lifecycle.** Detected (`OPEN`) → Under review (`UNDER_REVIEW`) → Acknowledged → Responding (`IN_PROGRESS`) → Resolved, plus Dismissed (`FALSE_ALARM`);
  every change is stored with the operator, time and note in the incident history. Databases created before `UNDER_REVIEW` are upgraded in place at start-up
  (the status CHECK is relaxed; a one-off copy `<db>.pre-under-review.bak` is written next to the database file).
* **City safety score** (`GET /dashboard/summary` → `city_safety_score`, `safety_factors`): 100 minus 25 / 15 / 8 / 3 per active critical / high / medium / low incident,
  minus 4 per offline camera (at most 20), clamped to 0-100. It is a transparent index of the *current* situation, not a prediction, and not validated against real outcomes.
  The incident risk score (existing risk agent) and the detector's confidence are separate figures and are never mixed.
* **HLS live video (RTSP cameras).** The backend runs one `ffmpeg` per watched camera (RTSP over TCP, re-encoded to H.264 without audio, 2 s segments, rolling 6-segment playlist in `data/hls/<id>/`) and the page plays it with the vendored hls.js (`frontend/vendor/hls/`, Apache-2.0). `ffmpeg` must be on the PATH, set in `FFMPEG_PATH`, or provided by `pip install -r requirements-hls.txt`; without it the button is hidden and the analysed frame is shown. Streams start when an operator opens *Live video* (`POST /cameras/{id}/stream`), stop when the view changes or after `HLS_IDLE_SECONDS` (30) without playlist requests, and are limited to `HLS_MAX_STREAMS` (4). The *LIVE VIDEO* label appears only once segments are really arriving; video is a few seconds behind. Limits: RTSP cameras only (demo clips already play directly; USB webcams are not supported because the detector already holds the device); needs a browser with Media Source Extensions (not iPhone Safari); the stream URL is on ffmpeg's command line, so it is visible to other local users in the process list (masked everywhere else); this transcodes video, so expect real CPU use per stream. Playback is independent of detection: a camera can show live video while its detection status is still *not monitored*.
* **Reconnecting.** A live camera that cannot be opened or stops delivering frames goes `OFFLINE`, the job keeps retrying every
  `CAMERA_RECONNECT_SECONDS`, and monitoring resumes (camera `ONLINE`, then `LIVE`) as soon as frames arrive. Stopping the job ends the retries.
* **Camera management** (Cameras page, admin): add, edit name/source/coordinates, enable or disable detection, choose hazard types,
  **Test connection** (`POST /cameras/test`, `POST /cameras/{id}/test`: opens the source, decodes one frame, never returns the URL) and remove.
  Coordinates create (or update) the camera's own location record, so cameras, incidents and alerts share one geographic source.
  Camera responses only ever carry the masked source (`rtsp://***@host/path`). **Credentials:** the database stores the URL as given
  (there is no encryption-at-rest dependency), so for real deployments enter `env:CAM1_URL` as the source and put the full URL in the
  server's environment variable `CAM1_URL`; then no credentials are stored in the database at all.
* **Alerts carry geography and a lifecycle.** Each alert exposes `camera_id`, `camera_code`, `latitude`, `longitude`, `has_location`,
  `risk_score`, `is_demo` and `lifecycle` (`ACTIVE` → `ACKNOWLEDGED` → `RESOLVED`). The location is the parent incident's (the camera's stored
  placement); nothing is invented, and an alert without coordinates is listed as *Location unavailable* and left off the map.
  `PATCH /alerts/{id}/resolve` resolves the incident (and acknowledges its alerts); resolved alerts and incidents stay in history and on the map (faded).
  Incidents now store `resolved_at`.
* **Detection to alert.** Detection → camera lookup → camera coordinates → risk score (existing risk agent) → incident (merged into an open
  incident for the same camera and hazard inside the cooldown, `INCIDENT_DEDUP_WINDOW_SECONDS`) → alert → audit → event. When the hazard
  disappears the incident stays open until an operator resolves it.
* **Analytics.** `GET /analytics` returns, for a date range and optional hazard/severity/camera filters: incidents by hazard, severity and
  status, incidents over time (total / critical / resolved per UTC day), active vs resolved, camera network counts and stream status,
  risk average/maximum/distribution/highest incidents/critical trend, acknowledgement and resolution times, and alert/incident
  status distributions. The Analytics page renders only these figures.
* **Real time.** `WS /api/v1/ws/events?token=<bearer>` pushes `incident.created|updated`, `alert.created|updated`, `camera.status|updated` and
  `detection` events; the dashboard refetches on them and falls back to polling when the socket is down (the top bar shows
  *Live updates* or *Polling*). The hub is in-process (single server worker); a multi-worker deployment would need a message broker.
* **UI.** Top bar: system status, detector label, active-alert count, `DEMO MODE`, update-channel state, date and time. Summary cards:
  total cameras, active incidents, critical alerts, resolved incidents, average response time, overall risk score.
  **Alert history** is a live feed with Active / Acknowledged / Resolved / All tabs, search by incident ID or camera, hazard and severity
  filters, *Locate* (focuses and highlights the map marker), *Acknowledge*, *Resolve* and *Dismiss*.
  Recommendation only. Nothing is sent to emergency services.

### Seven-camera smart-city demo

`python scripts/setup/seed_demo.py` (idempotent; the dashboard's **Start Multi-Hazard Demo** does the same) creates
seven **demonstration** cameras at Pune locations (coordinates checked against OpenStreetMap place lookups; no CCTV
hardware exists there) in the normal cameras/locations tables:

| Camera | Location | Scenario | Clip played | Detection |
|---|---|---|---|---|
| CAM-001 | Pune Junction area (18.5290, 73.8735) | Fire | `demo_fire_a.webm` (synthetic) | demo flame-colour heuristic |
| CAM-002 | Hinjewadi Phase 1 (18.5925, 73.7389) | Smoke | `demo_smoke_a.webm` (synthetic) | demo grey-motion heuristic |
| CAM-003 | Wakad Junction (18.5924, 73.7612) | Road accident | `team_V4.mp4` (real CCTV clip) | motion + AABB candidates, confirmed by the team DenseNet-201 + ANN classifier |
| CAM-004 | Kharadi IT Park area (18.5541, 73.9516) | Electrical hazard | `demo_spark.webm` (synthetic) | demo flicker/flash heuristic |
| CAM-005 | Baner Road (18.5595, 73.7899) | Fire | `demo_fire_b.webm` (synthetic) | demo flame-colour heuristic |
| CAM-006 | University Road (18.5528, 73.8266) | Road accident | `team_V7.mp4` (real CCTV clip) | as CAM-003 |
| CAM-007 | Hadapsar area (18.5270, 73.9278) | Smoke | `demo_smoke_b.webm` (synthetic) | demo grey-motion heuristic |

The synthetic clips are generated on first use by `scripts/setup/generate_hazard_videos.py` (VP8 `.webm`, so
browsers can play them; git-ignored). The two accident cameras need the team's real clips
(`fetch_real_clips.py`); without them they fall back to a synthetic crash that the classifier rejects.
Each camera's clip is a **prerecorded or synthetic video, never a live feed**, and the dashboard says so.

Dashboard controls (operators): **Start Multi-Hazard Demo** (seed if needed, then analyse all seven clips through
the normal pipeline; real-time playback, about two minutes), **Stop Demo**, **Reset Demo** (deletes only
demo-detector incidents recorded on the seven demo cameras; manual reports, model incidents and other cameras
stay) and per-camera **Start/Stop camera**. Each tile has Pause/Play, full screen, a *Detections* view (the latest
frame the detector actually analysed, with its boxes) and *Focus map*. Selecting a camera, an incident marker or a
table row focuses the map on the camera's stored coordinates; *Track camera* keeps it centred.

Endpoints added: `GET /cameras/{id}/video` (Range-capable clip; also accepts `?access_token=` because `<video>`
cannot send headers), `GET /demo/status`, `POST /demo/seed|start|stop|reset`. Camera responses now carry `code`,
`address`, `latitude`, `longitude`, `scenario`, `is_demo`, `video_url`, `video_label`, `detection_status`,
`detection_method` and `active_incidents`; incidents carry `camera_code`, `latitude` and `longitude`. Older databases
get the three new camera columns added in place at start-up. `MAX_CONCURRENT_JOBS` must be at least 7 (default 8).

What is and is not a trained model: **no trained fire, smoke or electrical model is installed**; those three
scenarios use labelled demo heuristics (colour, grey-motion, flash) that any look-alike can fool. For road
accidents the reference pipeline is YOLOv4 vehicle detection, an AABB collision test, a crop, DenseNet-201 features
and an ANN. Present here: the AABB test, the crop/DenseNet-201/ANN classifier and its weights. **Not present: the
YOLOv4 weights** (the reference repository does not publish them), so vehicles are proposed by a motion heuristic
instead, and the dashboard's health panel says so. Incident confidences are those scores, not calibrated
probabilities, and nothing here measures real-world detection performance.

Map: the dashboard and Map page use Leaflet with real OpenStreetMap tiles (`https://tile.openstreetmap.org/{z}/{x}/{y}.png`,
attribution always visible), plus dark and Esri satellite layers. It opens on Pune; buttons under the zoom control fit all
cameras, reset to Pune and focus the selected camera/incident; the layer control toggles demo cameras, active incidents and
resolved incidents. A "Loading map tiles…" bar shows while tiles load, and if they fail a banner with **Retry** appears while
the rest of the dashboard keeps working. The tile provider is configurable: define
`window.SENTINEL_MAP = { tileUrl, attribution, maxZoom }` in a script tag before `js/app.js` loads. The public OSM tile
server is for light use only (see its tile usage policy); for production traffic use a hosted provider (e.g. MapTiler,
Stadia, Thunderforest) or self-host tiles (e.g. OpenMapTiles/tileserver-gl) and point `tileUrl` at it. Tiles are fetched by
the browser on demand and cached by it; nothing is bulk-downloaded. The God's Eye View
project (MIT, CesiumJS globe) was inspected; its behaviours that fit a 2-D map (satellite imagery, fly-to focus,
camera tracking, selection-driven focus) are implemented here, but its code and public data layers (flights,
ships, satellites, public cameras) are **not** embedded. A Cesium 3-D globe could not be verified in the headless
test browser, so it was left out rather than shipped untested. Any future public-data layer must stay visually
and in the API separate from SENTINEL-X detections.

Pages (layout follows the design-review deck): Overview · Live Monitoring · Incidents ·
Incident detail · Alerts (alert desk) · Cameras (camera network) · Camera detail · Response (response guide) ·
Analytics · System Logs (audit trail) · Locations · Settings.

If port 8000 is already used on your machine, start on another port, e.g.
`uvicorn backend.app.main:app --port 8010`, and open http://localhost:8010/.

> **Computer-vision CCTV engine** (YOLO + ByteTrack, evidence capture, operator verification): see [docs/vision.md](docs/vision.md).

## 12. API documentation

Interactive docs: **http://localhost:8000/docs**. Reference with error codes, roles and
curl examples: [docs/api/api.md](docs/api/api.md).

| Area | Endpoints |
|---|---|
| Health | `GET /api/v1/health`, `GET /api/v1/map-config` |
| Auth | `POST /api/v1/auth/login`, `GET /api/v1/auth/me` |
| Cameras | `GET/POST /api/v1/cameras`, `GET/PUT/DELETE /api/v1/cameras/{id}`, `POST /cameras/test`, `POST /cameras/{id}/test`, `GET /cameras/{id}/video`, HLS: `GET/POST/DELETE /cameras/{id}/stream` and `GET /cameras/{id}/stream/{file}`, `GET/POST /api/v1/locations`, `PUT /locations/{id}` |
| Detection | `GET /detection/status`, `POST /detection/analyze`, `POST /detection/start`, `POST /detection/stop`, `GET /detection/jobs/{id}`, `GET /detection/jobs/{id}/snapshot` |
| Incidents | `GET/POST /api/v1/incidents`, `GET/PATCH /api/v1/incidents/{id}`, `PATCH /incidents/{id}/response-actions/{action_id}`, `GET /incidents/{id}/evidence` |
| Alerts | `GET /api/v1/alerts` (filters: `lifecycle`, `status`, `severity`, `hazard_type`, `camera_id`, `has_location`, `q`), `PATCH /alerts/{id}/acknowledge`, `PATCH /alerts/{id}/resolve` |
| Analytics | `GET /api/v1/analytics` (range, hazard, severity, camera filters) |
| Real time | `WS /api/v1/ws/events?token=…` |
| Dashboard | `GET /api/v1/dashboard/summary` |
| Demo | `GET /api/v1/demo/status`, `POST /demo/seed`, `POST /demo/start`, `POST /demo/stop`, `POST /demo/reset` |
| System | `GET /api/v1/system/config`, `GET /api/v1/system/logs` |

## 13. Database schema overview

Tables: `users`, `locations`, `cameras`, `incidents`, `detections`, `alerts`,
`response_actions`, `system_logs`. ER diagram, columns, indexes and referential actions:
[docs/database/schema.md](docs/database/schema.md).

## 14. AI model configuration

| Setting | Default | Meaning |
|---|---|---|
| `DETECTOR_MODE` | `auto` | `yolo` (trained model only), `auto` (model else demo), `demo` |
| `MODEL_WEIGHTS_PATH` | `ml/models/hazard_yolo.pt` | local weights file — never downloaded automatically |
| `MODEL_CLASS_MAP` | fire, smoke, accident, spark, fall … | model class name → hazard type |
| `FRAME_STRIDE` | 5 | analyse every 5th frame |
| `DEFAULT_CONFIDENCE_THRESHOLD` / `CONFIDENCE_THRESHOLDS` | 0.50 / per hazard | detection filter |
| `TEMPORAL_MIN_HITS` / `TEMPORAL_WINDOW_FRAMES` | 5 / 8 | confirmation rule |
| `RISK_WEIGHT_*`, `HAZARD_SEVERITY_FACTORS`, `SEVERITY_BAND_*` | 0.4/0.3/0.3, see docs | risk model (design parameters) |
| `INCIDENT_DEDUP_WINDOW_SECONDS` | 300 | merge window (cooldown) for repeated events on the same camera and hazard |
| `CAMERA_RECONNECT_SECONDS` | 5 | retry interval for a live (RTSP / webcam) camera that drops; 0 disables reconnecting |
| `FILE_PLAYBACK_REALTIME` | `false` (`true` in `.env.example`) | pace file sources at their frame rate (dashboard demo) |
| `EVIDENCE_DIR` | `data/evidence` | confirming frame stored per incident (git-ignored) |
| `ACCIDENT_CLASSIFIER` | `auto` | `auto` = confirm demo collision candidates with the team classifier when installed; `off` |
| `ACCIDENT_CLASSIFIER_PATH` / `ACCIDENT_DENSENET_PATH` | `ml/models/accident_ann.h5` / `densenet201_notop.h5` | local model files (git-ignored) |
| `ACCIDENT_CLASSIFIER_THRESHOLD` | 0.84 | minimum classifier score (value from the original project) |
| `ACCIDENT_CLASSIFIER_SKIP_CAMERAS` | *(empty)* | camera names (comma-separated) monitored without the classifier |
| `ACCIDENT_CLASSIFIER_SKIP_SOURCES` | `synthetic_accident_demo.mp4,synthetic_accident_demo.webm` | FILE camera clips (comma-separated) played without the classifier |
| `CAMERA_HAZARDS` | `Highway Junction=ROAD_ACCIDENT` | hazards a camera checks when started without an explicit choice (`Name=HAZARD[,HAZARD]; Name=…`); other cameras check everything. The default names the camera from older demo versions; the seven demo cameras (CAM-001…007) always check only their own scenario's hazard |

### Team accident classifier (optional second stage)

The road-accident classifier from the team's earlier project
[CCTVAccidentDetection](https://github.com/iamreubengm/CCTVAccidentDetection) (commit `87991eb`,
`ANN_model.h5`) confirms every collision candidate of the demo motion heuristic.

How the reference pipeline maps onto this project:

| Reference stage | Here |
|---|---|
| A. Vehicle detection (YOLOv4 trained on cars) | **Not available** — no vehicle-detector weights are in either repository. Moving foreground blobs (MOG2) stand in for vehicles. |
| B. AABB collision candidates | `aabb_proximity` / `collision_pairs` in `backend/app/ai/detector.py` (same rule as the original `proximityCheck`: overlap, or a gap under 5 % of the summed half-sizes). Two moving blobs must pass it before a merge counts; it is not proof of a collision. |
| C. DenseNet-201 + ANN classifier | The team's trained `ANN_model.h5`, loaded and used as described below. |
| D. Result | Detections → temporal confirmation (5 of 8 samples) → incident, alert, map. |

The reference README quotes a threshold of 0.82; its server code uses 0.84, which is the default
here (`ACCIDENT_CLASSIFIER_THRESHOLD` changes it). As in the original
code, the candidate region plus a margin is cropped, converted to grayscale at 224×224, turned into
DenseNet-201 (ImageNet) features and scored by the dense network; only scores ≥ 0.84 count as an
accident, and the incident's confidence is that score. Install it with

```bash
pip install -r requirements-accident.txt          # TensorFlow
python scripts/setup/fetch_accident_classifier.py # model + DenseNet weights, hash-verified, into ml/models/
python scripts/setup/fetch_real_clips.py          # optional: team's real accident clips for CAM-003 / CAM-006
```

`GET /api/v1/detection/status` reports `model.accident_classifier.state` (`ACTIVE`, `OFF` or
`UNAVAILABLE` with the reason), and the dashboard banner says when it is active. Without TensorFlow or
the files, the app behaves exactly as before. A trained YOLO model replaces the demo path, classifier included.

**Real accident clips on the road-accident demo cameras.** `python scripts/setup/fetch_real_clips.py`
installs three real CCTV clips from the team's repository (V4, V7, V10 at the pinned commit, SHA-256
checked; `--from <back_end folder>` copies a local clone instead) and the playlist
`data/sample_videos/real_accidents.m3u`. A FILE camera may point at an `.m3u` playlist: its clips play
back to back as one stream (frame numbers and video time continue; the job's `current_clip` names the
clip), and at each cut open tracks end and the detector's motion history starts afresh. `seed_demo.py`
gives CAM-003 / CAM-006 their clips (V4 / V7) when installed, otherwise the computer-generated
crash. They are recorded footage played as a camera, not a live installation.

Measured on one run (CPU, classifier active): a road accident was confirmed in each of the three clips
(V4 at 1.8 s, V7 at 6.5 s, V10 at 8.7 s into the clip). Same camera + hazard inside the de-dup window
(`INCIDENT_DEDUP_WINDOW_SECONDS`, 300 s) means they update **one** incident. Analysis ran slower than
real time (≈2 min for 33 s of footage, mostly V4). The demo fire-colour heuristic raised a false *Fire*
incident on V4 (real road footage), so cameras playing it check road accidents only (this run used the
`Highway Junction` camera from older demo versions, via `CAMERA_HAZARDS`; the seven demo cameras check only
their own scenario's hazard); re-run that way, the same footage gave one road-accident incident and no fire.

The computer-generated crash is rejected by the classifier (trained on real CCTV), so a camera playing
`synthetic_accident_demo.mp4` or `.webm` (the seven-camera demo's fallback; `ACCIDENT_CLASSIFIER_SKIP_SOURCES`) runs
on the motion heuristic alone.
Uploads and every other camera use the classifier. Each job reports `accident_classifier_used`, and the
Monitoring feed shows `demo detector + classifier` or `demo detector`.

Risk score: `100 × (w_c·confidence + w_p·persistence + w_s·hazard factor)`, always 0–100;
bands LOW ≤ 30 < MEDIUM ≤ 55 < HIGH ≤ 75 < CRITICAL. These are **prototype design
parameters, not validated predictions**. To train a real model see [ml/README.md](ml/README.md).

## 15. Demo instructions

**Seven-camera demo (fastest tour)**

1. `python scripts/setup/fetch_accident_classifier.py` and `python scripts/setup/fetch_real_clips.py` once (optional but
   needed for the accident cameras to confirm real crashes), then start the server (section 10) and sign in as an
   OPERATOR or ADMIN.
2. On **Overview** press **Start Multi-Hazard Demo**. The seven demo cameras appear with video previews, switch to
   *Analysing*, and over about two minutes each raises one incident of its own scenario. They appear on the map at
   their camera's coordinates, in **Current Active Incident**, the recent list and the alert panel, with a toast.
3. Click a camera marker or tile: details, video, detection method and active incidents; **Focus map** / **Track
   camera**. Click an incident marker: its details with **View Camera**, **Acknowledge**, **Mark Resolved**.
4. **Reset Demo** removes only the demo incidents; run it again as often as you like.

**Dashboard demo**

1. Complete steps 9–10 (including `seed_demo.py`). Keep `FILE_PLAYBACK_REALTIME=true` from
   `.env.example` so the 16-second clip plays at its own speed, like a live feed.
2. Open http://localhost:8000 and sign in as an OPERATOR or ADMIN. The status bar shows
   **System online · Detector: demo heuristic**; the sidebar shows **DEMO MODE**.
3. **Live Monitoring** → **Start** on CAM-001 (Pune Junction, a synthetic fire clip). The tile shows the
   analysed frames. The persistent flame-coloured blob is
   confirmed as **one** FIRE incident (tagged *Demo*). It appears in the incident queue as HIGH and escalates to CRITICAL as evidence builds.
4. Select it in the queue: severity, risk score, confidence, camera, suggested department, the
   **evidence frame** (the annotated frame that confirmed it) and the audit history are shown.
   Click **Acknowledge** — the incident and its alerts are acknowledged and the audit history
   records you as the actor.
5. **Response** → Accept / Done / Reject / Escalate a recommendation; each decision is logged.
   Nothing is dispatched.
6. **Review** (incident detail) → **Resolve** with an outcome note.
7. Run **Start** again (the previous incident is resolved, so a new one is created), then on
   **Alerts** use **Dismiss** with a reason — the incident becomes a false alarm and the alert
   desk counts *Dismissed*.
8. Check **Overview**, **Analytics**, **Cameras** and **System Logs** — all update from the database.

**Road-accident demo and incident map**

1. **Live Monitoring** → **Start** on **CAM-003 Wakad Junction** (the team's real V4 CCTV clip, labelled as a
   prerecorded clip). The collision candidate is confirmed by the accident classifier at about 1.8 s. That becomes
   **one** ROAD_ACCIDENT incident (tagged *Demo*) with Ambulance / EMS and Traffic Police recommendations.
2. Use the hazard filter (**All hazards** or one hazard type) on the incident queue. The same choice
   applies on **Alerts** and the **Incident Map** (it is remembered in the browser). Filtering only
   changes what is shown.
3. **Incident Map** (sidebar → Manage → *Locations*): a full-height street map (OpenStreetMap; needs internet for
   the tiles) with a side panel.
   * **Active** view: each active incident at its camera's location — an icon per hazard type, colour =
     severity, incident id (`INC-00001`) above the pin; uploads without a camera are drawn dashed
     (*approximate*). Clicking a pin shows the incident in the side panel without leaving the map:
     severity, status, risk, confidence, source, location, suggested department, the stored evidence
     frame, and *Acknowledge* (operators) / *Open incident* / *Camera*. `#/map/<id>` opens it directly.
   * **Cameras**: one marker per camera, coloured by state (monitoring / online / offline / not
     started); clicking one shows its summary with *Start / Stop monitoring* and *Camera details*.
     The *Cameras* checkbox hides them.
   * **Last 7 / 30 days**: hotspots — one circle per location, sized by its number of incidents in
     the period (all statuses) and coloured by the worst severity; clicking one lists them.
   The hazard filter applies in every view. Incidents without coordinates are counted as *not on the map*.
4. **Cameras** → **Details** (or click a camera name on Live Monitoring or on the map) opens the
   camera page: source, location and coordinates, monitoring state, which detector runs (with or
   without the accident classifier), the last analysed frame and the camera's incident history with
   *show on map* links.
5. **Analyse a video file**: pick *Detect: Road accident only* (or another single hazard, or *All supported hazards*), optionally a
   camera, or — with no camera — a **location**. The result panel shows the job's progress and only
   the incidents the pipeline actually confirmed (or *No incident confirmed*). Incidents from a
   camera-less upload are placed at the chosen location and marked **approximate**;
   *show on map* jumps to them. With the team accident classifier installed, uploads are confirmed
   by it: a real CCTV accident clip such as the team's `V7.mp4` gives a Road Accident incident,
   while the computer-generated junction clip is rejected (*No incident confirmed*).

**Command-line demo (no server)**

```bash
python scripts/run_demo.py --no-db          # synthetic clip, in-memory results
python scripts/run_demo.py --video my.mp4   # your clip, stored in the database
```

The synthetic clips are computer-generated (no real fire or vehicles): the fire clip has a
single-frame flash that must be ignored and a flickering orange blob that must become exactly one
incident; the junction clip (`scripts/setup/generate_accident_video.py`) has a near miss that must
be ignored and a collision that must become exactly one road-accident incident.

## 16. Testing instructions

```bash
pytest                    # all tests
pytest tests/unit         # pure logic (no DB/server)
pytest tests/integration  # database, services, REST API
pytest tests/system       # end-to-end pipeline, CLI demo, frontend assets
```

The suite has 250 tests (last full run on `main`: all passed). The HLS tests that start a real ffmpeg skip themselves when ffmpeg is not installed. The front-end pages have no automated browser tests; they were checked by hand in headless Chrome (not recorded in docs/testing).

Test plan, coverage of each requirement and the execution record:
[docs/testing/testing.md](docs/testing/testing.md).

## 17. Known limitations

* No trained hazard model is included; accuracy figures do not exist yet.
* The demo fire heuristic reacts to any bright orange/red region. The smoke heuristic reacts to fog, steam, dust,
  grey vehicles or lighting changes; the spark heuristic to welding, camera flashes, headlights and glints.
* The demo collision heuristic only tracks moving blobs (it does not recognise vehicles). On 14 real
  CCTV clips (with the AABB stage) it flagged 8 of 12 accident clips — without verifying that it flagged
  the moment of the crash — and **both no-accident clips** (false alarms from traffic, trees, shadows).
  It is a pipeline demonstration, not an accident detector.
* With the team accident classifier as confirmation, the same 14 clips gave **no false alarms** but
  only **3 of 12** accident clips (V4, V7, V10). The classifier also rejects the computer-generated
  junction clip, so any camera playing it runs without the classifier (heuristic only;
  `ACCIDENT_CLASSIFIER_SKIP_SOURCES`). In the seven-camera demo that means CAM-003 and CAM-006 when the
  team's real clips are not installed. Uploading that clip gives no incident while the classifier is active. Its crops come from motion blobs,
  not the YOLO vehicle boxes the original project used, which likely costs recall. On a CPU the whole
  pipeline with the classifier was faster than real time on 10 of 14 clips and at most ~2.7× slower
  on busy scenes (measured on this development machine).
* Bounding-box detection is a weak fit for accidents and falls.
* The incident map needs internet for the street tiles (markers still work offline). Incidents from
  camera-less uploads sit at the location the operator chose, which is not verified.
* Simultaneous hazards of the same type in one view merge into one event.
* Live video is available for RTSP cameras only, through ffmpeg/HLS (a few seconds behind, real CPU use per stream, not on iPhone Safari). USB webcams and everything else show a periodically refreshed analysed frame; prerecorded clips play directly and are labelled DEMO.
* The Google Maps variant of the map keeps its older camera marker colours; the green / red / yellow / grey scheme is on the OpenStreetMap map.
* Real-time events come from an in-process hub, so they work with a single server worker only.
* Job state is in memory and is lost on restart (incidents persist).
* Camera credentials are masked in the API but not encrypted at rest.
* No rate limiting, refresh tokens or user-management UI.
* CPU inference on long, high-resolution videos is slow.
* No SMS/e-mail/siren notifications and **no emergency dispatch integration**.

## 18. Future enhancements

* Train and evaluate a custom YOLO model on licensed fire/smoke/spark/accident datasets.
* Pose-estimation + sequence model for fall detection; crowd-panic detection.
* Task queue (e.g. Celery/RQ) and PostgreSQL for many concurrent cameras; Alembic migrations.
* WebRTC or lower-latency video, and HLS for USB webcams (needs sharing the device between detector and stream).
* Encrypted credential storage, refresh tokens, login throttling, user-admin UI.
* External GIS data layers on the existing incident map (e.g. road network, hospitals, fire stations) and
  real camera fields of view in place of the illustrative 150 m coverage circles.
* Verified notification channels (SMS/e-mail) with human approval, and only through
  officially sanctioned integrations for any dispatch.

## 19. Team information

| Name | Roll No. |
|---|---|
| Rahul Deshmukh | 21 |
| Vaishnavi Bhamare | 12 |
| Mandar Subhekaar | 147 |

Project guide: **Prof. Smita Chavan** · Department of Computer Engineering · 2026–2027

## 20. Project status

| Component | Status |
|---|---|
| Video input (file, webcam, RTSP), frame extraction, preprocessing | Implemented |
| Detector interface, YOLO wrapper with class verification | Implemented — **no trained weights yet** |
| Demo detectors (fire colour, collision motion, smoke grey-motion, spark flash) | Implemented — **demonstration only** |
| Team accident classifier (DenseNet-201 + ANN, second stage for collision candidates) | Implemented, optional install — unit-tested; on the team's 12 real accident clips it confirmed 3 with 0 false alarms on 2 no-accident clips (docs/testing). **Not an accuracy evaluation** |
| Incident map (OpenStreetMap, incidents and cameras at their locations, side panel, 7/30-day hotspots), hazard filters | Implemented — browser end-to-end run recorded in docs/testing |
| Confidence filter, temporal validation, duplicate prevention | Implemented, unit-tested |
| Risk assessment, response recommendation | Implemented, unit-tested — **parameters not validated** |
| Incident / alert / audit persistence, REST API, JWT auth, roles | Implemented — integration tests written; see execution record |
| Dashboard (10 sidebar pages plus incident and camera detail views, design-review layout) wired to the API; operator actions persisted and audited | Implemented — browser end-to-end run recorded in docs/testing |
| Control room: live camera status, alert lifecycle, analytics, WebSocket updates, Overview with alert history and analytics | Implemented — integration-tested; browser checks by hand |
| HLS live video for RTSP cameras (ffmpeg) | Implemented — tested with a looping local stream, **not with a real camera** |
| External notifications / emergency dispatch | **Not implemented** (by design) |
| Model accuracy evaluation | **Not done** — requires a trained model |


# Computer Vision Based CCTV Accident Detection  

### Introduction
Every year, road accidents claim the lives of **1.3 million** people, with over **50 million** people suffering injuries that are non fatal. The repercussions of these accidents extend far beyond the loss of lives, costing most countries upto **3% of their Gross Domestic Product**.   
  
One of the reasons for the high fatalities of these accidents is the **lack of timely medical attention** given to the victims. The total time taken for this first aid to reach the victim can be divided into two segments, T1 and T2.  
  
![Time Breakdown](assets./Time.png)  
<p align="center">Time Breakdown</p>   

T1 is the time between the accident occurring and it being reported to the nearest emergency center or hospital. This is the **segment that has the most variation**, as for an accident to be reported, there must be someone present at the scene of the accident to manually inform the center that the accident had occurred. Certain modern car models are fitted with sensor arrays and systems that report these accidents, but the vast majority of vehicles across the country and the world are not equipped with these services.  

T2 is the time between the accident being reported and the medical aid reaching the victim. This **segment is more controlled**, with efficient systems in place that dispatches medical aid quickly. The only hurdles faced in this segment are the ones that cannot be controlled, such as weather conditions, road traffic and so on.  

The sum total of both these segments should be under an hour, in order for the victim to have the best possible chances of survival. The segment with the **best chance of improvement** is the time taken for the accident to be **reported** or **T1**. Our goal is to minimize this, by automatically detecting accidents through the CCTV camera network that already exists, and allowing emergency care centers to instantly dispatch medical aid. This gives the victim the best possible chance to receive care in the golden hour, maximizing their chances of survival.  

### Proposed Solution  
Combining the various editing methods, we propose a solution that not only makes use of Deep Learning based feature extraction but also takes into consideration the locality of the occurred accident in terms of the entire frame by leveraging state of the art Object Detection methodologies combined with a custom collision detection algorithm. The approach to accident detection can be classified into two separate stages.  
• **Detection of Vehicles** involved in an accident via object detection and a **collision detection algorithm** 
• **Classification** of the detected accident by the use of two separate CNN and ANN models.  
  – Google’s **Densenet-201** for primary feature extraction.  
  – A **fully connected multi layer neural network**.  

#### Step 1: Object Detection using YOLOv4  
YOLO is an algorithm that provides real-time object detection using neural networks. The popularity of this algorithm is due to its **accuracy and quickness**. It has been applied in a variety of ways to identify objects such as people, animals and vehicles. Various methods are used for object identification, including **Retina-Net, fast R-CNN, and Single-Shot MultiBox Detector (SSD)**. These methods have addressed the problems of data scarcity and modelling in object detection, however they **cannot find objects in a single algorithm run**. Due to its better performance over the aforementioned object identification approaches, the YOLO algorithm has grown in popularity.  
  
YOLO works in real-time depending on the hardware used to run it. It takes in an input image and produces an output bounding box which consists of the coordinates in two dimensional space with respect to an image. In our particular use-case, we made use of YOLOv4 which has better accuracy and efficiency when compared to it’s predecessors. We made use of the **pre-trained YOLOv4 model** and further **trained on 10,000 images of cars** with their bounding box annotated.  
  
![Working of YOLOv4](assets./yolo.png)  
<p align="center">YOLOv4 detecting vehicles involved in the accident</p>   

#### Step 2: Collision Detection  
After we detect the vehicles in the frame, we move onto the collision detection step. Our intention is to **localise the region where an accident might have happened**, instead of attempting to detect the accident on an entire frame. The algorithm designed for the same is based on the **Axis Aligned Bounding Box(AABB)**, where the edges of the box are parallel to the Cartesian coordinate axes. We take the bounding boxes of the detected vehicles and their coordinates as used by OpenCV where the origin of the image is located at the upper-left hand corner. We then take the horizontal and vertical distances between the centres of the two detected bounding boxes, and subtract the half widths and half heights of the boxes from them respectively to determine if the boxes overlap. If the resultant value is negative in both cases, we can confirm that the boxes overlap, and there might be an accident.  

To counter an irregularity in the object detection process where two vehicles on impact are detected as a single object as seen in the figure below, we check if the **resultant values are less than 5% of the half width and height**, to allow the algorithm to shortlist cases where the vehicles are about to collide. As this algorithm only involves checking ranges of coordinate values, it is computationally less intensive than other approaches such as Intersection over Union, and this also allows us to quickly eliminate objects that are far apart in the frame, allowing us to process situations with multiple objects in the frame quickly.  
  
![Collision Detection Algorithm](assets./coll.png)  
<p align="center">Axis Aligned Bounding Box Collision Detection Algorithm</p>  
  
#### Step 3: Feature Extraction using Densenet-201 and Classification  
After we detect a possible accident using the collision detection algorithm, we crop the region of the image where the collision was detected and is sent to a classifier that predicts the probability that an accident has occurred in that region. By doing so, we minimise cases where cars pass close by each other but do not necessarily collide.  

**DenseNet-201** is a Convolutional Neural Network that has 201 layers where each layer obtains inputs from all preceding layers and passes its own feature maps to the subsequent layers where it focuses on concatenating the outputs from the previous layers instead of using a summation. Since each layer receives feature maps from the preceding layers, the network can be thinner and more compact. This helps achieve higher computational and memory efficiency.   
  
![DenseNet-201](assets./dense.png)  
<p align="center">Working of Densenet-201</p>  
  
Feature extraction being performed by the Densenet-201 model produces a **feature vector of shape (1,1920)** which on flattening gives a vector of **(1920,)**. Each image is resized to **224x224x3 pixels** which is then resized to **(1,224,224,3)** which is the input format required by Densenet-201. 
  
![DenseNet-201 Architecture](assets./dense_arch.png)     
<p align="center">Densenet-201 Architecture</p>  
  
After the extraction of features, these features are then fed to an **Artificial Neural Network** which then handles the task of accident classification. The output of the Densenet-201 model produces a vector of length 1920 which basically contains the required features of the input image.This (1920,1) dimension vector is fed to a Neural Network with an input layer of 16 neurons, followed by two hidden layers of 32 and 16 neurons each and a final output layer.  
  
Between each layer, there exists a dropout layer to prevent over-fitting, a Rectified Linear Unit (ReLU) and a Sigmoid activation function between the last hidden layer and the output layer. Having a single output neuron would allow for the specification for minimising false positive cases. In our case we set the **threshold to be 0.82**, this causes all of the accidents with probability 0.82 to be classified as an accident.  

### System Block Diagram  
![Block Diagram](assets./system_block.png)  

### Dataset  
The dataset contains 5000 images divided into two classes: Accidents and Non-Accidents.   
  
The **Accident** class is made up of **2500 images of various types and angles of accidents**. This data was extracted from CCTV Video footage uploaded to Youtube along with Google image results. We experimented with simulated footage using Beam.NG, an extremely detailed and authentic vehicle simulation software. However, we felt that the simulated footage was **not photo-realistic enough** and did not complement the existing dataset well, so we chose to not use it. We also manually cleaned the Accident class, and removed images that did not belong to the class or was not good enough to be a part of the dataset.  
  
![Accident 1](assets./acc1.jpg)  
     
![Accident 2](assets./acc2.jpg) 
    
![Accident 3](assets./acc3.jpg)  
  
The **Non-Accident** class is also made up of **2500 images**, and mainly consists of various situations where vehicles are close to each other, and might appear to collide but are not. This class is crucial as it helps the model differentiate between cases where vehicles have actually collided and cases where the vehicles are close to each other but have not collided. This class ensures that the false positive alerts raised are kept in check.  
  
![Not Accident 1](assets./noacc1.jpg) 
    
![Not Accident 2](assets./noacc2.jpg) 
     
![Not Accident 3](assets./noacc3.jpg)  
  
### Testing  
For the end-to-end testing process, we utilized a **test video set of 10 videos**, captured in **varied conditions**. These videos were not included in the training dataset, to ensure the most accurate testing scenarios.  
  
The Deep Learning model’s performance was tested based on our dataset. The dataset was split into train, test and evaluation data at **60% for training, 20% for testing and and the remaining 20% for evaluation** of the models performance. This testing resulted in an **accuracy of 97%** of the deep learning models in classification of accident images vs non-accident images.  

The images below show a few test videos where the system was correctly able to identify the collision and predict the accident across different conditions.  
  
![Predicted Accident 1](assets./test1.png)  
  
![Predicted Accident 2](assets./test2.png)  
  
![Predicted Accident 3](assets./test3.png)  

After the testing process, our model was able to **correctly** identify accidents in **9 out of 10** accident videos, giving us an accuracy of **90%**. Another tool used for testing the performance of the model was Beam.NG, an accurate physics based vehicle simulator. We simulated accidents, and used the captured footage to test the model as seen in the figures below. 
  
![Simulated Accident 1](assets./sim1.png)  
  
![Simulated Accident 2](assets./sim2.png)  
  
To test for false positives, we used a **looped video** as seen in the figure below. These videos show vehicles in **close proximity** to each other, at different angles. Our model was able to process the entire video **without raising any accidents***, showcasing its ability to reject potential false positive results, improving the overall reliability of the system.  
  
![False Positive Test](assets./fp1.png)  

To test for the latency or the time taken for the accident to be detected and reported, testing was performed on a machine with **8 Gigabytes of Video Memory** and **16 Gigabytes Random Access Memory**. This testing setup resulted in near real-time results with an average of **45 frames per second**.  

### Experimentation  
Extensive experimentation was carried out when working with this particular 2 stage accident detection system. When approaching the problem of object detection, various models were experimented with to compare and contrast between their accuracy and efficiency. In terms of object detection as a whole, **Single Stage detectors** outperform all other methods of object detection and **YOLOv4 seems to outperform any other single stage detector. Within YOLO itself, there exist variations of the model for further fine tuning of accuracy and efficiency but the **base YOLOv4** seemed to have a good balance between both of the metrics and we proceeded with this instead.  
  
Collision Detection is a significant part of accident detection and we needed to ensure that the algorithm we chose would not lead to multiple false positives. As mentioned earlier, we made use of a variation of the **Axis Aligned Bounding Box (AABB)** method instead of the standard **Intersection over Union (IOU)** method. The reason for this is due to the relative position of the accident with respect to the CCTV camera footage. In the case where the accident is a distance away from the camera, the **IOU method fails to take into consideration the actual percentage of overlap** whereas the AABB method handles this effectively.  

In the second stage of the system, from the view point of feature extraction, various methodologies such as **Histogram of Gradients (HOG)** and **Canny edge detection**. Older methods such as edge detection seemed to provide average results due it the edge detection being dependent on the surroundings of the accident, although many features of a car crash isn’t brought to context by Canny edge detection, it does extract useful information from the image and provide reasonable accuracy. Other feature detection algorithms such as **Speeded Up Robust Features**, **Scale-Invariant feature transform** have been tested with similar images and have been found to perform poorly in comparison to CNNs. We make use of **F1 score** as a metric used for comparison. Accuracy is used when the True positives and true negatives are important whereas f1 score also takes into account the false positives and false negatives. In our use case, false negatives are to be minimised as every accident should be identified. As mentioned earlier, we make use of a CNN for feature extraction combined with an ANN for classification. Experimentation was done with various models such as **Resnet-50, Densenet, Inception-v3 and VGG16** all with a threshold probability score of **0.6**.  
  
When coming to the ANN that was used for classification, it consists of 3 hidden layers. The layers consist of 8, 32, and 16 neutrons respectively. In between each layer, there exists a dropout layer to prevent overfitting and a ReLU activation function as well. The final output layer consists of a **single output neuron** with a sigmoid activation function. The model was trained with a **binary crosentrpoy loss** and the **Adam optimizer** with a **learning rate of 0.001** for **30 epochs** and a **batch size of 512**.  

### Results  
We evaluated the data against 20% of the original dataset as evaluation data and the results are as shown in the table.  

| CNN Architecture | F1-Score (N) |
|------------------|--------------|
| Resnet-50        | 0.95         |
| Densenet-201     | 0.97         |
| Inception-v3     | 0.94         |
| VGG16            | 0.93         |
  
From the results we see that the Densenet-201 architecture performs significantly better than the other CNNs for feature extraction, in the case of the end to end system, we trained the model on all of the images from our dataset and tested it on videos of accidents.  
  
![Accuracy](assets./acc.png)  
<p align="center">Train vs Test Accuracy</p>  

![Loss](assets./loss.png)  
<p align="center">Train vs Test Loss</p>  
