"""Vision persistence and API: evidence, tracked objects, duplicate suppression, operator actions, filters, map,
dashboard figures and survival across a server restart. The detector itself is not involved: incidents are created
through the real ``VisionIncidentSink`` with hand-built events, so these tests need no model weights."""
from __future__ import annotations

import json

import numpy as np
import pytest

pytest.importorskip("fastapi")
pytest.importorskip("sqlalchemy")

from backend.app.ai.postprocessor import DetectionSample, EventKind, TrackEvent  # noqa: E402
from backend.app.core.enums import HazardType, SourceType  # noqa: E402
from backend.app.database import connection  # noqa: E402
from backend.app.models import Camera, Incident, IncidentEvidence, Location, TrackedObject  # noqa: E402
from backend.app.services.pipeline import SourceContext  # noqa: E402
from backend.app.services.risk_service import RiskAssessment  # noqa: E402
from backend.app.services.vision_persistence import VisionIncidentSink  # noqa: E402
from backend.app.vision.evidence import EvidenceStore  # noqa: E402
from backend.app.vision.scoring import VisionRiskScorer  # noqa: E402

API = "/api/v1"


def make_event(hazard=HazardType.ROAD_ACCIDENT, ids=(5, 7), hits=6):
    if hazard == HazardType.ROAD_ACCIDENT:
        meta = {"vehicle_ids": list(ids), "vehicle_classes": ["car", "truck"][: len(ids)],
                "evidence": {"sudden_stop": [{"track_id": ids[0]}]}, "reasons": ["contact", "sudden stop"]}
    else:
        meta = {"track_id": ids[0], "area_ratio": 0.04, "trend": "expanding", "co_hazard": False}
    samples = tuple(DetectionSample(i, i / 15, 0.7, (10, 10, 120, 90), "rules:collision_candidate", False, meta) for i in range(hits))
    return TrackEvent(EventKind.CONFIRMED, 1, hazard, 0, hits, 0.0, hits / 15, hits, 0.7, 0.8, False, samples[0], samples)


def make_ctx(camera_id):
    frame = np.full((90, 160, 3), 90, np.uint8)
    return SourceContext(camera_id=camera_id, source_label="unit camera", frame=frame, annotated=frame.copy(), time_s=2.0,
                         frame_index=30, analysis={"tracks": [
                             {"track_id": 5, "class": "car", "direction": "right", "duration_s": 3.2, "flags": ["sudden_stop"], "bbox": [1, 2, 3, 4]},
                             {"track_id": 7, "class": "truck", "direction": "left", "duration_s": 2.0, "flags": [], "bbox": [5, 6, 7, 8]}]})


@pytest.fixture
def camera(db_session):
    loc = Location(name="Katraj Bypass", latitude=18.4575, longitude=73.8579)
    nowhere = Location(name="Unplaced yard")      # no coordinates: must never be put on the map
    db_session.add_all([loc, nowhere])
    db_session.flush()
    cam = Camera(name="Cam A", source_type=SourceType.RTSP, source_uri="rtsp://user:s3cret@10.0.0.9/stream", location_id=loc.id)
    cam2 = Camera(name="Cam B", source_type=SourceType.WEBCAM, source_uri="0", location_id=nowhere.id)
    db_session.add_all([cam, cam2])
    db_session.commit()
    return cam


@pytest.fixture
def store(settings):
    return EvidenceStore(settings.incidents_path)


@pytest.fixture
def sink(store, db_engine):          # db_engine first: never fall back to the default (real) database
    return VisionIncidentSink(connection.get_session_factory(), 300, store, "vision-test")


def confirm(sink, camera, hazard=HazardType.ROAD_ACCIDENT, ids=(5, 7), cam_id=None):
    ev = make_event(hazard, ids)
    risk = VisionRiskScorer().assess(hazard, ev.mean_confidence, ev.total_hits, metas=[s.meta for s in ev.samples])
    return sink.on_confirmed(make_ctx(cam_id or camera.id), ev, risk, [])


