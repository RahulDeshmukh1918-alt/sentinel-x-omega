# tests/

The pytest suite. Configuration lives in `pytest.ini` at the repository root.

```bash
pytest                    # everything
pytest tests/unit         # pure logic, no database or server
pytest tests/integration  # database, services, REST API
pytest tests/system       # end-to-end pipeline, CLI demo, frontend assets
pytest -m "not slow"      # skip slow tests
```

| Folder | Covers |
|---|---|
| `unit/` | Detector, pre/post-processing, temporal validation, collision and hazard heuristics, accident classifier, risk and response rules, camera stream status, config, security, video sources |
| `integration/` | Database models, incident/alert services, operator workflow, REST API, detection API, demo cameras, live cameras (status, reconnect, analytics, events), HLS video (ffmpeg tests skip when ffmpeg is missing) |
| `system/` | Camera → detection → incident → alert → dashboard end to end; `scripts/run_demo.py`; files shipped in `frontend/` |

`conftest.py` holds the shared fixtures:

| Fixture | Provides |
|---|---|
| `sample_video` | A synthetic 10 s fire clip (generated once per session) |
| `settings` | Test settings pointing at a temporary directory |
| `db_engine`, `db_session` | A fresh temporary database |
| `create_user` | A factory that creates a user with a given role |
| `client` | A FastAPI `TestClient` for the app |
| `auth_headers` | Login headers for one user of each role |

Test plan and execution record: [docs/testing/testing.md](../docs/testing/testing.md).
