"""Road-accident crop classifier from the team's CCTVAccidentDetection project.

Source: https://github.com/iamreubengm/CCTVAccidentDetection (commit 87991eb,
``back_end/server_code/classification_models/ANN_model.h5``). In that project a region where
two vehicles overlap is cropped, turned into DenseNet-201 (ImageNet) features and scored by a small
dense network trained on accident / non-accident images; a score >= 0.84 means "accident".

Here it is the *second stage* for road accidents: the motion heuristic proposes a collision region,
this model must confirm it. The preprocessing reproduces the original code exactly:

    crop (union box + margin) -> grayscale -> 224x224 -> 3 identical channels
    -> densenet.preprocess_input -> DenseNet-201 global average pool (1920) -> ANN -> score

The score is the model's output, not a calibrated probability, and the original project's accuracy
figures were measured on its own data, not in this pipeline. Model files are local only (see
``scripts/setup/fetch_accident_classifier.py``); nothing is downloaded at runtime.
"""
from __future__ import annotations

import os
import threading
import warnings
from dataclasses import dataclass
from pathlib import Path

import cv2
import numpy as np

SOURCE = "github.com/iamreubengm/CCTVAccidentDetection@87991eb ANN_model.h5"
ORIGINAL_THRESHOLD = 0.84         # value used by the original server code
ORIGINAL_FRAME = (400, 300)       # the original crops came from frames resized to 400x300 ...
ORIGINAL_MARGIN = 50              # ... with a 50 px margin around the two vehicle boxes


class ClassifierUnavailable(RuntimeError):
    """TensorFlow or a model file is missing; the reason is in the message."""


@dataclass(frozen=True)
class ClassifierStatus:
    state: str            # ACTIVE | OFF | UNAVAILABLE
    threshold: float
    message: str
    source: str = SOURCE

    def as_dict(self) -> dict:
        return {"state": self.state, "threshold": self.threshold, "message": self.message, "source": self.source}


def crop_region(image: np.ndarray, box: tuple[float, float, float, float]) -> np.ndarray:
    """Crop ``box`` with the original 50 px margin, scaled from a 400x300 frame to this frame size."""
    h, w = image.shape[:2]
    mx = int(round(ORIGINAL_MARGIN * w / ORIGINAL_FRAME[0]))
    my = int(round(ORIGINAL_MARGIN * h / ORIGINAL_FRAME[1]))
    x1, y1, x2, y2 = box
    return image[max(0, int(y1) - my):min(h, int(y2) + my), max(0, int(x1) - mx):min(w, int(x2) + mx)]


def to_model_input(crop_bgr: np.ndarray) -> np.ndarray:
    """Grayscale, 224x224, three identical channels, float64 — as in the original ``extract_features``
    (``densenet.preprocess_input`` is applied in ``AccidentCropClassifier.score``)."""
    gray = cv2.resize(cv2.cvtColor(crop_bgr, cv2.COLOR_BGR2GRAY), (224, 224))
    return np.stack([gray, gray, gray], axis=-1).astype("float64")


class AccidentCropClassifier:
    """DenseNet-201 features + the team's dense classifier. Thread-safe; load once, share between jobs."""

    def __init__(self, ann_path: Path, densenet_path: Path, threshold: float = ORIGINAL_THRESHOLD):
        ann_path, densenet_path = Path(ann_path), Path(densenet_path)
        for p, what in ((ann_path, "accident classifier"), (densenet_path, "DenseNet-201 weights")):
            if not p.is_file():
                raise ClassifierUnavailable(f"{what} not found at '{p.name}'; run scripts/setup/fetch_accident_classifier.py")
        os.environ.setdefault("TF_CPP_MIN_LOG_LEVEL", "2")
        try:  # heavy, optional dependency (requirements-accident.txt)
            import tensorflow as tf
            from tensorflow.keras.applications.densenet import DenseNet201, preprocess_input
        except ImportError as exc:
            raise ClassifierUnavailable("tensorflow is not installed (pip install -r requirements-accident.txt)") from exc
        try:   # the classifier is a small CPU workload; keeping TensorFlow off the GPU leaves it to the PyTorch YOLO models
            tf.config.set_visible_devices([], "GPU")
        except (RuntimeError, ValueError):
            pass    # devices were already initialised by something else in this process: nothing to do
        self._tf = tf
        self._preprocess = preprocess_input
        self._features = DenseNet201(weights=str(densenet_path), include_top=False, pooling="avg")
        with warnings.catch_warnings():
            # The saved classifier declares its first Dense layer with the legacy `input_shape` argument;
            # Keras warns about that while deserialising. The file is third-party, so silence it only here.
            warnings.filterwarnings("ignore", message="Do not pass an `input_shape`", category=UserWarning)
            self._ann = tf.keras.models.load_model(str(ann_path), compile=False)
        if tuple(self._ann.input_shape[1:]) != (1920,) or tuple(self._ann.output_shape[1:]) != (1,):
            raise ClassifierUnavailable(f"unexpected classifier shape {self._ann.input_shape} -> {self._ann.output_shape}")
        self.threshold = float(threshold)
        self._lock = threading.Lock()

    def score(self, crops: list[np.ndarray]) -> list[float]:
        """Accident score for each BGR crop (empty crops score 0)."""
        valid = [i for i, c in enumerate(crops) if c.size and min(c.shape[:2]) >= 8]
        out = [0.0] * len(crops)
        if not valid:
            return out
        batch = self._preprocess(np.stack([to_model_input(crops[i]) for i in valid]))
        with self._lock:
            feats = self._features(batch, training=False)
            scores = np.asarray(self._ann(feats, training=False)).reshape(-1)
        for i, s in zip(valid, scores, strict=True):
            out[i] = float(s)
        return out


def load_classifier(mode: str, ann_path: Path, densenet_path: Path,
                    threshold: float) -> tuple[AccidentCropClassifier | None, ClassifierStatus]:
    """``mode`` is ``auto`` (use it if TensorFlow and both files are present) or ``off``."""
    if mode == "off":
        return None, ClassifierStatus(
            "OFF", threshold, "ACCIDENT_CLASSIFIER=off: road-accident candidates are not confirmed by a model")
    try:
        clf = AccidentCropClassifier(ann_path, densenet_path, threshold)
    except ClassifierUnavailable as exc:
        return None, ClassifierStatus("UNAVAILABLE", threshold, str(exc))
    return clf, ClassifierStatus("ACTIVE", threshold,
                                 f"road-accident candidates are confirmed by the team classifier (score >= {threshold:g})")
