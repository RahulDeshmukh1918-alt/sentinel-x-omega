"""Live-camera features: stream status, camera configuration, connection tests, reconnecting, alert lifecycle
and map fields, analytics and the WebSocket event feed."""
from __future__ import annotations

import time

import pytest

from tests.conftest import build_client, login, make_settings, wait_for_job

API = "/api/v1"


def _loc(client, h, name="Test site", lat=18.52, lon=73.85):
    return client.post(f"{API}/locations", headers=h, json={"name": name, "latitude": lat, "longitude": lon}).json()


def _report(client, h, **kw):
    body = {"incident_type": "FIRE", "severity": "HIGH", **kw}
    res = client.post(f"{API}/incidents", headers=h, json=body)
    assert res.status_code == 201, res.text
    return res.json()


# ------------------------------------------------------------------ camera configuration / status
def test_create_camera_with_coordinates_hazards_and_status(client, auth_headers, sample_video):
    admin = auth_headers["ADMIN"]
    res = client.post(f"{API}/cameras", headers=admin, json={
        "name": "Clip cam", "source_type": "FILE", "source_uri": sample_video.name, "latitude": 18.5, "longitude": 73.8,
        "address": "Somewhere, Pune", "hazard_types": ["FIRE", "FIRE", "SMOKE"], "detection_enabled": True})
    assert res.status_code == 201, res.text
    cam = res.json()
    assert (cam["latitude"], cam["longitude"]) == (18.5, 73.8)
    assert cam["hazard_types"] == ["FIRE", "SMOKE"]
    assert cam["stream_status"] == "DEMO" and "not a live camera" in cam["stream_label"]
    assert cam["detector"] == "Detector: demo heuristic"
    # edit coordinates and disable detection
    res = client.put(f"{API}/cameras/{cam['id']}", headers=admin,
                     json={"latitude": 19.0, "longitude": 74.0, "detection_enabled": False})
    assert res.status_code == 200 and (res.json()["latitude"], res.json()["longitude"]) == (19.0, 74.0)
    assert res.json()["detection_enabled"] is False
    blocked = client.post(f"{API}/detection/start", headers=admin, json={"camera_id": cam["id"]})
    assert blocked.status_code == 409 and blocked.json()["error"]["code"] == "DETECTION_DISABLED"
    # latitude without longitude is rejected
    assert client.put(f"{API}/cameras/{cam['id']}", headers=admin, json={"latitude": 1.0}).status_code == 422


def test_idle_live_camera_is_offline_never_live(client, auth_headers):
    admin = auth_headers["ADMIN"]
    cam = client.post(f"{API}/cameras", headers=admin, json={
        "name": "Gate RTSP", "source_type": "RTSP", "source_uri": "rtsp://user:s3cret@192.0.2.9/stream1"}).json()
    assert cam["stream_status"] == "OFFLINE"
    assert "s3cret" not in str(cam) and "s3cret" not in str(client.get(f"{API}/cameras", headers=admin).json())
    assert cam["source_display"] == "rtsp://***@192.0.2.9/stream1"


def test_connection_test_reports_honestly_and_hides_credentials(client, auth_headers, sample_video):
    admin = auth_headers["ADMIN"]
    ok = client.post(f"{API}/cameras/test", headers=admin,
                     json={"source_type": "FILE", "source_uri": sample_video.name}).json()
    assert ok["ok"] and ok["status"] == "DEMO" and ok["width"]
    bad = client.post(f"{API}/cameras/test", headers=admin,
                      json={"source_type": "RTSP", "source_uri": "rtsp://admin:hunter2@127.0.0.1:9/x"}).json()
    assert bad["ok"] is False and bad["status"] == "OFFLINE" and "hunter2" not in str(bad)
    assert client.post(f"{API}/cameras/test", headers=auth_headers["OPERATOR"],
                       json={"source_type": "FILE", "source_uri": sample_video.name}).status_code == 403
    cam = client.post(f"{API}/cameras", headers=admin, json={
        "name": "Env cam", "source_type": "RTSP", "source_uri": "env:SX_TEST_NOPE"}).json()
    assert cam["source_display"] == "env:SX_TEST_NOPE"
    res = client.post(f"{API}/cameras/{cam['id']}/test", headers=admin).json()
    assert res["ok"] is False and "SX_TEST_NOPE" in res["message"]
    assert client.post(f"{API}/cameras", headers=admin, json={
        "name": "Bad env", "source_type": "RTSP", "source_uri": "env:bad name"}).status_code == 422


