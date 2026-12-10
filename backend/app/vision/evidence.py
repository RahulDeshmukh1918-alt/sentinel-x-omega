"""Evidence on disk: data/incidents/YYYY/MM/DD/INC-XXXXXXXX/{original.jpg, annotated.jpg, metadata.json, clip.webm}.

Local files only. Existing evidence is never overwritten: a name that is taken gets a numeric suffix. Metadata never
contains stream URLs or credentials. Clips are VP8/WebM so every browser can play them (no external encoder needed).
"""
from __future__ import annotations

import json
import logging
import os
import threading
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path

import cv2
import numpy as np

logger = logging.getLogger(__name__)

DISCLAIMER = ("AI-generated observation. It must be verified by a human operator; it is not confirmed fact and "
              "no emergency service has been contacted.")


def incident_code(incident_id: int) -> str:
    return f"INC-{incident_id:08d}"


def _unique(path: Path) -> Path:
    if not path.exists():
        return path
    for n in range(2, 1000):
        cand = path.with_name(f"{path.stem}_{n}{path.suffix}")
        if not cand.exists():
            return cand
    raise FileExistsError(path)


class EvidenceStore:
    def __init__(self, root: Path):
        self.root = Path(root)

    def folder_for(self, incident_id: int, when: datetime | None = None) -> Path:
        when = when or datetime.now(timezone.utc)
        return self.root / f"{when:%Y}" / f"{when:%m}" / f"{when:%d}" / incident_code(incident_id)

    def save(self, incident_id: int, original: np.ndarray, annotated: np.ndarray, metadata: dict,
             when: datetime | None = None) -> dict[str, str]:
        """Write the three files; returns their paths relative to the store root."""
        folder = self.folder_for(incident_id, when)
        folder.mkdir(parents=True, exist_ok=True)
        out: dict[str, str] = {}
        for key, name, img in (("original", "original.jpg", original), ("annotated", "annotated.jpg", annotated)):
            target = _unique(folder / name)
            if not cv2.imwrite(str(target), img, [cv2.IMWRITE_JPEG_QUALITY, 92]):
                raise OSError(f"could not write {target.name}")
            out[key] = target.relative_to(self.root).as_posix()
        meta_path = _unique(folder / "metadata.json")
        meta_path.write_text(json.dumps({**metadata, "disclaimer": DISCLAIMER}, indent=2, default=str), encoding="utf-8")
        out["metadata"] = meta_path.relative_to(self.root).as_posix()
        return out

    def clip_path(self, incident_id: int, when: datetime | None = None) -> Path:
        folder = self.folder_for(incident_id, when)
        folder.mkdir(parents=True, exist_ok=True)
        return _unique(folder / "clip.webm")

    def resolve(self, relative: str) -> Path | None:
        """Absolute path of a stored relative path, or None if it would leave the store (path traversal guard)."""
        p = (self.root / relative).resolve()
        try:
            p.relative_to(self.root.resolve())
        except ValueError:
            return None
        return p if p.is_file() else None

    def purge_older_than(self, days: int, now: datetime | None = None) -> int:
        """Delete incident folders older than ``days`` (by their date folder). Returns the number removed."""
        if days <= 0 or not self.root.is_dir():
            return 0
        cutoff = (now or datetime.now(timezone.utc)) - timedelta(days=days)
        removed = 0
        for inc in self.root.glob("*/*/*/INC-*"):
            try:
                day = datetime(int(inc.parent.parent.parent.name), int(inc.parent.parent.name), int(inc.parent.name),
                               tzinfo=timezone.utc)
            except ValueError:
                continue
            if day < cutoff.replace(hour=0, minute=0, second=0, microsecond=0):
                for f in inc.iterdir():
                    f.unlink(missing_ok=True)
                inc.rmdir()
                removed += 1
        return removed


@dataclass
class _Pending:
    incident_id: int
    until_t: float
    frames: list = field(default_factory=list)       # (t, jpeg bytes)
    path: Path | None = None
    on_done: Callable[[Path | None], None] | None = None


class ClipRecorder:
    """Ring buffer of recent annotated frames (JPEG-compressed) that is turned into a clip around an incident:
    ``pre_s`` seconds before the trigger plus ``post_s`` seconds after it."""

    MAX_WIDTH = 640

    def __init__(self, pre_s: float, post_s: float):
        self.pre_s, self.post_s = pre_s, post_s
        self._buf: deque = deque()
        self._pending: list[_Pending] = []
        self._lock = threading.Lock()

    def _encode(self, frame: np.ndarray) -> bytes:
        h, w = frame.shape[:2]
        if w > self.MAX_WIDTH:
            frame = cv2.resize(frame, (self.MAX_WIDTH, int(h * self.MAX_WIDTH / w)), interpolation=cv2.INTER_AREA)
        ok, buf = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, 72])
        return buf.tobytes() if ok else b""

    def feed(self, t: float, annotated: np.ndarray) -> None:
        jpg = self._encode(annotated)
        if not jpg:
            return
        finished: list[_Pending] = []
        with self._lock:
            self._buf.append((t, jpg))
            while self._buf and t - self._buf[0][0] > self.pre_s:
                self._buf.popleft()
            for p in self._pending:
                p.frames.append((t, jpg))
                if t >= p.until_t:
                    finished.append(p)
            self._pending = [p for p in self._pending if p not in finished]
        for p in finished:
            self._write(p)

    def trigger(self, incident_id: int, t: float, path: Path, on_done: Callable[[Path | None], None]) -> None:
        with self._lock:
            self._pending.append(_Pending(incident_id, t + self.post_s, list(self._buf), path, on_done))

    def flush(self) -> None:
        """End of stream: write whatever has been collected for pending clips."""
        with self._lock:
            pending, self._pending = self._pending, []
        for p in pending:
            self._write(p)

    def _write(self, p: _Pending) -> None:
        path: Path | None = None
        try:
            if len(p.frames) >= 2:
                path = self.write_clip(p.frames, p.path)
        except Exception:
            logger.exception("could not write the clip for incident %s", p.incident_id)
        if p.on_done is not None:
            try:
                p.on_done(path)
            except Exception:
                logger.exception("clip callback failed for incident %s", p.incident_id)

    @staticmethod
    def write_clip(frames: list[tuple[float, bytes]], path: Path) -> Path | None:
        imgs = [cv2.imdecode(np.frombuffer(j, np.uint8), cv2.IMREAD_COLOR) for _, j in frames]
        imgs = [i for i in imgs if i is not None]
        if len(imgs) < 2:
            return None
        span = frames[-1][0] - frames[0][0]
        fps = max(2.0, min(30.0, (len(imgs) - 1) / span)) if span > 0 else 10.0
        h, w = imgs[0].shape[:2]
        for fourcc, suffix in (("VP80", ".webm"), ("mp4v", ".mp4")):
            target = path if path.suffix == suffix else path.with_suffix(suffix)
            writer = cv2.VideoWriter(str(target), cv2.VideoWriter_fourcc(*fourcc), fps, (w, h))
            if not writer.isOpened():
                writer.release()
                continue
            for im in imgs:
                writer.write(im if im.shape[:2] == (h, w) else cv2.resize(im, (w, h)))
            writer.release()
            if target.is_file() and target.stat().st_size > 0:
                return target
        return None
