"""Operator workflow added for the dashboard: dismissal reasons, acknowledging alerts together with
an incident status change, decisions on response recommendations, alert context and summary figures."""
from __future__ import annotations

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("sqlalchemy")

API = "/api/v1"


def _report(client, headers, hazard="ROAD_ACCIDENT", severity="HIGH"):
    res = client.post(f"{API}/incidents", headers=headers, json={"incident_type": hazard, "severity": severity})
    assert res.status_code == 201, res.text
    return res.json()


def test_dismiss_records_reason_and_acknowledges_alerts(client, auth_headers):
    op = auth_headers["OPERATOR"]
    inc = _report(client, op)
    res = client.patch(f"{API}/incidents/{inc['id']}", headers=op,
                       json={"status": "FALSE_ALARM", "note": "reflection on a shop sign", "acknowledge_alerts": True})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["status"] == "FALSE_ALARM"
    assert all(a["status"] == "ACKNOWLEDGED" and a["acknowledged_by"] for a in body["alerts"])
    update = next(h for h in body["history"] if h["action"] == "INCIDENT_UPDATED")
    assert "Detected → False alarm" in update["message"] and "reason: reflection on a shop sign" in update["message"]
    assert any(h["action"] == "ALERT_ACKNOWLEDGED" for h in body["history"])

    summary = client.get(f"{API}/dashboard/summary", headers=op).json()
    assert summary["alert_states"] == {"active": 0, "acknowledged": 0, "dismissed": 1}

    dismissed = client.get(f"{API}/alerts", headers=op, params={"incident_status": "FALSE_ALARM"}).json()
    assert dismissed["total"] == 1
    alert = dismissed["items"][0]
    assert alert["incident_status"] == "FALSE_ALARM" and alert["incident_type"] == "ROAD_ACCIDENT"


def test_status_change_without_flag_leaves_alerts_unacknowledged(client, auth_headers):
    op = auth_headers["OPERATOR"]
    inc = _report(client, op, "SMOKE", "MEDIUM")
    body = client.patch(f"{API}/incidents/{inc['id']}", headers=op, json={"status": "ACKNOWLEDGED"}).json()
    assert body["status"] == "ACKNOWLEDGED"
    assert all(a["status"] == "UNACKNOWLEDGED" for a in body["alerts"])
    s = client.get(f"{API}/dashboard/summary", headers=op).json()
    assert s["alert_states"] == {"active": 1, "acknowledged": 0, "dismissed": 0}


def test_note_alone_is_not_an_update(client, auth_headers):
    op = auth_headers["OPERATOR"]
    inc = _report(client, op)
    res = client.patch(f"{API}/incidents/{inc['id']}", headers=op, json={"note": "just a note"})
    assert res.status_code == 422