def test_demo_camera_analysis_creates_located_alert_and_incident(client, auth_headers, sample_video):
    admin = auth_headers["ADMIN"]
    cam = client.post(f"{API}/cameras", headers=admin, json={
        "name": "Fire clip", "source_type": "FILE", "source_uri": sample_video.name,
        "latitude": 18.5, "longitude": 73.8}).json()
    job = client.post(f"{API}/detection/start", headers=admin, json={"camera_id": cam["id"]}).json()
    job = wait_for_job(client, admin, job["id"])
    assert job["status"] == "COMPLETED" and job["last_frame_at"]
    alerts = client.get(f"{API}/alerts", headers=admin, params={"camera_id": cam["id"]}).json()["items"]
    assert alerts, "the hazard should have raised an alert"
    a = alerts[0]
    assert a["has_location"] and (a["latitude"], a["longitude"]) == (18.5, 73.8) and a["camera_id"] == cam["id"]
    assert a["is_demo"] and a["risk_score"] is not None and a["lifecycle"] == "ACTIVE"
    cam = client.get(f"{API}/cameras/{cam['id']}", headers=admin).json()
    assert cam["alerts_generated"] == len(alerts) and cam["stream_status"] == "DEMO"
    # the cooldown merges a repeat of the same hazard on the same camera instead of raising a second incident
    first = {x["incident_id"] for x in alerts}
    job2 = client.post(f"{API}/detection/start", headers=admin, json={"camera_id": cam["id"]}).json()
    wait_for_job(client, admin, job2["id"])
    again = {x["incident_id"] for x in client.get(f"{API}/alerts", headers=admin,
                                                  params={"camera_id": cam["id"]}).json()["items"]
             if x["alert_type"] == "INCIDENT_CREATED"}
    assert again == first


def test_live_source_reconnects_after_it_drops(tmp_path, sample_dir, sample_video, monkeypatch, create_user):
    """A live (RTSP-type) camera whose source is unavailable goes OFFLINE and is retried; when the source
    appears, monitoring resumes (the camera is ONLINE and frames are analysed)."""
    from backend.app.database import connection

    settings = make_settings(tmp_path, sample_dir, camera_reconnect_seconds=1)
    connection.configure_database(settings.database_url)
    connection.init_db()
    monkeypatch.delenv("SX_RECONNECT_URL", raising=False)
    with build_client(settings) as client:
        admin = login(client, create_user().email)
        cam = client.post(f"{API}/cameras", headers=admin, json={
            "name": "Flaky", "source_type": "RTSP", "source_uri": "env:SX_RECONNECT_URL"}).json()
        job = client.post(f"{API}/detection/start", headers=admin, json={"camera_id": cam["id"]}).json()

        def wait(pred, timeout=30.0):
            end = time.monotonic() + timeout
            while time.monotonic() < end:
                cur = client.get(f"{API}/cameras/{cam['id']}", headers=admin).json()
                if pred(cur):
                    return cur
                time.sleep(0.3)
            raise AssertionError(f"timed out; last state {cur}")

        offline = wait(lambda c: c["status"] == "OFFLINE")
        assert offline["stream_status"] == "OFFLINE" and offline["reconnecting"]
        assert client.get(f"{API}/detection/jobs/{job['id']}", headers=admin).json()["status"] in ("QUEUED", "RUNNING")
        monkeypatch.setenv("SX_RECONNECT_URL", str(sample_video))  # the camera "comes back"
        seen: set[str] = set()
        back = wait(lambda c: seen.add(c["stream_status"]) or c["status"] == "ONLINE")
        assert back["last_frame_at"] and back["last_error"] is None
        wait(lambda c: seen.add(c["stream_status"]) or "LIVE" in seen)  # frames flowing => LIVE, and only then
        client.post(f"{API}/detection/stop", headers=admin, json={"job_id": job["id"]})
        final = wait(lambda c: not c["monitoring_job_id"])
        assert final["stream_status"] == "OFFLINE"  # stopped live camera is not "live"


