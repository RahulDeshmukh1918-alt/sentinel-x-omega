"""Seven-camera demo: idempotent seeding, camera/incident API fields, video endpoint and a safe reset."""
from __future__ import annotations

from datetime import datetime, timezone

import pytest

from backend.app.core.enums import HazardType, IncidentSource, IncidentStatus, Severity, SourceType
from backend.app.models import Camera, Incident
from backend.app.services import demo_service

API = "/api/v1"
CODES = [f"CAM-00{i}" for i in range(1, 8)]


@pytest.fixture(autouse=True)
def fake_assets(monkeypatch, sample_dir):
    """Never render the real clips in a unit test: tiny placeholder files stand in for them."""
    def _ensure(settings):
        for spec in demo_service.DEMO_CAMERAS:
            for name in (spec.video, spec.fallback_video):
                if name and not (settings.sample_video_path / name).exists():
                    (settings.sample_video_path / name).write_bytes(b"\x1aE\xdf\xa3" + b"0" * 4096)
        return {"generated": [], "real_accident_clips": True}
    monkeypatch.setattr(demo_service, "ensure_assets", _ensure)


def _seed(client, headers):
    res = client.post(f"{API}/demo/seed", headers=headers)
    assert res.status_code == 200, res.text
    return res.json()


def _cameras(client, headers):
    return {c["code"]: c for c in client.get(f"{API}/cameras", headers=headers).json() if c["code"]}


def test_seed_creates_seven_cameras_with_coordinates_and_is_idempotent(client, auth_headers):
    op = auth_headers["OPERATOR"]
    assert _seed(client, op)["cameras"] == CODES
    first = _cameras(client, op)
    assert list(first) == CODES
    for code, cam in first.items():
        assert 18.4 < cam["latitude"] < 18.7 and 73.6 < cam["longitude"] < 74.0, code      # Pune
        assert cam["is_demo"] and cam["scenario"] and cam["address"] and cam["video_available"]
        assert cam["video_url"] == f"/api/v1/cameras/{cam['id']}/video"
        assert cam["detection_status"] == "IDLE" and cam["active_incidents"] == 0
    assert [first[c]["scenario"] for c in CODES] == ["FIRE", "SMOKE", "ROAD_ACCIDENT", "ELECTRICAL_SPARK", "FIRE",
                                                     "ROAD_ACCIDENT", "SMOKE"]
    _seed(client, op)
    _seed(client, op)
    again = _cameras(client, op)
    assert {c: v["id"] for c, v in again.items()} == {c: v["id"] for c, v in first.items()}
    assert len(client.get(f"{API}/cameras", headers=op).json()) == 7
    assert len(client.get(f"{API}/locations", headers=op).json()) == 7


def test_seed_requires_operator_and_demo_status(client, auth_headers):
    assert client.post(f"{API}/demo/seed", headers=auth_headers["VIEWER"]).status_code == 403
    assert client.post(f"{API}/demo/seed").status_code == 401
    assert client.get(f"{API}/demo/status", headers=auth_headers["VIEWER"]).json()["seeded"] is False
    _seed(client, auth_headers["OPERATOR"])
    st = client.get(f"{API}/demo/status", headers=auth_headers["VIEWER"]).json()
    assert st["seeded"] and st["cameras"] == 7 and st["monitoring"] == 0 and st["demo_incidents"] == 0


def test_video_endpoint_streams_with_range_and_token_in_query(client, auth_headers):
    op = auth_headers["OPERATOR"]
    _seed(client, op)
    cam = _cameras(client, op)["CAM-001"]
    token = op["Authorization"].split()[1]
    assert client.get(f"{API}/cameras/{cam['id']}/video").status_code == 401
    assert client.get(f"{API}/cameras/{cam['id']}/video?access_token=nope").status_code == 401
    ok = client.get(f"{API}/cameras/{cam['id']}/video", params={"access_token": token})
    assert ok.status_code == 200 and ok.headers["content-type"] == "video/webm" and len(ok.content) > 1000
    part = client.get(f"{API}/cameras/{cam['id']}/video", headers={**op, "Range": "bytes=0-99"})
    assert part.status_code == 206 and len(part.content) == 100
    assert client.get(f"{API}/cameras/99999/video", headers=op).status_code == 404


def test_incident_carries_camera_code_and_coordinates(client, auth_headers, db_session):
    op = auth_headers["OPERATOR"]
    _seed(client, op)
    cam = _cameras(client, op)["CAM-004"]
    res = client.post(f"{API}/incidents", headers=op, json={"incident_type": "ELECTRICAL_SPARK", "severity": "HIGH",
                                                          "camera_id": cam["id"], "location_id": cam["location_id"]})
    assert res.status_code == 201, res.text
    inc = res.json()
    assert inc["camera_code"] == "CAM-004" and inc["latitude"] == cam["latitude"] and inc["longitude"] == cam["longitude"]
    assert _cameras(client, op)["CAM-004"]["active_incidents"] == 1


def _add(db, camera_id, source, status=IncidentStatus.OPEN, kind=HazardType.FIRE):
    now = datetime.now(timezone.utc)
    inc = Incident(incident_type=kind, severity=Severity.HIGH, status=status, source=source, camera_id=camera_id,
                   detection_timestamp=now, last_detection_at=now, peak_confidence=0.7, frames_observed=5)
    db.add(inc)
    db.commit()
    return inc.id


