"""HLS video for real cameras. The ffmpeg-backed tests are skipped when no ffmpeg binary is available."""
from __future__ import annotations

import time
from types import SimpleNamespace

import pytest

from backend.app.services import hls as hls_module
from tests.conftest import build_client, login, make_settings

API = "/api/v1"
needs_ffmpeg = pytest.mark.skipif(hls_module.find_ffmpeg(SimpleNamespace(ffmpeg_path="")) is None,
                                  reason="ffmpeg is not installed")


@pytest.fixture
def looping_input(monkeypatch):
    """Make ffmpeg read the (short) test clip as an endless real-time source, like a camera."""
    original = hls_module.build_command

    def patched(ffmpeg, source, out_dir, seconds):
        cmd = original(ffmpeg, source, out_dir, seconds)
        i = cmd.index("-i")
        return cmd[:i] + ["-re", "-stream_loop", "-1"] + cmd[i:]
    monkeypatch.setattr(hls_module, "build_command", patched)


def _rtsp_camera(client, admin, uri, name="Gate RTSP"):
    return client.post(f"{API}/cameras", headers=admin, json={"name": name, "source_type": "RTSP", "source_uri": uri}).json()


def test_stream_requires_ffmpeg_and_an_rtsp_camera(client, auth_headers, sample_video, monkeypatch):
    admin = auth_headers["ADMIN"]
    clip = client.post(f"{API}/cameras", headers=admin, json={"name": "Clip", "source_type": "FILE",
                                                              "source_uri": sample_video.name}).json()
    res = client.post(f"{API}/cameras/{clip['id']}/stream", headers=admin)
    assert res.status_code == 422 and res.json()["error"]["code"] == "STREAM_NOT_SUPPORTED"
    assert clip["hls_available"] is False
    monkeypatch.setattr(hls_module, "find_ffmpeg", lambda settings: None)
    cam = _rtsp_camera(client, admin, "rtsp://192.0.2.1/s")
    assert cam["hls_available"] is False
    res = client.post(f"{API}/cameras/{cam['id']}/stream", headers=admin)
    assert res.status_code == 503 and res.json()["error"]["code"] == "HLS_UNAVAILABLE"


def test_stream_file_names_are_checked(client, auth_headers):
    admin = auth_headers["ADMIN"]
    cam = _rtsp_camera(client, admin, "rtsp://192.0.2.1/s")
    for name in ("..%2Fsecret.txt", "evil.py", "a.m3u8.bak", "index.m3u8"):
        assert client.get(f"{API}/cameras/{cam['id']}/stream/{name}", headers=admin).status_code == 404
    assert client.get(f"{API}/cameras/{cam['id']}/stream/index.m3u8").status_code == 401


@needs_ffmpeg
def test_stream_plays_and_stops(client, auth_headers, sample_video, looping_input, monkeypatch):
    admin = auth_headers["ADMIN"]
    monkeypatch.setenv("SX_HLS_SRC", str(sample_video))
    cam = _rtsp_camera(client, admin, "env:SX_HLS_SRC")
    assert cam["hls_available"] is True and cam["hls_active"] is False
    assert client.post(f"{API}/cameras/{cam['id']}/stream", headers=auth_headers["VIEWER"]).status_code == 403
    started = client.post(f"{API}/cameras/{cam['id']}/stream", headers=admin).json()
    assert started["active"] and started["url"].endswith("/stream/index.m3u8")
    deadline = time.monotonic() + 30
    state = started
    while not state["ready"] and time.monotonic() < deadline:
        time.sleep(0.5)
        state = client.get(f"{API}/cameras/{cam['id']}/stream", headers=admin).json()
    assert state["ready"], state
    playlist = client.get(started["url"], headers=admin)
    assert playlist.status_code == 200 and playlist.text.startswith("#EXTM3U")
    seg = next(line for line in playlist.text.splitlines() if line.endswith(".ts"))
    segment = client.get(f"{API}/cameras/{cam['id']}/stream/{seg}", headers=admin)
    assert segment.status_code == 200 and len(segment.content) > 500 and segment.content[0] == 0x47  # MPEG-TS sync byte
    assert client.get(f"{API}/cameras/{cam['id']}", headers=admin).json()["hls_active"] is True
    # <video>/hls.js may also authenticate with ?access_token=
    token = admin["Authorization"].split()[1]
    assert client.get(f"{started['url']}?access_token={token}").status_code == 200
    assert client.delete(f"{API}/cameras/{cam['id']}/stream", headers=admin).status_code == 204
    assert client.get(started["url"], headers=admin).status_code == 404
    assert client.get(f"{API}/cameras/{cam['id']}", headers=admin).json()["hls_active"] is False


@needs_ffmpeg
def test_unreachable_source_reports_masked_error(client, auth_headers, monkeypatch):
    admin = auth_headers["ADMIN"]
    monkeypatch.setenv("SX_HLS_BAD", "rtsp://admin:pw123@127.0.0.1:9/x")
    cam = _rtsp_camera(client, admin, "env:SX_HLS_BAD")
    assert client.post(f"{API}/cameras/{cam['id']}/stream", headers=admin).status_code == 200
    state = {}
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        state = client.get(f"{API}/cameras/{cam['id']}/stream", headers=admin).json()
        if state["error"]:
            break
        time.sleep(0.5)
    assert state["active"] is False and state["ready"] is False and state["error"]
    assert "pw123" not in str(state)


@needs_ffmpeg
def test_idle_stream_is_stopped(tmp_path, sample_dir, sample_video, looping_input, monkeypatch, create_user):
    from backend.app.database import connection

    settings = make_settings(tmp_path, sample_dir, hls_idle_seconds=5)
    connection.configure_database(settings.database_url)
    connection.init_db()
    monkeypatch.setenv("SX_HLS_SRC", str(sample_video))
    with build_client(settings) as client:
        admin = login(client, create_user().email)
        cam = _rtsp_camera(client, admin, "env:SX_HLS_SRC")
        assert client.post(f"{API}/cameras/{cam['id']}/stream", headers=admin).json()["active"]
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline:  # nobody fetches the playlist, so the reaper stops it
            if not client.get(f"{API}/cameras/{cam['id']}/stream", headers=admin).json()["active"]:
                return
            time.sleep(1)
        raise AssertionError("idle HLS stream was not stopped")