# ---------------------------------------------------------------- persistence
def test_confirmed_event_saves_incident_evidence_objects_and_explanation(sink, camera, db_session, settings):
    iid = confirm(sink, camera)
    assert iid is not None
    db_session.expire_all()
    inc = db_session.get(Incident, iid)
    assert inc.verification_status == "UNVERIFIED" and inc.risk_reasons and inc.risk_reasons[-1].startswith("=")
    assert {o["tracker_id"] for o in inc.involved_object_ids} == {5, 7}
    assert "rule-based" in inc.detection_method
    assert sorted((t.tracker_id, t.object_class) for t in inc.tracked_objects) == [(5, "car"), (7, "car")] or \
        sorted(t.tracker_id for t in inc.tracked_objects) == [5, 7]
    assert {d.tracker_id for d in inc.detections} == {5}                    # min involved id identifies an accident detection
    ev = db_session.query(IncidentEvidence).filter_by(incident_id=iid).one()
    root = settings.incidents_path
    assert (root / ev.original_image_path).is_file() and (root / ev.annotated_image_path).is_file()
    meta = json.loads((root / ev.metadata_path).read_text())
    assert meta["location"] == {"name": "Katraj Bypass", "latitude": 18.4575, "longitude": 73.8579}
    assert meta["camera"]["name"] == "Cam A" and "s3cret" not in json.dumps(meta) and "rtsp://" not in json.dumps(meta)
    assert f"INC-{iid:08d}" in ev.original_image_path


def test_same_continuous_incident_is_deduplicated_and_not_re_photographed(sink, camera, db_session, settings):
    first = confirm(sink, camera)
    second = confirm(sink, camera)                       # same camera + hazard inside the cooldown window
    assert first == second
    assert db_session.query(Incident).count() == 1
    assert db_session.query(IncidentEvidence).filter_by(incident_id=first).count() == 1
    folders = list(settings.incidents_path.glob("*/*/*/INC-*"))
    assert len(folders) == 1 and len(list(folders[0].glob("original*.jpg"))) == 1
    # a different hazard on the same camera is a different incident
    assert confirm(sink, camera, HazardType.FIRE, ids=(1,)) != first


def test_weaker_merged_event_does_not_overwrite_the_peak_explanation(sink, camera, db_session):
    iid = confirm(sink, camera, ids=(5, 7, 8, 9))                         # strong: 4 vehicles
    strong = db_session.get(Incident, iid).risk_score
    db_session.expire_all()
    confirm(sink, camera, ids=(5, 7))                                     # weaker event merged into it
    db_session.expire_all()
    inc = db_session.get(Incident, iid)
    assert inc.risk_score == strong and any("4 vehicle" in r for r in inc.risk_reasons)


# ---------------------------------------------------------------- API
@pytest.fixture
def incident_id(sink, camera):
    return confirm(sink, camera)


def test_incident_detail_exposes_evidence_objects_and_reasons(client, auth_headers, incident_id):
    d = client.get(f"{API}/incidents/{incident_id}", headers=auth_headers["VIEWER"]).json()
    assert d["has_evidence"] and d["verification_status"] == "UNVERIFIED"
    assert d["latitude"] == 18.4575 and d["longitude"] == 73.8579 and d["location_name"] == "Katraj Bypass"
    assert d["evidence"][0]["original_url"].endswith("/evidence/original") and d["evidence"][0]["clip_url"] is None
    assert {t["tracker_id"] for t in d["tracked_objects"]} == {5, 7}
    assert d["risk_reasons"] and d["detections"][0]["tracker_id"] == 5


