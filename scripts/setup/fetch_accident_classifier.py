"""Download the team's road-accident classifier and the DenseNet-201 weights it needs (explicit setup step;
the application never downloads model files itself).

    pip install -r requirements-accident.txt
    python scripts/setup/fetch_accident_classifier.py            # -> ml/models/accident_ann.h5, densenet201_notop.h5
    python scripts/setup/fetch_accident_classifier.py --ann path/to/ANN_model.h5   # use a local copy instead

Both files are verified against known hashes. They are git-ignored (ml/models/*).
"""
from __future__ import annotations

import argparse
import hashlib
import shutil
import sys
import tempfile
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MODELS = ROOT / "ml" / "models"

FILES = {
    "accident_ann.h5": {
        "url": "https://raw.githubusercontent.com/iamreubengm/CCTVAccidentDetection/"
               "87991eb2f9b87aee4287d14b44d2f498a945abd4/back_end/server_code/classification_models/ANN_model.h5",
        "algo": "sha256", "hash": "307427c15b2367fe2ced538014be0add944b91afdeb1e009d6798389941ae256",
        "what": "team accident classifier (CCTVAccidentDetection @ 87991eb)",
    },
    "densenet201_notop.h5": {
        "url": "https://storage.googleapis.com/tensorflow/keras-applications/densenet/"
               "densenet201_weights_tf_dim_ordering_tf_kernels_notop.h5",
        "algo": "md5", "hash": "c13680b51ded0fb44dff2d8f86ac8bb1",  # the hash Keras itself checks
        "what": "DenseNet-201 ImageNet weights without the top layer (~75 MB)",
    },
}


def _digest(path: Path, algo: str) -> str:
    h = hashlib.new(algo)
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _install(name: str, spec: dict, source: Path | None) -> None:
    dest = MODELS / name
    if dest.is_file() and _digest(dest, spec["algo"]) == spec["hash"]:
        print(f"ok        {dest.relative_to(ROOT)} (already present, hash verified)")
        return
    with tempfile.TemporaryDirectory() as tmp:
        tmp_file = Path(tmp) / name
        if source is not None:
            shutil.copyfile(source, tmp_file)
        else:
            print(f"download  {spec['what']}")
            urllib.request.urlretrieve(spec["url"], tmp_file)  # noqa: S310 - fixed https URLs above
        got = _digest(tmp_file, spec["algo"])
        if got != spec["hash"]:
            raise SystemExit(f"{name}: {spec['algo']} mismatch (expected {spec['hash']}, got {got}); not installed")
        MODELS.mkdir(parents=True, exist_ok=True)
        shutil.move(str(tmp_file), dest)
    print(f"installed {dest.relative_to(ROOT)} ({spec['algo']} verified)")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--ann", type=Path, help="local copy of ANN_model.h5 instead of downloading it")
    args = ap.parse_args(argv)
    _install("accident_ann.h5", FILES["accident_ann.h5"], args.ann)
    _install("densenet201_notop.h5", FILES["densenet201_notop.h5"], None)
    print("done - restart the server; /detection/status shows accident_classifier.state = ACTIVE")
    return 0


if __name__ == "__main__":
    sys.exit(main())