def test_response_decisions_are_persisted_and_audited(client, auth_headers):
    op = auth_headers["OPERATOR"]
    inc = _report(client, op)  # ROAD_ACCIDENT HIGH -> Ambulance / EMS + Traffic Police
    ems, police = inc["response_actions"]
    url = f"{API}/incidents/{inc['id']}/response-actions"

    assert client.patch(f"{url}/{ems['id']}", headers=auth_headers["VIEWER"],
                        json={"decision": "ACCEPTED"}).status_code == 403

    res = client.patch(f"{url}/{ems['id']}", headers=op, json={"decision": "ESCALATED", "note": "check with supervisor"})
    assert res.status_code == 200, res.text
    actions = {a["id"]: a for a in res.json()["response_actions"]}
    assert actions[ems["id"]]["status"] == "RECOMMENDED"  # escalation does not change the decision state
    esc = [h for h in res.json()["history"] if h["action"] == "RESPONSE_ESCALATED"]
    assert esc and esc[0]["status"] == "WARNING" and "check with supervisor" in esc[0]["message"]

    res = client.patch(f"{url}/{ems['id']}", headers=op, json={"decision": "ACCEPTED"})
    assert res.json()["response_actions"][0]["status"] == "ACCEPTED"
    res = client.patch(f"{url}/{ems['id']}", headers=op, json={"decision": "COMPLETED"})
    done = {a["id"]: a for a in res.json()["response_actions"]}[ems["id"]]
    assert done["status"] == "COMPLETED" and done["dispatch_status"] == "NOT_DISPATCHED"

    # final states cannot change and cannot be escalated
    again = client.patch(f"{url}/{ems['id']}", headers=op, json={"decision": "DISMISSED"})
    assert again.status_code == 409 and again.json()["error"]["code"] == "INVALID_RESPONSE_TRANSITION"
    again = client.patch(f"{url}/{ems['id']}", headers=op, json={"decision": "ESCALATED"})
    assert again.status_code == 409 and again.json()["error"]["code"] == "RESPONSE_ALREADY_DECIDED"

    res = client.patch(f"{url}/{police['id']}", headers=op, json={"decision": "DISMISSED", "note": "road is clear"})
    assert {a["id"]: a for a in res.json()["response_actions"]}[police["id"]]["status"] == "DISMISSED"

    actions_logged = [h["action"] for h in res.json()["history"]]
    for expected in ("RESPONSE_ESCALATED", "RESPONSE_ACCEPTED", "RESPONSE_COMPLETED", "RESPONSE_DISMISSED"):
        assert expected in actions_logged

    # wrong incident / unknown action / bad decision
    other = _report(client, op, "FIRE", "LOW")
    assert client.patch(f"{API}/incidents/{other['id']}/response-actions/{police['id']}", headers=op,
                        json={"decision": "ACCEPTED"}).status_code == 404
    assert client.patch(f"{url}/999999", headers=op, json={"decision": "ACCEPTED"}).status_code == 404
    assert client.patch(f"{url}/{police['id']}", headers=op, json={"decision": "DISPATCH"}).status_code == 422


def test_summary_average_confidence_ignores_manual_reports(client, auth_headers):
    op = auth_headers["OPERATOR"]
    _report(client, op)
    s = client.get(f"{API}/dashboard/summary", headers=op).json()
    assert s["average_peak_confidence"] is None  # manual reports have no model confidence


# ---------------------------------------------------------------- evidence frames and real-time file playback
def test_confirmed_incident_stores_evidence_frame(tmp_path, sample_dir, sample_video, create_user, db_engine):
    from tests.conftest import build_client, login, make_settings, wait_for_job

    settings = make_settings(tmp_path, sample_dir, evidence_dir=str(tmp_path / "evidence"))
    with build_client(settings) as client:
        headers = login(client, create_user().email)
        cam = client.post(f"{API}/cameras", headers=headers,
                          json={"name": "demo", "source_type": "FILE", "source_uri": sample_video.name}).json()
        job = client.post(f"{API}/detection/start", headers=headers, json={"camera_id": cam["id"]}).json()
        job = wait_for_job(client, headers, job["id"])
        assert job["status"] == "COMPLETED" and len(job["incident_ids"]) == 1
        incident_id = job["incident_ids"][0]

        res = client.get(f"{API}/incidents/{incident_id}/evidence", headers=headers)
        assert res.status_code == 200 and res.headers["content-type"] == "image/jpeg"
        assert res.content[:2] == b"\xff\xd8"  # JPEG
        assert (tmp_path / "evidence" / f"incident_{incident_id}.jpg").is_file()
        assert client.get(f"{API}/incidents/{incident_id}/evidence").status_code == 401

        manual = _report(client, headers)
        miss = client.get(f"{API}/incidents/{manual['id']}/evidence", headers=headers)
        assert miss.status_code == 404 and miss.json()["error"]["code"] == "EVIDENCE_NOT_AVAILABLE"
        assert client.get(f"{API}/incidents/99999/evidence", headers=headers).status_code == 404


def test_file_playback_realtime_paces_jobs(tmp_path, sample_dir, create_user, db_engine):
    import time

    from scripts.setup.generate_sample_video import generate
    from tests.conftest import build_client, login, make_settings, wait_for_job

    clip = generate(sample_dir / "two_second_clip.mp4", seconds=2.0, fire_start=5.0, fire_end=6.0, flash_at=None)
    settings = make_settings(tmp_path, sample_dir, file_playback_realtime="true")
    with build_client(settings) as client:
        headers = login(client, create_user().email)
        cam = client.post(f"{API}/cameras", headers=headers,
                          json={"name": "paced", "source_type": "FILE", "source_uri": clip.name}).json()
        started = time.monotonic()
        job = client.post(f"{API}/detection/start", headers=headers, json={"camera_id": cam["id"]}).json()
        job = wait_for_job(client, headers, job["id"])
        elapsed = time.monotonic() - started
        assert job["status"] == "COMPLETED" and job["incident_ids"] == []
        assert elapsed >= 1.5, f"2 s clip finished in {elapsed:.2f}s; real-time pacing not applied"