def test_evidence_files_need_auth_and_cannot_escape_the_store(client, auth_headers, incident_id, db_session, settings):
    h = auth_headers["VIEWER"]
    for kind, ctype in (("original", "image/jpeg"), ("annotated", "image/jpeg"), ("metadata", "application/json")):
        r = client.get(f"{API}/incidents/{incident_id}/evidence/{kind}", headers=h)
        assert r.status_code == 200 and r.headers["content-type"].startswith(ctype)
    assert client.get(f"{API}/incidents/{incident_id}/evidence/original").status_code == 401
    token = h["Authorization"].split()[1]
    assert client.get(f"{API}/incidents/{incident_id}/evidence/annotated", params={"access_token": token}).status_code == 200
    assert client.get(f"{API}/incidents/{incident_id}/evidence/clip", headers=h).status_code == 404      # none recorded
    assert client.get(f"{API}/incidents/{incident_id}/evidence/bogus", headers=h).status_code == 404
    # a poisoned database path must not be served
    ev = db_session.query(IncidentEvidence).one()
    ev.original_image_path = "../../../../etc/passwd"
    db_session.commit()
    assert client.get(f"{API}/incidents/{incident_id}/evidence/original", headers=h).status_code == 404
    files = client.get(f"{API}/incidents/{incident_id}/evidence/files", headers=h).json()
    assert files["incident_id"] == incident_id and len(files["evidence"]) == 1


def test_operator_actions_are_recorded_and_change_state(client, auth_headers, incident_id):
    op, viewer = auth_headers["OPERATOR"], auth_headers["VIEWER"]
    post = lambda body, h=op: client.post(f"{API}/incidents/{incident_id}/operator-actions", headers=h, json=body)  # noqa: E731
    assert post({"action": "VERIFY"}, viewer).status_code == 403
    assert post({"action": "NOTE"}).status_code == 422                                            # a note needs text
    r = post({"action": "VERIFY", "notes": "clip shows a collision"})
    assert r.status_code == 201 and r.json()["verification_status"] == "VERIFIED" and r.json()["incident_status"] == "ACKNOWLEDGED"
    assert post({"action": "NOTE", "notes": "police informed by phone"}).status_code == 201
    r = post({"action": "RESOLVE", "notes": "road clear"})
    assert r.json()["incident_status"] == "RESOLVED"
    assert post({"action": "RESOLVE"}).status_code in (200, 201)                                   # already resolved: no-op, still logged
    d = client.get(f"{API}/incidents/{incident_id}", headers=viewer).json()
    assert [a["action"] for a in d["operator_actions"]][:3] == ["VERIFY", "NOTE", "RESOLVE"]
    assert d["operator_actions"][0]["operator_notes"] == "clip shows a collision" and d["operator_actions"][0]["operator"]
    assert d["resolved_at"] and any(h["action"] == "OPERATOR_ACTION" for h in d["history"])


def test_false_positive_closes_as_false_alarm_and_can_be_reopened(client, auth_headers, incident_id):
    op = auth_headers["OPERATOR"]
    url = f"{API}/incidents/{incident_id}/operator-actions"
    r = client.post(url, headers=op, json={"action": "FALSE_POSITIVE", "notes": "shadow"}).json()
    assert r["incident_status"] == "FALSE_ALARM" and r["verification_status"] == "FALSE_POSITIVE"
    r = client.post(url, headers=op, json={"action": "REOPEN"}).json()
    assert r["incident_status"] == "OPEN" and r["verification_status"] == "UNVERIFIED"
    assert len(client.get(url, headers=op).json()) == 2


