"""Download the YOLO weights for DETECTOR_MODE=vision (explicit setup step; the app never downloads models itself).

    pip install -r requirements-ml.txt
    python scripts/setup/fetch_vision_models.py             # -> ml/models/yolov8s.pt, fire_smoke_yolov8n.pt
    python scripts/setup/fetch_vision_models.py --only vehicles

Files are verified against known sha256 sums and are git-ignored (ml/models/*).

  yolov8s.pt             COCO-trained YOLOv8s from the Ultralytics assets release v8.3.0 (AGPL-3.0). Used for
                         car / motorcycle / bus / truck / bicycle.
  fire_smoke_yolov8n.pt  Community fine-tune on the D-Fire dataset (HuggingFace rabahdev/fire-smoke-yolov8n, AGPL-3.0,
                         self-reported mAP50-95 0.43). Classes: 0 smoke, 1 fire. NOT validated by this project on real
                         fire footage; treat its output as an observation for a human to check.

SECURITY: .pt files are pickles and can execute code when loaded. The hashes below are of files whose pickle opcodes
were inspected (only torch / ultralytics / OrderedDict globals). If you swap in other weights, inspect them first.
"""
from __future__ import annotations

import argparse
import hashlib
import sys
import tempfile
import urllib.request
from pathlib import Path

MODELS = Path(__file__).resolve().parents[2] / "ml" / "models"
FILES = {
    "vehicles": ("yolov8s.pt", "https://github.com/ultralytics/assets/releases/download/v8.3.0/yolov8s.pt",
                 "1f47a78bf100391c2a140b7ac73a1caae18c32779be7d310658112f7ac9aa78a"),
    "fire_smoke": ("fire_smoke_yolov8n.pt", "https://huggingface.co/rabahdev/fire-smoke-yolov8n/resolve/main/best.pt",
                   "b91633799ceb052c814b4f8b77a37efc9a40f002d528df97d74463585fa4f28f"),
}


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--only", choices=list(FILES))
    args = ap.parse_args()
    MODELS.mkdir(parents=True, exist_ok=True)
    rc = 0
    for key, (name, url, want) in FILES.items():
        if args.only and args.only != key:
            continue
        dest = MODELS / name
        if dest.is_file() and sha256(dest) == want:
            print(f"ok       {name} (already present, hash verified)")
            continue
        print(f"fetching {name} from {url}")
        with tempfile.NamedTemporaryFile(dir=MODELS, delete=False, suffix=".part") as tmp:
            tmp_path = Path(tmp.name)
        try:
            urllib.request.urlretrieve(url, tmp_path)
            got = sha256(tmp_path)
            if got != want:
                print(f"FAILED   {name}: sha256 {got} != expected {want}; not installed", file=sys.stderr)
                rc = 1
                continue
            tmp_path.replace(dest)
            print(f"ok       {name}")
        except Exception as exc:  # noqa: BLE001
            print(f"FAILED   {name}: {exc}", file=sys.stderr)
            rc = 1
        finally:
            tmp_path.unlink(missing_ok=True)
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
