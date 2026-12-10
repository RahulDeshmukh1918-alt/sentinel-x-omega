"""Persistence for the vision engine: evidence files + tracked objects + explanation on top of the existing sink.

``VisionIncidentSink`` extends ``DatabaseIncidentSink``; incident creation, de-duplication (cooldown), alerts and
audit logging are the existing code. After an incident is created it additionally

* saves original + annotated frames and ``metadata.json`` under ``data/incidents/YYYY/MM/DD/INC-XXXXXXXX/``
  (once per incident: later events merged into the same incident never create more screenshots),
* stores the risk reasons, involved object ids and detection method on the incident,
* records the tracked objects (vehicle / fire / smoke ids) that took part,
* schedules a pre/post-event video clip.
"""
from __future__ import annotations

import logging
from datetime import datetime, timezone

from sqlalchemy import select

from backend.app.ai.postprocessor import EventKind, TrackEvent
from backend.app.core.enums import HazardType
from backend.app.models import Camera, Incident, IncidentEvidence, TrackedObject
from backend.app.models.base import utcnow
from backend.app.services.events import hub
from backend.app.services.incident_workflow import _WRITE_LOCK, DatabaseIncidentSink
from backend.app.services.pipeline import SourceContext
from backend.app.services.risk_service import RiskAssessment
from backend.app.vision.evidence import EvidenceStore, incident_code

logger = logging.getLogger(__name__)

DETECTION_METHODS = {
    HazardType.ROAD_ACCIDENT: "YOLO vehicle detection + ByteTrack + rule-based collision candidate (not a validated classifier)",
    HazardType.FIRE: "trained fire/smoke YOLO model + ByteTrack",
    HazardType.SMOKE: "trained fire/smoke YOLO model + ByteTrack",
}


def involved_objects(event: TrackEvent, ctx: SourceContext) -> list[dict]:
    """Tracker objects behind an event: vehicles of an accident candidate, or the fire/smoke region."""
    metas = [s.meta for s in event.samples if s.meta]
    out: dict[int, dict] = {}
    for m in metas:
        if event.hazard_type == HazardType.ROAD_ACCIDENT:
            for i, c in zip(m.get("vehicle_ids", []), m.get("vehicle_classes", []), strict=False):
                out.setdefault(int(i), {"tracker_id": int(i), "class": c})
        elif m.get("track_id") is not None:
            out.setdefault(int(m["track_id"]), {"tracker_id": int(m["track_id"]), "class": event.hazard_type.value.lower()})
    return list(out.values())