# ---------------------------------------------------------------- road accident demo, hazard choice, upload location
@pytest.fixture(scope="module")
def accident_clip(tmp_path_factory):
    from scripts.setup.generate_accident_video import generate as generate_accident

    return generate_accident(tmp_path_factory.mktemp("acc") / "junction.mp4")


def _upload(client, headers, path, **form):
    with open(path, "rb") as fh:
        return client.post(f"{API}/detection/analyze", headers=headers, files={"file": (path.name, fh, "video/mp4")},
                           data={k: str(v) for k, v in form.items()})


def test_upload_accident_clip_placed_at_chosen_location(client, auth_headers, accident_clip):
    from tests.conftest import wait_for_job

    op = auth_headers["OPERATOR"]
    admin = auth_headers["ADMIN"]
    loc = client.post(f"{API}/locations", headers=admin,
                      json={"name": "Junction", "latitude": 18.4575, "longitude": 73.8579}).json()
    res = _upload(client, op, accident_clip, hazard_type="ROAD_ACCIDENT", location_id=loc["id"])
    assert res.status_code == 202, res.text
    assert res.json()["hazards"] == ["ROAD_ACCIDENT"] and res.json()["location_id"] == loc["id"]
    job = wait_for_job(client, op, res.json()["id"])
    assert job["status"] == "COMPLETED" and len(job["incident_ids"]) == 1
    inc = client.get(f"{API}/incidents/{job['incident_ids'][0]}", headers=op).json()
    assert inc["incident_type"] == "ROAD_ACCIDENT" and inc["is_demo"]
    assert inc["camera_id"] is None and inc["location_id"] == loc["id"]  # placed where the operator said
    assert {a["recommended_department"] for a in inc["response_actions"]} >= {"Ambulance / EMS"}

    # the same clip analysed for FIRE only produces nothing
    res = _upload(client, op, accident_clip, hazard_type="FIRE")
    assert wait_for_job(client, op, res.json()["id"])["incident_ids"] == []

    # alert hazard filter
    acc = client.get(f"{API}/alerts", headers=op, params={"hazard_type": "ROAD_ACCIDENT"}).json()
    assert acc["total"] >= 1 and all(a["incident_type"] == "ROAD_ACCIDENT" for a in acc["items"])
    assert client.get(f"{API}/alerts", headers=op, params={"hazard_type": "FIRE"}).json()["total"] == 0


def test_upload_rejects_unsupported_hazard_and_unknown_location(client, auth_headers, accident_clip):
    op = auth_headers["OPERATOR"]
    res = _upload(client, op, accident_clip, hazard_type="PERSON_FALL")
    assert res.status_code == 422 and res.json()["error"]["code"] == "HAZARD_NOT_SUPPORTED"
    assert set(res.json()["error"]["details"]["supported_hazards"]) == {"FIRE", "ROAD_ACCIDENT", "SMOKE", "ELECTRICAL_SPARK"}
    res = _upload(client, op, accident_clip, location_id=99999)
    assert res.status_code == 404
    bad = client.get(f"{API}/alerts", headers=op, params={"hazard_type": "VOLCANO"})
    assert bad.status_code == 422


def test_suggested_department_is_most_urgent_recommendation(client, auth_headers):
    op = auth_headers["OPERATOR"]
    inc = _report(client, op)  # ROAD_ACCIDENT HIGH -> Ambulance / EMS then Traffic Police, both P2
    assert [a["recommended_department"] for a in inc["response_actions"]] == ["Ambulance / EMS", "Traffic Police"]
    assert {a["priority"] for a in inc["response_actions"]} == {"P2"}
    assert inc["recommended_department"] == "Ambulance / EMS"  # the playbook's primary, not the last one stored
    listed = client.get(f"{API}/incidents", headers=op).json()["items"]
    assert next(i for i in listed if i["id"] == inc["id"])["recommended_department"] == "Ambulance / EMS"