# ------------------------------------------------------------------ alerts
def test_alert_lifecycle_filters_search_and_resolve(client, auth_headers):
    op, viewer = auth_headers["OPERATOR"], auth_headers["VIEWER"]
    loc = _loc(client, auth_headers["ADMIN"])
    located = _report(client, op, location_id=loc["id"])
    unlocated = _report(client, op, incident_type="SMOKE", severity="LOW")
    items = client.get(f"{API}/alerts", headers=viewer).json()["items"]
    by_inc = {a["incident_id"]: a for a in items}
    assert by_inc[located["id"]]["has_location"] and by_inc[located["id"]]["latitude"] == 18.52
    assert not by_inc[unlocated["id"]]["has_location"] and by_inc[unlocated["id"]]["latitude"] is None

    q = lambda **p: {a["incident_id"] for a in client.get(f"{API}/alerts", headers=viewer, params=p).json()["items"]}
    assert q(lifecycle="ACTIVE") == {located["id"], unlocated["id"]}
    assert q(has_location="true") == {located["id"]} and q(has_location="false") == {unlocated["id"]}
    assert q(q=f"INC-{located['id']}") == {located["id"]}
    assert q(hazard_type="SMOKE") == {unlocated["id"]}

    aid = by_inc[located["id"]]["id"]
    assert client.patch(f"{API}/alerts/{aid}/acknowledge", headers=viewer).status_code == 403
    ack = client.patch(f"{API}/alerts/{aid}/acknowledge", headers=op).json()
    assert ack["lifecycle"] == "ACKNOWLEDGED"
    assert q(lifecycle="ACKNOWLEDGED") == {located["id"]} and q(lifecycle="ACTIVE") == {unlocated["id"]}

    res = client.patch(f"{API}/alerts/{aid}/resolve", headers=op)
    assert res.status_code == 200 and res.json()["lifecycle"] == "RESOLVED"
    assert client.patch(f"{API}/alerts/{aid}/resolve", headers=op).status_code == 409
    # history is kept: the resolved alert and incident are still there, still located
    assert q(lifecycle="RESOLVED") == {located["id"]} and located["id"] in q()
    inc = client.get(f"{API}/incidents/{located['id']}", headers=op).json()
    assert inc["status"] == "RESOLVED" and inc["resolved_at"] and inc["latitude"] == 18.52
    assert client.get(f"{API}/alerts", headers=viewer, params={"lifecycle": "bogus"}).status_code == 422


