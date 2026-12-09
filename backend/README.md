# backend/

The FastAPI application: REST API, detection pipeline, risk/response/alert agents and the database layer.
It also serves the dashboard in `frontend/` at http://localhost:8000/ (use `--port` if that port is taken).
HLS camera video needs `ffmpeg` (`FFMPEG_PATH`, or `pip install -r ../requirements-hls.txt`).

```bash
uvicorn backend.app.main:app --reload      # run from the repository root
```

## Layout

| Path | Purpose |
|---|---|
| `app/main.py` | App factory, error envelope, static dashboard mount |
| `app/api/deps.py` | Auth, role checks and pagination dependencies |
| `app/api/v1/` | Endpoints: `health`, `auth`, `cameras` (+locations, HLS stream), `detection`, `incidents`, `alerts`, `analytics`, `events` (WebSocket), `dashboard`, `demo`, `system` |
| `app/core/` | `config` (settings from `.env`), `enums`, `errors`, `labels`, `logging`, `security` (bcrypt + JWT), `validators` |
| `app/models/` | SQLAlchemy models, one file per table (camera, location, detection, incident, alert, response_action, user, system_log) |
| `app/schemas/` | Pydantic request/response models |
| `app/database/connection.py` | Engine, session factory and `init_db()` |
| `app/ai/` | Detection Agent: `video_source` (files, webcams, RTSP) → `preprocessor` → `detector` → `postprocessor` (confidence + temporal validation); `accident_classifier` (optional second stage) |
| `app/services/` | `pipeline` (DB-free orchestrator), `incident_workflow` (DB sink), `detection_service` (background jobs), `risk_service`, `response_service`, `incident_service`, `alert_service`, `audit_service`, `demo_service`, `camera_status` (LIVE/DEMO/OFFLINE/PROCESSING/ERROR), `events` (in-process real-time hub), `hls` (ffmpeg HLS video for RTSP cameras) |

## Pipeline

```
frames → preprocess → detector → confidence filter → temporal validation
       → risk score → incident (de-duplicated) → response recommendations → alert → audit log
```

## Configuration

All settings come from environment variables / `.env` (see `.env.example` and `app/core/config.py`).
Full API reference: [docs/api/api.md](../docs/api/api.md). Database schema: [docs/database/schema.md](../docs/database/schema.md).
