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
| `unit/` | Detector, pre/post-processing, temporal validation, collision and hazard heuristics, accident classifier, risk and response rules, config, security, video sources |
| `integration/` | Database models, incident/alert services, operator workflow, REST API, detection API, demo cameras |
| `system/` | Camera → detection → incident → alert → dashboard end to end; `scripts/run_demo.py`; files shipped in `frontend/` |

`conftest.py` holds the shared fixtures (temporary database, test client, users).
Test plan and execution record: [docs/testing/testing.md](../docs/testing/testing.md).