class VisionIncidentSink(DatabaseIncidentSink):
    def __init__(self, session_factory, dedup_window_seconds: int, store: EvidenceStore, detector_name: str = ""):
        super().__init__(session_factory, dedup_window_seconds)
        self.store = store
        self.detector_name = detector_name

    # ------------------------------------------------------------------
    def on_confirmed(self, ctx: SourceContext, event: TrackEvent, risk: RiskAssessment, recommendations) -> int | None:
        incident_id = super().on_confirmed(ctx, event, risk, recommendations)
        if incident_id is not None and getattr(ctx, "frame", None) is not None:
            try:
                self._record_vision(ctx, event, risk, incident_id)
            except Exception:
                logger.exception("could not save vision evidence for incident %s", incident_id)
                self._log_failure(f"incident {incident_id}: evidence could not be saved")
        return incident_id

    def on_updated(self, ctx: SourceContext, event: TrackEvent, risk: RiskAssessment, incident_id: int) -> None:
        super().on_updated(ctx, event, risk, incident_id)
        if not risk.reasons:
            return
        with _WRITE_LOCK, self.session_factory() as session:
            try:
                inc = session.get(Incident, incident_id)
                if inc is not None and risk.score >= (inc.risk_score or 0):
                    inc.risk_reasons = list(risk.reasons)
                    inc.involved_object_ids = involved_objects(event, ctx) or inc.involved_object_ids
                    self._touch_objects(session, inc, event, ctx)
                    session.commit()
            except Exception:
                session.rollback()
                logger.exception("could not update vision details of incident %s", incident_id)

    # ------------------------------------------------------------------
    def _record_vision(self, ctx: SourceContext, event: TrackEvent, risk: RiskAssessment, incident_id: int) -> None:
        now = utcnow()
        objects = involved_objects(event, ctx)
        with _WRITE_LOCK, self.session_factory() as session:
            inc = session.get(Incident, incident_id)
            if inc is None:
                return
            # the stored explanation must belong to the stored (peak) score: a weaker event merged into this incident
            # must not overwrite the reasons of the stronger one
            if risk.reasons and risk.score >= (inc.risk_score or 0):
                inc.risk_reasons = list(risk.reasons)
                inc.involved_object_ids = objects or inc.involved_object_ids
            inc.detection_method = DETECTION_METHODS.get(event.hazard_type, self.detector_name)[:200]
            self._touch_objects(session, inc, event, ctx)
            existing = session.scalars(select(IncidentEvidence).where(IncidentEvidence.incident_id == incident_id)).first()
            if existing is not None:      # a continuing incident: its evidence was captured when it started
                session.commit()
                return
            camera = session.get(Camera, inc.camera_id) if inc.camera_id else None
            loc = camera.location if camera and camera.location else (inc.location if inc.location_id else None)
            meta = {
                "incident_id": incident_id, "incident_code": incident_code(incident_id),
                "hazard_type": event.hazard_type.value, "confidence": round(event.max_confidence, 4),
                "confidence_note": ("rule score, not a probability" if event.hazard_type == HazardType.ROAD_ACCIDENT
                                    else "model confidence"),
                "risk_score": risk.score, "severity": risk.severity.value, "risk_reasons": list(risk.reasons),
                "detected_at": now.isoformat(), "video_time_s": ctx.time_s, "frame_index": ctx.frame_index,
                "camera": ({"id": camera.id, "name": camera.name, "source_type": camera.source_type.value}
                           if camera else None),
                "source": ctx.source_label,
                "location": ({"name": loc.name, "latitude": loc.latitude, "longitude": loc.longitude}
                             if loc else None),
                "detection_method": inc.detection_method,
                "bounding_boxes": [{"bbox": [round(v, 1) for v in s.bbox], "confidence": round(s.confidence, 4),
                                    "label": s.raw_label, "frame": s.frame_index} for s in event.samples[:5]],
                "involved_objects": objects,
                "tracked_objects_at_capture": (ctx.analysis or {}).get("tracks", []),
                "evidence_summary": [s.meta.get("reasons") or s.meta for s in event.samples[:1] if s.meta],
            }
            paths = self.store.save(incident_id, ctx.frame, ctx.annotated if ctx.annotated is not None else ctx.frame,
                                    meta, when=now)
            session.add(IncidentEvidence(incident_id=incident_id, original_image_path=paths["original"],
                                         annotated_image_path=paths["annotated"], metadata_path=paths["metadata"]))
            session.commit()
        hub.publish("incident.evidence", incident_id=incident_id, camera_id=ctx.camera_id)
        rec = getattr(ctx, "recorder", None)
        if rec is not None:
            clip_target = self.store.clip_path(incident_id, now)
            rec.trigger(incident_id, ctx.time_s, clip_target, lambda p, i=incident_id: self._clip_done(i, p))

    def _clip_done(self, incident_id: int, path) -> None:
        if path is None:
            return
        with _WRITE_LOCK, self.session_factory() as session:
            ev = session.scalars(select(IncidentEvidence).where(IncidentEvidence.incident_id == incident_id)).first()
            if ev is not None:
                ev.video_clip_path = path.relative_to(self.store.root).as_posix()
                session.commit()
        hub.publish("incident.evidence", incident_id=incident_id, clip=True)

    def _touch_objects(self, session, inc: Incident, event: TrackEvent, ctx: SourceContext) -> None:
        """Create / refresh the TrackedObject rows of this incident with what the tracker knows right now."""
        now = utcnow()
        by_id = {t["track_id"]: t for t in (ctx.analysis or {}).get("tracks", [])}
        known = {o.tracker_id: o for o in inc.tracked_objects}
        for o in involved_objects(event, ctx):
            tid = o["tracker_id"]
            info = by_id.get(tid, {})
            meta = {k: info[k] for k in ("direction", "duration_s", "flags", "bbox", "position", "trend", "area_ratio",
                                         "speed_frame_widths_per_s", "status") if k in info}
            meta["video_time_s"] = ctx.time_s
            meta["note"] = "image-space motion only; no calibrated real-world speed"
            row = known.get(tid)
            if row is None:
                session.add(TrackedObject(incident=inc, camera_id=inc.camera_id, tracker_id=tid,
                                          object_class=o["class"], first_seen=now, last_seen=now,
                                          tracking_metadata=meta))
            else:
                row.last_seen = now
                row.tracking_metadata = {**(row.tracking_metadata or {}), **meta}
