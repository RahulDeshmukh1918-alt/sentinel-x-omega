"""HLS video for real cameras.

Browsers cannot play RTSP, so for an RTSP camera the backend runs one ``ffmpeg`` process that reads the stream and
writes a short rolling HLS playlist (H.264, no audio) into ``data/hls/<camera id>/``; the dashboard plays it with
hls.js. Streams start on request and stop by themselves when nobody has fetched the playlist for
``HLS_IDLE_SECONDS``. Prerecorded demo clips do not use this (they play directly) and USB webcams are not supported
(the device is already held by the detector and cannot be opened twice).

Honesty/safety notes: a stream is "ready" only once ffmpeg has really written a playlist with segments; the
source URL (which may hold credentials) is passed to ffmpeg on its command line, so it is visible to other local
users of the machine in the process list, and it is masked in anything logged or returned.
"""
from __future__ import annotations

import logging
import os
import re
import shutil
import subprocess
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path

from backend.app.core.config import Settings
from backend.app.core.validators import mask_credentials

logger = logging.getLogger(__name__)

SAFE_NAME = re.compile(r"^[A-Za-z0-9_-]{1,64}\.(m3u8|ts)$")
PLAYLIST = "index.m3u8"


def find_ffmpeg(settings: Settings) -> str | None:
    """The ffmpeg executable to use, or None when there is none."""
    if settings.ffmpeg_path:
        return settings.ffmpeg_path if Path(settings.ffmpeg_path).is_file() else None
    found = shutil.which("ffmpeg")
    if found:
        return found
    try:  # optional bundled binary
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return None


def build_command(ffmpeg: str, source: str, out_dir: Path, segment_seconds: int) -> list[str]:
    """ffmpeg arguments: re-encode to browser-safe H.264 and keep a rolling 6-segment live playlist."""
    return [
        ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin",
        *(["-rtsp_transport", "tcp"] if source.lower().startswith(("rtsp://", "rtsps://")) else []),
        "-i", source, "-an",
        "-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency", "-pix_fmt", "yuv420p",
        "-g", str(segment_seconds * 25), "-sc_threshold", "0",
        "-f", "hls", "-hls_time", str(segment_seconds), "-hls_list_size", "6",
        "-hls_flags", "delete_segments+omit_endlist+independent_segments",
        "-hls_segment_filename", str(out_dir / "seg_%05d.ts"), str(out_dir / PLAYLIST),
    ]


@dataclass
class HlsStream:
    camera_id: int
    proc: subprocess.Popen
    out_dir: Path
    mask: str                       # the source URL as it may be shown
    started_at: float = field(default_factory=time.monotonic)
    last_request: float = field(default_factory=time.monotonic)
    error: str | None = None

    @property
    def running(self) -> bool:
        return self.proc.poll() is None

    @property
    def ready(self) -> bool:
        playlist = self.out_dir / PLAYLIST
        try:
            return self.running and playlist.is_file() and "#EXTINF" in playlist.read_text()
        except OSError:
            return False


class HlsManager:
    def __init__(self, settings: Settings):
        self.settings = settings
        self._streams: dict[int, HlsStream] = {}
        self._lock = threading.Lock()
        self._reaper: threading.Thread | None = None
        self._stop = threading.Event()

    # ------------------------------------------------------------------ queries
    def available(self) -> bool:
        return find_ffmpeg(self.settings) is not None

    def get(self, camera_id: int) -> HlsStream | None:
        with self._lock:
            s = self._streams.get(camera_id)
        if s is not None and not s.running:
            self._finish(camera_id, s)
            return self._streams.get(camera_id)
        return s

    def status(self, camera_id: int) -> dict:
        s = self.get(camera_id)
        if s is None:
            return {"active": False, "ready": False, "error": None}
        return {"active": s.running, "ready": s.ready, "error": s.error}

    # ------------------------------------------------------------------ control
    def start(self, camera_id: int, source: str) -> HlsStream:
        """Start (or return the running) stream. Raises RuntimeError with a user-safe message."""
        ffmpeg = find_ffmpeg(self.settings)
        if ffmpeg is None:
            raise RuntimeError("ffmpeg was not found: install it, set FFMPEG_PATH, or pip install -r requirements-hls.txt")
        with self._lock:
            existing = self._streams.get(camera_id)
            if existing is not None and existing.running:
                existing.last_request = time.monotonic()
                return existing
            if sum(1 for s in self._streams.values() if s.running) >= self.settings.hls_max_streams:
                raise RuntimeError(f"at most {self.settings.hls_max_streams} HLS streams can run at once")
            out_dir = self.settings.hls_path / str(camera_id)
            shutil.rmtree(out_dir, ignore_errors=True)
            out_dir.mkdir(parents=True, exist_ok=True)
            proc = subprocess.Popen(build_command(ffmpeg, source, out_dir, self.settings.hls_segment_seconds),
                                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                                    start_new_session=True)
            stream = HlsStream(camera_id, proc, out_dir, mask_credentials(source))
            self._streams[camera_id] = stream
            self._ensure_reaper()
        logger.info("HLS stream started for camera %s (%s)", camera_id, stream.mask)
        return stream

    def touch(self, camera_id: int) -> None:
        s = self._streams.get(camera_id)
        if s is not None:
            s.last_request = time.monotonic()

    def stop(self, camera_id: int) -> None:
        with self._lock:
            s = self._streams.pop(camera_id, None)
        if s is not None:
            self._kill(s)

    def stop_all(self) -> None:
        self._stop.set()
        for cid in list(self._streams):
            self.stop(cid)

    # ------------------------------------------------------------------ internals
    def _finish(self, camera_id: int, s: HlsStream) -> None:
        """ffmpeg exited by itself (source lost, bad URL): keep the reason (masked) for the dashboard."""
        try:
            err = (s.proc.stderr.read() or b"").decode("utf-8", "replace") if s.proc.stderr else ""
        except Exception:
            err = ""
        s.error = _clean_error(err, s.mask) or f"ffmpeg exited with code {s.proc.returncode}"
        logger.warning("HLS stream for camera %s ended: %s", camera_id, s.error)

    @staticmethod
    def _kill(s: HlsStream) -> None:
        if s.proc.poll() is None:
            s.proc.terminate()
            try:
                s.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                s.proc.kill()
        shutil.rmtree(s.out_dir, ignore_errors=True)

    def _ensure_reaper(self) -> None:
        if self._reaper is None or not self._reaper.is_alive():
            self._reaper = threading.Thread(target=self._reap, name="hls-reaper", daemon=True)
            self._reaper.start()

    def _reap(self) -> None:
        while not self._stop.wait(5):
            now = time.monotonic()
            for cid, s in list(self._streams.items()):
                if now - s.last_request > self.settings.hls_idle_seconds:
                    logger.info("HLS stream for camera %s idle, stopping", cid)
                    self.stop(cid)


def _clean_error(text: str, masked: str) -> str:
    """Last line of ffmpeg's error output with any URL credentials removed."""
    line = next((ln for ln in reversed(text.strip().splitlines()) if ln.strip()), "")
    line = re.sub(r"(\w+://)[^/\s@]+@", r"\1***@", line)
    return line[:240]