class _RejectEverything:
    """Stand-in for the team accident classifier that rejects every collision candidate."""
    threshold = 0.84

    def __init__(self):
        self.calls = 0

    def score(self, crops):
        self.calls += 1
        return [0.0] * len(crops)


def test_synthetic_clip_camera_skips_accident_classifier_but_uploads_use_it(client, auth_headers, accident_clip, sample_dir):
    import shutil

    from tests.conftest import wait_for_job

    op, admin = auth_headers["OPERATOR"], auth_headers["ADMIN"]
    detector, _ = client.app.state.job_manager.provider.get()
    clf = detector.classifier = _RejectEverything()
    shutil.copyfile(accident_clip, sample_dir / "synthetic_accident_demo.mp4")   # in ACCIDENT_CLASSIFIER_SKIP_SOURCES
    shutil.copyfile(accident_clip, sample_dir / "junction_for_camera.mp4")        # same footage, not listed

    # an upload goes through the classifier, which rejects the crash -> no incident
    res = _upload(client, op, accident_clip, hazard_type="ROAD_ACCIDENT")
    job = wait_for_job(client, op, res.json()["id"])
    assert job["accident_classifier_used"] is True and job["incident_ids"] == [] and clf.calls > 0

    # a camera playing the computer-generated sample crash skips the classifier -> heuristic only -> incident
    calls_before = clf.calls
    cam = client.post(f"{API}/cameras", headers=admin, json={
        "name": "Highway Junction", "source_type": "FILE", "source_uri": "synthetic_accident_demo.mp4"}).json()
    res = client.post(f"{API}/detection/start", headers=op, json={"camera_id": cam["id"]})
    assert res.status_code == 202, res.text
    job = wait_for_job(client, op, res.json()["id"])
    assert job["accident_classifier_used"] is False and clf.calls == calls_before
    assert len(job["incident_ids"]) == 1
    inc = client.get(f"{API}/incidents/{job['incident_ids'][0]}", headers=op).json()
    assert inc["incident_type"] == "ROAD_ACCIDENT" and inc["camera_id"] == cam["id"]

    # any other source keeps the classifier (whatever the camera is called)
    other = client.post(f"{API}/cameras", headers=admin, json={
        "name": "Ring Road", "source_type": "FILE", "source_uri": "junction_for_camera.mp4"}).json()
    job = wait_for_job(client, op, client.post(f"{API}/detection/start", headers=op,
                                               json={"camera_id": other["id"]}).json()["id"])
    assert job["accident_classifier_used"] is True and job["incident_ids"] == []


def test_camera_hazards_setting_limits_what_a_camera_reports(client, auth_headers, sample_video):
    """CAMERA_HAZARDS (default "Highway Junction=ROAD_ACCIDENT"): started without a choice, that camera
    reports only road accidents, so the fire-colour heuristic cannot raise a fire there. Others report all."""
    from tests.conftest import wait_for_job

    op, admin = auth_headers["OPERATOR"], auth_headers["ADMIN"]
    junction = client.post(f"{API}/cameras", headers=admin, json={
        "name": "Highway Junction", "source_type": "FILE", "source_uri": sample_video.name}).json()
    job = wait_for_job(client, op, client.post(f"{API}/detection/start", headers=op,
                                               json={"camera_id": junction["id"]}).json()["id"])
    assert job["hazards"] == ["ROAD_ACCIDENT"] and job["incident_ids"] == []   # the clip only has a fire

    # an explicit choice still wins
    job = wait_for_job(client, op, client.post(f"{API}/detection/start", headers=op,
                                               json={"camera_id": junction["id"], "hazards": ["FIRE"]}).json()["id"])
    assert job["hazards"] == ["FIRE"] and len(job["incident_ids"]) == 1

    other = client.post(f"{API}/cameras", headers=admin, json={
        "name": "Main Gate", "source_type": "FILE", "source_uri": sample_video.name}).json()
    job = wait_for_job(client, op, client.post(f"{API}/detection/start", headers=op,
                                               json={"camera_id": other["id"]}).json()["id"])
    assert job["hazards"] is None
