# ML workspace

| Folder | Purpose |
|---|---|
| `training/` | Dataset definition (`hazard_dataset.yaml`) and fine-tuning script |
| `evaluation/` | Evaluation script; measured results are written to `evaluation/results/` |
| `models/` | Model weights (git-ignored): a trained `hazard_yolo.pt` goes here, as do the accident classifier files below |
| `datasets/` | Local datasets (git-ignored; create it yourself) |

## Status

**No hazard model has been trained or evaluated yet.** The application therefore
runs in `DEMO_MODE` (colour heuristic, fire-like regions only) or reports
`MODEL_NOT_AVAILABLE`. No precision / recall / mAP / latency figures exist for
this project until `evaluate_model.py` has been run on a labelled test split.

| Metric | Value |
|---|---|
| Precision | not measured |
| Recall | not measured |
| mAP50 | not measured |
| mAP50-95 | not measured |
| Inference latency | not measured |

## Accident classifier (installed separately)

The team's road-accident classifier (from the earlier CCTVAccidentDetection project) is a second stage
that confirms collision candidates from the demo motion heuristic. It is a trained model, but it is
**not** the hazard model described above: it only scores road-accident candidates.

```bash
pip install -r requirements-accident.txt          # TensorFlow
python scripts/setup/fetch_accident_classifier.py # -> ml/models/accident_ann.h5, densenet201_notop.h5 (hash-verified)
```

With TensorFlow and both files present it is used automatically (`ACCIDENT_CLASSIFIER=auto`; set `off` to
disable). Scores of 0.84 or higher count as an accident (`ACCIDENT_CLASSIFIER_THRESHOLD`).
`GET /api/v1/detection/status` reports whether it is `ACTIVE`, `OFF` or `UNAVAILABLE`. Details: the
"Team accident classifier" section of the root README.

## Why a stock COCO model is not enough

COCO-pretrained YOLO models know 80 everyday classes (person, car, ...). None of
them is *fire*, *smoke*, *spark*, *accident* or *fall*. The detector verifies the
loaded model's class names against `MODEL_CLASS_MAP`; if nothing maps to a
supported hazard it refuses to run instead of producing meaningless detections.

## Steps to enable real detection

1. `pip install -r requirements-ml.txt`
2. Collect and label data in YOLO format (see `training/hazard_dataset.yaml`). Public
   fire/smoke datasets exist (e.g. D-Fire); check each dataset's licence before use.
3. `python ml/training/train_hazard_model.py --epochs 50 --device 0`
4. `python ml/evaluation/evaluate_model.py --weights <best.pt> --split test`
5. Copy the weights to `ml/models/hazard_yolo.pt`, set `DETECTOR_MODE=yolo` in `.env`, restart.
6. Re-tune `CONFIDENCE_THRESHOLDS` and the temporal parameters using the validation split.
