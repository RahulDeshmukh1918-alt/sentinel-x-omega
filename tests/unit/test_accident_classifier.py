"""Team accident classifier as the second stage for collision candidates.

The confirm/reject logic is tested with a stand-in scorer (no TensorFlow needed). Tests marked
``needs_model`` load the real model and skip when TensorFlow or the model files are not installed
(``pip install -r requirements-accident.txt`` and ``scripts/setup/fetch_accident_classifier.py``)."""
from pathlib import Path

import numpy as np
import pytest

from backend.app.ai.accident_classifier import (
    ORIGINAL_THRESHOLD, AccidentCropClassifier, ClassifierUnavailable, crop_region, load_classifier, to_model_input,
)
from backend.app.ai.detector import Detection, DemoHazardDetector, build_detector
from backend.app.core.config import DEFAULT_CLASS_MAP
from backend.app.core.enums import HazardType

ROOT = Path(__file__).resolve().parents[2]
ANN, DENSENET = ROOT / "ml/models/accident_ann.h5", ROOT / "ml/models/densenet201_notop.h5"


class FakeClassifier:
    threshold = 0.84

    def __init__(self, scores):
        self.scores, self.calls = list(scores), []

    def score(self, crops):
        self.calls.append([c.shape for c in crops])
        return [self.scores.pop(0) for _ in crops]


class FakeCollision:
    def __init__(self, boxes):
        self.boxes = boxes

    def detect(self, image):
        return [Detection(HazardType.ROAD_ACCIDENT, 0.9, b, "demo:collision_motion", is_demo=True) for b in self.boxes]


def _detector(classifier, boxes):
    det = DemoHazardDetector(classifier=classifier)
    det.collision = FakeCollision(boxes)
    return det


def test_candidates_below_threshold_are_dropped_and_kept_ones_take_the_model_score():
    clf = FakeClassifier([0.95, 0.30])  # scored largest box first
    img = np.zeros((300, 400, 3), dtype=np.uint8)
    out = _detector(clf, [(100, 100, 150, 140), (200, 50, 260, 90)]).detect(img)
    assert len(out) == 1
    assert out[0].confidence == 0.95 and out[0].raw_label == DemoHazardDetector.CONFIRMED_LABEL
    assert out[0].bbox == (200, 50, 260, 90) and out[0].is_demo
    # the original 50 px margin around the box (frame is the original 400x300 size)
    assert clf.calls == [[(140, 160, 3), (140, 150, 3)]]


def test_at_most_three_candidates_scored_and_stable_boxes_reuse_their_score():
    clf = FakeClassifier([0.9] * 6)
    boxes = [(0, 0, 40, 40), (50, 50, 80, 80), (100, 100, 120, 120), (200, 200, 210, 210)]
    det = _detector(clf, boxes)
    img = np.zeros((300, 400, 3), dtype=np.uint8)
    assert len(det.detect(img)) == 3 and len(clf.calls[0]) == 3   # smallest candidate not scored
    assert len(det.detect(img)) == 3 and len(clf.calls) == 1       # same boxes: cached scores, no model call
    for _ in range(DemoHazardDetector.REUSE_FRAMES + 1):
        det._frame += 1                                             # cache expires after a few sampled frames
    det.detect(img)
    assert len(clf.calls) == 2


def test_without_classifier_heuristic_candidates_pass_through():
    out = _detector(None, [(10, 10, 60, 50)]).detect(np.zeros((300, 400, 3), dtype=np.uint8))
    assert [d.raw_label for d in out] == ["demo:collision_motion"]


def test_classifier_is_shared_between_streams():
    clf = FakeClassifier([])
    shared = DemoHazardDetector(classifier=clf)
    a, b = shared.for_stream(), shared.for_stream()
    assert a.classifier is clf and b.classifier is clf and a.collision is not b.collision


def test_crop_margin_scales_with_frame_size_and_clips_to_the_image():
    img = np.zeros((600, 800, 3), dtype=np.uint8)  # twice the original 400x300 -> 100 px margin
    assert crop_region(img, (300, 300, 400, 400)).shape == (300, 300, 3)
    assert crop_region(img, (0, 0, 20, 20)).shape == (120, 120, 3)


def test_model_input_is_grayscale_224_in_three_channels():
    x = to_model_input(np.random.default_rng(1).integers(0, 255, (50, 80, 3), dtype=np.uint8))
    assert x.shape == (224, 224, 3) and x.dtype == np.float64
    assert np.array_equal(x[..., 0], x[..., 1]) and np.array_equal(x[..., 1], x[..., 2])


