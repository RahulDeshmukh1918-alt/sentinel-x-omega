#!/usr/bin/env bash
# Start SENTINEL-X OMEGA with the computer-vision engine on http://localhost:8010
# (YOLO + ByteTrack vehicles, rule-based accident candidates, YOLO fire/smoke). Overrides only this process;
# your .env is not modified. Run scripts/setup/fetch_vision_models.py first.
set -euo pipefail
cd "$(dirname "$0")/.."
export DETECTOR_MODE="${DETECTOR_MODE:-vision}"
exec .venv/bin/python -m uvicorn backend.app.main:app --host "${HOST:-127.0.0.1}" --port "${PORT:-8010}"