# ------------------------------------------------------------------ analytics / summary
def test_analytics_reflect_the_database(client, auth_headers):
    op, viewer = auth_headers["OPERATOR"], auth_headers["VIEWER"]
    empty = client.get(f"{API}/analytics", headers=viewer).json()
    assert empty["totals"]["incidents"] == 0 and empty["risk"]["average"] is None
    assert empty["response"]["acknowledgement"]["average_seconds"] is None
    a = _report(client, op, incident_type="FIRE", severity="CRITICAL")
    _report(client, op, incident_type="SMOKE", severity="LOW")
    alert = client.get(f"{API}/alerts", headers=op, params={"incident_id": a["id"]}).json()["items"][0]
    client.patch(f"{API}/alerts/{alert['id']}/acknowledge", headers=op)
    client.patch(f"{API}/alerts/{alert['id']}/resolve", headers=op)
    data = client.get(f"{API}/analytics", headers=viewer, params={"days": 7}).json()
    assert data["totals"] | {"incidents": 2} == data["totals"] and data["totals"]["resolved"] == 1
    assert data["incidents"]["by_hazard"]["FIRE"] == 1 and data["incidents"]["by_severity"]["CRITICAL"] == 1
    assert len(data["incidents"]["over_time"]) == 7 and sum(r["total"] for r in data["incidents"]["over_time"]) == 2
    assert data["response"]["acknowledgement"]["count"] == 1
    assert data["response"]["resolution"]["count"] == 1
    assert data["response"]["alert_lifecycle"] == {"ACTIVE": 1, "ACKNOWLEDGED": 0, "RESOLVED": 1}
    only_smoke = client.get(f"{API}/analytics", headers=viewer, params={"hazard_type": "SMOKE"}).json()
    assert only_smoke["totals"]["incidents"] == 1 and only_smoke["incidents"]["by_hazard"]["FIRE"] == 0
    assert client.get(f"{API}/analytics", headers=viewer, params={
        "date_from": "2030-01-02T00:00:00Z", "date_to": "2030-01-01T00:00:00Z"}).status_code == 400
    summary = client.get(f"{API}/dashboard/summary", headers=viewer).json()
    assert summary["average_response_seconds"] is not None and summary["resolved_incidents"] == 1


# ------------------------------------------------------------------ real-time
def test_websocket_pushes_incident_and_alert_events(client, auth_headers, create_user):
    from starlette.websockets import WebSocketDisconnect

    token = auth_headers["OPERATOR"]["Authorization"].split()[1]
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect(f"{API}/ws/events?token=nope"):
            pass
    with client.websocket_connect(f"{API}/ws/events?token={token}") as ws:
        assert ws.receive_json()["type"] == "hello"
        inc = _report(client, auth_headers["OPERATOR"])
        seen = {}
        for _ in range(2):
            msg = ws.receive_json()
            seen[msg["type"]] = msg
        assert seen["incident.created"]["incident_id"] == inc["id"]
        assert "alert.created" in seen
        client.patch(f"{API}/incidents/{inc['id']}", headers=auth_headers["OPERATOR"], json={"status": "RESOLVED"})
        assert ws.receive_json()["type"] == "incident.updated"


def test_under_review_status_activity_feed_and_safety_score(client, auth_headers):
    op, viewer = auth_headers["OPERATOR"], auth_headers["VIEWER"]
    base = client.get(f"{API}/dashboard/summary", headers=viewer).json()
    assert base["city_safety_score"] == 100.0 - base["safety_factors"]["offline_cameras"]
    inc = client.post(f"{API}/incidents", headers=op, json={"incident_type": "FIRE", "severity": "CRITICAL",
                                                           "description": "smoke and flames"}).json()
    assert client.patch(f"{API}/incidents/{inc['id']}", headers=op, json={"status": "UNDER_REVIEW"}).json()["status"] == "UNDER_REVIEW"
    summary = client.get(f"{API}/dashboard/summary", headers=viewer).json()
    assert summary["active_incidents"] == base["active_incidents"] + 1           # under review still counts as active
    assert summary["safety_factors"]["active_critical"] == 25.0
    assert summary["city_safety_score"] == max(0.0, 100.0 - sum(summary["safety_factors"].values()))
    assert sum(summary["stream_counts"].values()) == summary["total_cameras"]
    for status in ("ACKNOWLEDGED", "RESOLVED"):
        assert client.patch(f"{API}/incidents/{inc['id']}", headers=op, json={"status": status}).status_code == 200
    feed = client.get(f"{API}/activity?limit=20", headers=viewer).json()
    kinds = [e["kind"] for e in feed if e["entity_id"] == inc["id"]]
    assert "resolved" in kinds and "acknowledged" in kinds and "review" in kinds and "reported" in kinds
    assert feed[0]["timestamp"] >= feed[-1]["timestamp"]                          # newest first
    assert client.get(f"{API}/activity").status_code == 401
    analytics = client.get(f"{API}/analytics?days=7", headers=viewer).json()
    assert isinstance(analytics["cameras"]["activity_timeline"], list)
