"""Video input: uploaded/sample files, local webcams and RTSP/HTTP streams (OpenCV).

Usage::

    with VideoSource(SourceType.FILE, "/abs/path/clip.mp4") as src:
        for frame_index, t_seconds, frame in src.frames(stride=5):
            ...

A FILE source may also be an ``.m3u`` playlist (one clip per line, ``#`` lines ignored, paths relative to
the playlist's folder and confined to it). Its clips play back to back as one stream: frame indices and
video time continue across clips, and ``clip_index`` / ``clip_name`` say which clip is playing.

Resources are always released on exit, including on exceptions.
"""
from __future__ import annotations

import time
from collections.abc import Iterator
from pathlib import Path

import cv2
import numpy as np

from backend.app.core.enums import SourceType
from backend.app.core.validators import PLAYLIST_EXTENSIONS, mask_credentials

DEFAULT_FPS = 25.0
PLAYLIST_CLIP_EXTENSIONS = {".mp4", ".avi", ".mov", ".mkv", ".webm"}


class VideoSourceError(Exception):
    """Raised when a source cannot be opened or read. ``code`` is API-friendly."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def read_playlist(path: Path) -> list[Path]:
    """Clips listed in an ``.m3u`` playlist, resolved against (and confined to) the playlist's folder."""
    base = path.parent.resolve()
    clips: list[Path] = []
    for line in path.read_text(encoding="utf-8").splitlines():
        entry = line.strip()
        if not entry or entry.startswith("#"):
            continue
        clip = (base / entry).resolve()
        if base not in clip.parents:
            raise VideoSourceError("INVALID_VIDEO", f"playlist {path.name}: entry {entry!r} is outside its folder")
        if clip.suffix.lower() not in PLAYLIST_CLIP_EXTENSIONS:
            raise VideoSourceError("INVALID_VIDEO", f"playlist {path.name}: {entry!r} is not a supported video file")
        if not clip.is_file():
            raise VideoSourceError("SOURCE_NOT_FOUND", f"playlist {path.name}: clip not found: {entry}")
        clips.append(clip)
    if not clips:
        raise VideoSourceError("INVALID_VIDEO", f"playlist {path.name} lists no clips")
    return clips


