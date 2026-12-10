"""Real-model / real-video tests. They load the actual YOLO weights and decode real clips, so they are skipped (never
faked) when the weights or footage are not present. Run with:  pytest tests/vision -m vision"""
from __future__ import annotations

from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
VEHICLE = ROOT / "ml/models/yolov8s.pt"
FIRE = ROOT / "ml/models/fire_smoke_yolov8n.pt"
CLIPS = ROOT / "data/sample_videos"


def pytest_collection_modifyitems(items):
    for it in items:
        if "tests/vision" in str(it.fspath).replace("\\", "/"):
            it.add_marker(pytest.mark.vision)
            it.add_marker(pytest.mark.slow)


@pytest.fixture(scope="session")
def engine_factory():
    pytest.importorskip("ultralytics")
    if not VEHICLE.is_file():
        pytest.skip(f"vehicle weights missing: {VEHICLE} (run scripts/setup/fetch_vision_models.py)")
    from backend.app.core.config import load_settings
    from backend.app.vision.engine import VisionEngine
    from backend.app.vision.models import VisionModels

    settings = load_settings(env={"VISION_VEHICLE_WEIGHTS": str(VEHICLE), "VISION_FIRE_SMOKE_WEIGHTS": str(FIRE),
                                  "VISION_DEVICE": "auto"}, dotenv_path=ROOT / "no.env")
    models = VisionModels(settings)
    return lambda: VisionEngine(models, settings)


def need_clip(name: str) -> Path:
    p = CLIPS / name
    if not p.is_file():
        pytest.skip(f"clip missing: {p}")
    return p


def run_clip(make_engine, path: Path, stride: int = 2, max_frames: int = 400):
    import cv2

    eng, cap, out = make_engine(), cv2.VideoCapture(str(path)), []
    fps = cap.get(cv2.CAP_PROP_FPS) or 25.0
    i = 0
    while i < max_frames:
        ok, frame = cap.read()
        if not ok:
            break
        if i % stride == 0:
            out.append(eng.process(frame, i / fps, i))
        i += 1
    cap.release()
    return out