def test_off_and_missing_files_report_state_without_raising(tmp_path):
    clf, status = load_classifier("off", ANN, DENSENET, 0.84)
    assert clf is None and status.state == "OFF"
    clf, status = load_classifier("auto", tmp_path / "nope.h5", tmp_path / "nope2.h5", 0.84)
    assert clf is None and status.state == "UNAVAILABLE" and "fetch_accident_classifier" in status.message
    _, info = build_detector("demo", tmp_path / "x.pt", DEFAULT_CLASS_MAP, classifier_status=status)
    assert info.as_dict()["accident_classifier"]["state"] == "UNAVAILABLE"


# ---------------------------------------------------------------- real model (skips when not installed)
@pytest.fixture(scope="module")
def real_classifier():
    pytest.importorskip("tensorflow")
    if not (ANN.is_file() and DENSENET.is_file()):
        pytest.skip("accident classifier files not installed (scripts/setup/fetch_accident_classifier.py)")
    try:
        return AccidentCropClassifier(ANN, DENSENET, ORIGINAL_THRESHOLD)
    except ClassifierUnavailable as exc:  # pragma: no cover
        pytest.skip(str(exc))


def test_real_model_scores_are_in_range_and_deterministic(real_classifier):
    rng = np.random.default_rng(3)
    crops = [rng.integers(0, 255, (120, 160, 3), dtype=np.uint8), np.zeros((0, 0, 3), dtype=np.uint8)]
    first, second = real_classifier.score(crops), real_classifier.score(crops)
    assert 0.0 <= first[0] <= 1.0 and first[1] == 0.0  # empty crop is not sent to the model
    assert first == second


def test_real_model_rejects_the_synthetic_cartoon_crash(real_classifier, tmp_path, sample_dir):
    """The classifier was trained on real CCTV images; the computer-generated junction clip's crash
    scores below its threshold, so with the classifier active the synthetic clip gives no incident."""
    from backend.app.ai.video_source import VideoSource
    from backend.app.core.enums import SourceType
    from backend.app.services.pipeline import HazardPipeline, InMemoryIncidentSink, PipelineConfig, SourceContext
    from backend.app.services.response_service import ResponseRecommendationAgent
    from backend.app.services.risk_service import RiskAssessmentAgent, RiskConfig
    from scripts.setup.generate_accident_video import generate as generate_accident
    from tests.conftest import make_settings

    clip = generate_accident(tmp_path / "junction.mp4")
    s = make_settings(tmp_path, sample_dir)
    pipe = HazardPipeline(DemoHazardDetector(classifier=real_classifier), RiskAssessmentAgent(RiskConfig.from_settings(s)),
                          ResponseRecommendationAgent(), PipelineConfig.from_settings(s))
    sink = InMemoryIncidentSink()
    with VideoSource(SourceType.FILE, str(clip)) as src:
        pipe.run(src, sink, SourceContext(None, clip.name))
    assert sink.incidents == {}


def test_stream_can_opt_out_of_the_classifier():
    shared = DemoHazardDetector(classifier=FakeClassifier([]))
    assert shared.for_stream().confirms_collisions is True
    assert shared.for_stream(confirm_collisions=False).confirms_collisions is False
    assert DemoHazardDetector().for_stream().confirms_collisions is False  # not installed


def test_skip_camera_setting_parses_names(tmp_path, sample_dir):
    from tests.conftest import make_settings
    assert make_settings(tmp_path, sample_dir).accident_classifier_skip_camera_names == set()
    s = make_settings(tmp_path, sample_dir, accident_classifier_skip_cameras=" A , B ,")
    assert s.accident_classifier_skip_camera_names == {"A", "B"}


def test_classifier_skipped_only_for_listed_cameras_and_the_synthetic_clip(tmp_path, sample_dir):
    from tests.conftest import make_settings
    s = make_settings(tmp_path, sample_dir, accident_classifier_skip_cameras="Lab")
    assert s.confirms_collisions_for("Highway Junction", "FILE", "real_accidents.m3u") is True
    assert s.confirms_collisions_for("Highway Junction", "FILE", "synthetic_accident_demo.mp4") is False
    assert s.confirms_collisions_for("Lab", "WEBCAM", "0") is False
    assert s.confirms_collisions_for("Gate", "RTSP", "rtsp://cam/synthetic_accident_demo.mp4") is True