def test_incident_search_filter_and_sort(client, auth_headers, sink, camera):
    h = auth_headers["VIEWER"]
    a = confirm(sink, camera)
    f = confirm(sink, camera, HazardType.FIRE, ids=(1,))
    s = confirm(sink, camera, HazardType.SMOKE, ids=(2,))
    ids = lambda **p: [i["id"] for i in client.get(f"{API}/incidents", headers=h, params=p).json()["items"]]  # noqa: E731
    assert ids(search=f"INC-{a:08d}") == [a] and ids(search=str(f)) == [f] and ids(search="9999") == []
    assert ids(hazard_type="SMOKE") == [s] and set(ids()) == {a, f, s}
    assert ids(sort="newest") == sorted([a, f, s], reverse=True) and ids(sort="oldest") == sorted([a, f, s])
    assert ids(camera_id=camera.id, location_id=camera.location_id) and ids(verification_status="VERIFIED") == []
    assert client.get(f"{API}/incidents", headers=h, params={"search": "drop table"}).status_code == 422


def test_map_lists_only_places_with_stored_coordinates(client, auth_headers, sink, camera, db_session):
    h = auth_headers["VIEWER"]
    placed = confirm(sink, camera)
    unplaced = confirm(sink, camera, cam_id=db_session.query(Camera).filter_by(name="Cam B").one().id)
    m = client.get(f"{API}/map/incidents", headers=h).json()
    assert [i["id"] for i in m["incidents"]] == [placed] and m["incidents"][0]["latitude"] == 18.4575
    assert unplaced not in [i["id"] for i in m["incidents"]]
    assert [c["name"] for c in m["cameras"]] == ["Cam A"]


def test_dashboard_stats_and_tracked_objects(client, auth_headers, sink, camera):
    h = auth_headers["VIEWER"]
    confirm(sink, camera)
    confirm(sink, camera, HazardType.FIRE, ids=(1,))
    stats = client.get(f"{API}/dashboard/stats", headers=h).json()
    assert stats["total_cameras"] == 2 and stats["active_cameras"] == 0
    assert stats["active_accidents"] == 1 and stats["fire_detections"] == 1 and stats["smoke_detections"] == 0
    assert stats["unverified_incidents"] == 2 and "vehicles_tracked" in stats
    objs = client.get(f"{API}/objects/tracked", headers=h).json()
    assert objs["live"] == [] and {o["tracker_id"] for o in objs["recorded"]} == {1, 5, 7}


def test_vision_status_is_honest_when_the_engine_is_off(client, auth_headers):
    d = client.get(f"{API}/vision/status", headers=auth_headers["VIEWER"]).json()
    assert d["model"]["mode"] == "demo" and d["model"]["is_demo"] is True
    assert any("RULE-BASED" in x for x in d["limitations"]) and d["settings"]["severity_bands"]["high_max"] == 84
    assert client.get(f"{API}/vision/webcams", headers=auth_headers["VIEWER"]).status_code == 403


def test_camera_start_stop_aliases(client, auth_headers, camera):
    op = auth_headers["OPERATOR"]
    assert client.post(f"{API}/cameras/{camera.id}/stop", headers=op).status_code == 409           # not monitored
    assert client.post(f"{API}/cameras/9999/start", headers=op).status_code == 404
    assert client.post(f"{API}/cameras/{camera.id}/start", headers=auth_headers["VIEWER"]).status_code == 403


# ---------------------------------------------------------------- restart
def test_data_survives_a_server_restart(settings, db_engine, create_user, sink, camera):
    from fastapi.testclient import TestClient

    from backend.app.main import create_app
    from tests.conftest import login

    create_user()
    iid = confirm(sink, camera)
    with TestClient(create_app(settings)) as first:
        h = login(first, "admin@example.com")
        first.post(f"{API}/incidents/{iid}/operator-actions", headers=h, json={"action": "VERIFY", "notes": "before restart"})
    db_engine.dispose()
    connection.configure_database(settings.database_url)             # a fresh process would reconnect like this
    with TestClient(create_app(settings)) as second:
        h = login(second, "admin@example.com")
        d = second.get(f"{API}/incidents/{iid}", headers=h).json()
        assert d["verification_status"] == "VERIFIED" and d["operator_actions"][0]["operator_notes"] == "before restart"
        assert second.get(f"{API}/incidents/{iid}/evidence/annotated", headers=h).status_code == 200