class VideoSource:
    def __init__(
        self,
        source_type: SourceType,
        uri: str,
        *,
        open_timeout_ms: int = 5000,
        max_consecutive_read_failures: int = 25,
    ):
        self.source_type = SourceType(source_type)
        self.uri = uri
        self.open_timeout_ms = open_timeout_ms
        self.max_consecutive_read_failures = max_consecutive_read_failures
        self._cap: cv2.VideoCapture | None = None
        self.fps: float = DEFAULT_FPS
        self.frame_count: int | None = None
        self.width: int | None = None
        self.height: int | None = None
        self.clips: list[Path] | None = None   # set for a playlist
        self.clip_index = 0
        self._clip_start = 0                   # global index of the current clip's first frame
        self._time_offset = 0.0                # video time at which the current clip starts

    # ------------------------------------------------------------------
    @property
    def is_live(self) -> bool:
        return self.source_type in (SourceType.WEBCAM, SourceType.RTSP)

    @property
    def clip_name(self) -> str | None:
        """File name of the clip playing now (None for live sources)."""
        if self.source_type != SourceType.FILE:
            return None
        return self.clips[self.clip_index].name if self.clips else Path(self.uri).name

    @property
    def display_name(self) -> str:
        if self.source_type == SourceType.FILE:
            return Path(self.uri).name
        if self.source_type == SourceType.WEBCAM:
            return f"webcam:{self.uri}"
        return mask_credentials(self.uri)

    def open(self) -> "VideoSource":
        if self._cap is not None:
            return self
        if self.source_type == SourceType.FILE:
            path = Path(self.uri)
            if not path.is_file():
                raise VideoSourceError("SOURCE_NOT_FOUND", f"video file not found: {path.name}")
            if path.suffix.lower() in PLAYLIST_EXTENSIONS:
                self.clips = read_playlist(path)
                self._cap = self._open_file(self.clips[0])
                counts = [self._count_frames(c) for c in self.clips]
                self.frame_count = sum(counts) if all(counts) else None
                return self
            cap = cv2.VideoCapture(str(path))
        elif self.source_type == SourceType.WEBCAM:
            cap = cv2.VideoCapture(int(self.uri))
        else:
            cap = self._open_stream(self.uri)

        if cap is None or not cap.isOpened():
            if cap is not None:
                cap.release()
            if self.source_type == SourceType.FILE:
                raise VideoSourceError("INVALID_VIDEO", f"could not decode video file {self.display_name}")
            raise VideoSourceError("CAMERA_UNAVAILABLE", f"camera source {self.display_name} is unavailable")

        # Confirm at least one frame can actually be decoded.
        ok, frame = cap.read()
        if not ok or frame is None:
            cap.release()
            code = "INVALID_VIDEO" if self.source_type == SourceType.FILE else "CAMERA_UNAVAILABLE"
            raise VideoSourceError(code, f"no frames could be read from {self.display_name}")
        self.height, self.width = frame.shape[:2]
        if self.source_type == SourceType.FILE:
            cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
            count = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
            self.frame_count = count if count > 0 else None
        fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
        self.fps = fps if 1.0 <= fps <= 240.0 else DEFAULT_FPS
        self._first_frame = frame
        self._cap = cap
        return self

    def _open_file(self, path: Path) -> cv2.VideoCapture:
        """Open one clip of a playlist, check it decodes, rewind it and take its size and frame rate."""
        cap = cv2.VideoCapture(str(path))
        ok, frame = cap.read() if cap.isOpened() else (False, None)
        if not ok or frame is None:
            cap.release()
            raise VideoSourceError("INVALID_VIDEO", f"could not decode video file {path.name}")
        cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
        self.height, self.width = frame.shape[:2]
        fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
        self.fps = fps if 1.0 <= fps <= 240.0 else DEFAULT_FPS
        return cap

    @staticmethod
    def _count_frames(path: Path) -> int:
        cap = cv2.VideoCapture(str(path))
        try:
            return int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        finally:
            cap.release()

    def _next_clip(self, index: int) -> bool:
        """At the end of a playlist clip, open the next one (its first frame gets global ``index``)."""
        if not self.clips or self.clip_index + 1 >= len(self.clips):
            return False
        self._time_offset += (index - self._clip_start) / self.fps
        self._clip_start = index
        self.clip_index += 1
        self._cap.release()
        self._cap = self._open_file(self.clips[self.clip_index])
        return True

    def _open_stream(self, uri: str) -> cv2.VideoCapture:
        timeout_prop = getattr(cv2, "CAP_PROP_OPEN_TIMEOUT_MSEC", None)
        if timeout_prop is not None:
            try:
                return cv2.VideoCapture(uri, cv2.CAP_FFMPEG, [timeout_prop, self.open_timeout_ms])
            except (cv2.error, TypeError):
                pass
        return cv2.VideoCapture(uri)

    def release(self) -> None:
        if self._cap is not None:
            self._cap.release()
            self._cap = None

    def __enter__(self) -> "VideoSource":
        return self.open()

    def __exit__(self, *exc) -> None:
        self.release()

    # ------------------------------------------------------------------
    def frames(self, stride: int = 1, max_frames: int | None = None) -> Iterator[tuple[int, float, np.ndarray]]:
        """Yield ``(frame_index, seconds_since_start, frame_bgr)`` for every ``stride``-th frame.

        For files, skipped frames are only grabbed (not decoded), which is much cheaper.
        For live sources, the timestamp is wall-clock time since the stream was opened.
        """
        if self._cap is None:
            raise RuntimeError("VideoSource.open() must be called first")
        stride = max(1, int(stride))
        cap = self._cap
        started = time.monotonic()
        index = -1
        yielded = 0
        failures = 0
        while True:
            index += 1
            if max_frames is not None and index >= max_frames:
                return
            sample = index % stride == 0
            if self.is_live or sample:
                ok, frame = cap.read()
            else:
                ok, frame = cap.grab(), None
            if not ok:
                if not self.is_live:
                    if self._next_clip(index):  # playlist: carry on with the next clip
                        cap = self._cap
                        index -= 1
                        continue
                    return  # end of file
                failures += 1
                if failures >= self.max_consecutive_read_failures:
                    raise VideoSourceError("STREAM_LOST", f"stream {self.display_name} stopped delivering frames")
                time.sleep(0.05)
                index -= 1
                continue
            failures = 0
            if not sample or frame is None:
                continue
            t = (time.monotonic() - started) if self.is_live else self._time_offset + (index - self._clip_start) / self.fps
            yielded += 1
            yield index, round(t, 3), frame
