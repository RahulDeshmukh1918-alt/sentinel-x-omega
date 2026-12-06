"""Run the real detection pipeline offline over video files and print one JSON line per video.

    python scripts/eval_videos.py path/to/video.mp4 path/to/folder_of_videos ...
    python scripts/eval_videos.py            # default: data/sample_videos/*.mp4

Uses the configured detector (see .env) and an in-memory incident sink: nothing is written to the
database or to data/evidence. Counts are raw pipeline output, not accuracy figures (no ground truth).
"""
from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
os.chdir(ROOT)  # settings resolve relative paths (.env, ml/models/...) from the repo root

from backend.app.ai.video_source import VideoSource  # noqa: E402
from backend.app.core.config import get_settings  # noqa: E402
from backend.app.core.enums import SourceType  # noqa: E402
from backend.app.services.detection_service import DetectorProvider  # noqa: E402
from backend.app.services.pipeline import (HazardPipeline, InMemoryIncidentSink, PipelineConfig,  # noqa: E402
                                           SourceContext)
from backend.app.services.response_service import ResponseRecommendationAgent  # noqa: E402
from backend.app.services.risk_service import RiskAssessmentAgent, RiskConfig  # noqa: E402

VIDEO_SUFFIXES = {".mp4", ".webm", ".avi", ".mov", ".mkv"}


def collect(args: list[str]) -> list[Path]:
    targets = [Path(a).expanduser() for a in args] or [ROOT / "data" / "sample_videos"]
    videos: list[Path] = []
    for t in targets:
        videos += sorted(p for p in t.iterdir() if p.suffix.lower() in VIDEO_SUFFIXES) if t.is_dir() else [t]
    return videos


def main(args: list[str]) -> int:
    s = get_settings()
    detector, info = DetectorProvider(s).get()
    if detector is None:
        print(f"no detector available: {info.message}", file=sys.stderr)
        return 1
    clf = info.accident_classifier
    print(f"detector: {info.status.value} {detector.name} | accident classifier: "
          f"{clf.state if clf else 'n/a'} (threshold {s.accident_classifier_threshold:g})", flush=True)

    for video in collect(args):
        t0 = time.time()
        sink = InMemoryIncidentSink()
        pipeline = HazardPipeline(detector, RiskAssessmentAgent(RiskConfig.from_settings(s)),
                                  ResponseRecommendationAgent(), PipelineConfig.from_settings(s))
        with VideoSource(SourceType.FILE, str(video)) as src:
            stats = pipeline.run(src, sink, SourceContext(camera_id=None, source_label=video.name))
        road = [i for i in sink.incidents.values() if i["hazard_type"] == "ROAD_ACCIDENT"]
        print(json.dumps({
            "video": str(video), "frames": stats.frames_processed, "raw_detections": stats.raw_detections,
            "road_accident_incidents": len(road),
            "peak_confidence": max((i["peak_confidence"] for i in road), default=None),
            "first_time_s": min((i["first_time_s"] for i in road), default=None),
            "other_hazards": sorted({i["hazard_type"] for i in sink.incidents.values()} - {"ROAD_ACCIDENT"}),
            "seconds": round(time.time() - t0, 1),
        }), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