def test_reset_deletes_only_demo_incidents_on_demo_cameras(client, auth_headers, db_session):
    op = auth_headers["OPERATOR"]
    _seed(client, op)
    cams = _cameras(client, op)
    other = Camera(name="User camera", source_type=SourceType.FILE, source_uri="demo_fire_a.webm")
    db_session.add(other)
    db_session.commit()
    demo_a = _add(db_session, cams["CAM-001"]["id"], IncidentSource.DEMO_HEURISTIC)
    demo_b = _add(db_session, cams["CAM-006"]["id"], IncidentSource.DEMO_HEURISTIC, kind=HazardType.ROAD_ACCIDENT)
    manual_on_demo_cam = _add(db_session, cams["CAM-002"]["id"], IncidentSource.MANUAL)
    demo_on_user_cam = _add(db_session, other.id, IncidentSource.DEMO_HEURISTIC)
    no_camera = _add(db_session, None, IncidentSource.MANUAL)

    assert client.post(f"{API}/demo/reset", headers=auth_headers["VIEWER"]).status_code == 403
    res = client.post(f"{API}/demo/reset", headers=op)
    assert res.status_code == 200 and res.json() == {"incidents_removed": 2, "cameras_reset": 7}
    remaining = {i["id"] for i in client.get(f"{API}/incidents", headers=op, params={"page_size": 100}).json()["items"]}
    assert remaining == {manual_on_demo_cam, demo_on_user_cam, no_camera}
    assert demo_a not in remaining and demo_b not in remaining
    assert len(_cameras(client, op)) == 7          # cameras survive a reset
    assert client.post(f"{API}/demo/reset", headers=op).json()["incidents_removed"] == 0   # and it is repeatable


def test_old_database_gets_new_camera_columns(tmp_path):
    """A database created before the demo columns existed is upgraded in place on startup."""
    import sqlite3

    from backend.app.database import connection

    path = tmp_path / "old.db"
    con = sqlite3.connect(path)
    con.execute("CREATE TABLE cameras (id INTEGER PRIMARY KEY, name VARCHAR(100) NOT NULL, source_type VARCHAR(20), "
                "source_uri VARCHAR(500), location_id INTEGER, status VARCHAR(20), last_seen_at DATETIME, "
                "last_error VARCHAR(255), created_at DATETIME, updated_at DATETIME)")
    con.execute("INSERT INTO cameras (name, source_type, source_uri, status) VALUES ('Old cam','FILE','x.mp4','ONLINE')")
    con.commit(); con.close()
    connection.configure_database(f"sqlite:///{path.as_posix()}")
    connection.init_db()
    connection.init_db()                       # idempotent
    con = sqlite3.connect(path)
    cols = {r[1] for r in con.execute("PRAGMA table_info(cameras)")}
    assert {"code", "scenario", "is_demo"} <= cols
    assert con.execute("SELECT name, is_demo FROM cameras").fetchall() == [("Old cam", 0)]
    con.close()
    connection.get_engine().dispose()


def test_map_config_defaults_to_google_only_and_carries_the_key(client, settings):
    res = client.get(f"{API}/map-config")                       # public, like /health
    assert res.status_code == 200
    assert res.json()["provider"] == "google" and res.json()["strict"] is True and res.json()["google_maps_api_key"] is None   # no key: error, no OSM
    assert res.json()["map_id"] == "DEMO_MAP_ID"
    assert res.json()["default_center"]["lat"] == pytest.approx(18.5204, abs=0.01)     # Pune
    from backend.app.api.deps import get_app_settings
    client.app.dependency_overrides[get_app_settings] = lambda: settings.model_copy(update={"google_maps_api_key": " browser-key "})
    try:
        body = client.get(f"{API}/map-config").json()
    finally:
        client.app.dependency_overrides.pop(get_app_settings, None)
    assert body["provider"] == "google" and body["google_maps_api_key"] == "browser-key"


def test_map_provider_modes_and_vite_alias(client, settings):
    from backend.app.api.deps import get_app_settings
    from backend.app.core.config import load_settings

    def cfg(**upd):
        client.app.dependency_overrides[get_app_settings] = lambda: settings.model_copy(update=upd)
        try:
            return client.get(f"{API}/map-config").json()
        finally:
            client.app.dependency_overrides.pop(get_app_settings, None)

    assert cfg(map_provider="google")["provider"] == "google" and cfg(map_provider="google")["strict"] is True      # no key: strict error, no OSM
    assert cfg(map_provider="google")["google_maps_api_key"] is None
    assert cfg(map_provider="osm", google_maps_api_key="k")["provider"] == "osm"
    assert cfg(map_provider="auto")["provider"] == "osm" and cfg(map_provider="auto")["strict"] is False       # auto without a key: OSM + message
    assert cfg(map_provider="auto", google_maps_api_key="k")["provider"] == "google"
    assert cfg(google_maps_api_key="k")["strict"] is True                                  # default: Google only, no silent fallback
    assert load_settings(env={"VITE_GOOGLE_MAPS_API_KEY": " vk "}, dotenv_path=settings.sample_video_path / "none.env").google_maps_api_key == "vk"
    assert load_settings(env={"GOOGLE_MAPS_API_KEY": "gk", "VITE_GOOGLE_MAPS_API_KEY": "vk"}, dotenv_path=settings.sample_video_path / "none.env").google_maps_api_key == "gk"
