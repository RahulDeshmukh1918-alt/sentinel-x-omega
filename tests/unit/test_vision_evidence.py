from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone

import cv2
import numpy as np

from backend.app.vision.evidence import ClipRecorder, EvidenceStore, incident_code


def _img(v=80):
    return np.full((90, 160, 3), v, np.uint8)


def test_structure_naming_and_metadata_disclaimer(tmp_path):
    store = EvidenceStore(tmp_path)
    when = datetime(2026, 3, 7, 12, 0, tzinfo=timezone.utc)
    paths = store.save(42, _img(), _img(200), {"incident_id": 42, "camera": {"name": "Gate"}}, when)
    assert paths["original"] == "2026/03/07/INC-00000042/original.jpg"
    assert paths["annotated"].endswith("annotated.jpg") and paths["metadata"].endswith("metadata.json")
    meta = json.loads((tmp_path / paths["metadata"]).read_text())
    assert meta["camera"]["name"] == "Gate" and "verified by a human" in meta["disclaimer"]
    assert cv2.imread(str(tmp_path / paths["annotated"])) is not None
    assert incident_code(7) == "INC-00000007"


def test_evidence_is_never_overwritten(tmp_path):
    store = EvidenceStore(tmp_path)
    when = datetime(2026, 3, 7, tzinfo=timezone.utc)
    first = store.save(1, _img(10), _img(10), {}, when)
    second = store.save(1, _img(250), _img(250), {}, when)
    assert first["original"] != second["original"] and second["original"].endswith("original_2.jpg")
    assert int(cv2.imread(str(tmp_path / first["original"]))[0, 0, 0]) < 50      # first file intact


def test_resolve_blocks_path_traversal(tmp_path):
    store = EvidenceStore(tmp_path / "inc")
    paths = store.save(1, _img(), _img(), {})
    (tmp_path / "secret.txt").write_text("x")
    assert store.resolve(paths["original"]) is not None
    assert store.resolve("../secret.txt") is None
    assert store.resolve("2026/../../secret.txt") is None
    assert store.resolve("does/not/exist.jpg") is None


def test_retention_purges_only_old_folders(tmp_path):
    store = EvidenceStore(tmp_path)
    now = datetime(2026, 6, 30, tzinfo=timezone.utc)
    old = store.save(1, _img(), _img(), {}, now - timedelta(days=40))
    new = store.save(2, _img(), _img(), {}, now - timedelta(days=2))
    assert store.purge_older_than(0, now) == 0           # 0 = keep forever
    assert store.purge_older_than(30, now) == 1
    assert store.resolve(old["original"]) is None and store.resolve(new["original"]) is not None


def test_clip_has_pre_and_post_event_frames_and_is_playable(tmp_path):
    rec = ClipRecorder(pre_s=1.0, post_s=1.0)
    done = []
    out = tmp_path / "clip.webm"
    for k in range(60):                      # 4 s at 15 fps
        t = k / 15
        rec.feed(t, _img(40 + k))
        if k == 30:                          # incident at t = 2.0 s
            rec.trigger(9, t, out, done.append)
    rec.flush()
    assert len(done) == 1 and done[0] is not None and done[0].is_file()
    cap = cv2.VideoCapture(str(done[0]))
    n = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
    cap.release()
    assert 28 <= n <= 33          # ~1 s before + ~1 s after at 15 fps (+ the trigger frame)


def test_clip_is_finalised_at_end_of_stream_even_if_post_roll_is_incomplete(tmp_path):
    rec = ClipRecorder(pre_s=1.0, post_s=10.0)
    got = []
    for k in range(20):
        rec.feed(k / 15, _img())
        if k == 15:
            rec.trigger(1, k / 15, tmp_path / "c.webm", got.append)
    assert got == []
    rec.flush()
    assert got and got[0] is not None
