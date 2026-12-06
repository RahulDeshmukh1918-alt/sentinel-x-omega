"""Seed the seven-camera smart-city demo (no fake incidents are inserted).

    python scripts/setup/seed_demo.py

Creates, only where missing (safe to re-run, never duplicates):
  * seven demo locations in Pune and cameras CAM-001 ... CAM-007, each playing a prerecorded or synthetic clip
    for its scenario: fire (CAM-001, CAM-005), smoke (CAM-002, CAM-007), road accident (CAM-003, CAM-006:
    the team's real CCTV clips when fetch_real_clips.py has installed them, else a synthetic crash) and
    electrical hazard (CAM-004). The cameras are demonstration placements, not real CCTV installations.
  * the synthetic clips under data/sample_videos/ (git-ignored, generated on first use).

Incidents only appear after detection runs (dashboard -> "Start Multi-Hazard Demo", or Live monitoring).
Cameras created by older versions of this script (Demo Feed - Synthetic, Highway Junction, Lab Webcam) are
left alone if they already exist; delete them on the Cameras page if you do not want them.
"""
from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from backend.app.core.config import get_settings  # noqa: E402
from backend.app.database.connection import get_session_factory, init_db  # noqa: E402
from backend.app.services import demo_service  # noqa: E402


def main() -> int:
    settings = get_settings()
    assets = demo_service.ensure_assets(settings)
    for name in assets["generated"]:
        print(f"generated {name}")
    if not assets["real_accident_clips"]:
        print("note: the team's real accident clips are not installed (python scripts/setup/fetch_real_clips.py); "
              "CAM-003 and CAM-006 use the synthetic crash clip, which the accident classifier rejects")
    init_db()
    with get_session_factory()() as session:
        for cam in demo_service.seed_cameras(session, settings):
            print(f"camera: {cam.code} {cam.name} ({cam.scenario}, {cam.source_uri})")
    print("done - start the server and open http://localhost:8000")
    return 0


if __name__ == "__main__":
    sys.exit(main())
