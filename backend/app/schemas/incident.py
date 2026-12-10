from __future__ import annotations

from enum import Enum

from pydantic import BaseModel, Field, model_validator

from backend.app.core.enums import (
    AlertStatus, AlertType, HazardType, IncidentSource, IncidentStatus, LogStatus, Priority,
    ResponseActionStatus, Severity,
)
from backend.app.schemas.common import ORMModel, UTCDateTime


class ResponseActionOut(ORMModel):
    id: int
    incident_id: int
    recommended_department: str
    recommended_action: str
    priority: Priority
    status: ResponseActionStatus
    dispatch_status: str
    created_at: UTCDateTime


class ResponseDecision(str, Enum):
    """Operator decision on a recommendation. ESCALATED requests a second human review
    and leaves the recommendation's status unchanged. Nothing is ever dispatched."""
    ACCEPTED = "ACCEPTED"
    COMPLETED = "COMPLETED"
    DISMISSED = "DISMISSED"
    ESCALATED = "ESCALATED"


class ResponseDecisionIn(BaseModel):
    decision: ResponseDecision
    note: str | None = Field(default=None, max_length=500)


class AlertOut(ORMModel):
    id: int
    incident_id: int
    alert_type: AlertType
    severity: Severity
    message: str
    channel: str
    status: AlertStatus
    created_at: UTCDateTime
    acknowledged_at: UTCDateTime | None
    acknowledged_by: int | None
    # context of the parent incident (read from the incident row at request time)
    incident_status: IncidentStatus | None = None
    incident_type: HazardType | None = None
    camera_name: str | None = None
    location_name: str | None = None
    camera_id: int | None = None
    camera_code: str | None = None
    latitude: float | None = None
    longitude: float | None = None
    has_location: bool = False          # False -> the feed shows "Location unavailable"; the map skips it
    risk_score: float | None = None
    is_demo: bool = False
    lifecycle: str = "ACTIVE"           # ACTIVE | ACKNOWLEDGED | RESOLVED


class DetectionOut(ORMModel):
    id: int
    incident_id: int | None
    camera_id: int | None
    object_class: str
    raw_label: str | None
    confidence: float
    bbox: list[float]
    frame_number: int
    video_time_s: float | None
    is_demo: bool
    tracker_id: int | None = None
    meta: dict | None = None
    timestamp: UTCDateTime


class AuditEntryOut(ORMModel):
    id: int
    user_id: int | None
    user_name: str | None = None  # None = system (pipeline / background job)
    action: str
    module: str
    status: LogStatus
    message: str
    entity_type: str | None = None
    entity_id: int | None = None
    timestamp: UTCDateTime


class IncidentCreate(BaseModel):
    """Manual incident report by an operator."""
    incident_type: HazardType
    severity: Severity
    description: str | None = Field(default=None, max_length=2000)
    camera_id: int | None = None
    location_id: int | None = None


class IncidentUpdate(BaseModel):
    status: IncidentStatus | None = None
    severity: Severity | None = None
    description: str | None = Field(default=None, max_length=2000)
    # operator's reason for the change (e.g. why it was dismissed); stored in the audit trail only
    note: str | None = Field(default=None, max_length=500)
    # also acknowledge this incident's unacknowledged alerts in the same transaction
    acknowledge_alerts: bool = False

    @model_validator(mode="after")
    def _at_least_one(self) -> "IncidentUpdate":
        if self.status is None and self.severity is None and self.description is None:
            raise ValueError("provide at least one of status, severity, description")
        return self


class IncidentOut(BaseModel):
    id: int
    incident_type: HazardType
    severity: Severity
    risk_score: float | None
    status: IncidentStatus
    source: IncidentSource
    is_demo: bool
    camera_id: int | None
    camera_name: str | None
    camera_code: str | None = None      # e.g. CAM-001 for the seeded demo cameras
    location_id: int | None
    location_name: str | None
    latitude: float | None = None       # the incident's location (the camera's placement for camera incidents)
    longitude: float | None = None
    source_label: str | None
    description: str | None
    detection_timestamp: UTCDateTime
    last_detection_at: UTCDateTime
    peak_confidence: float | None
    frames_observed: int
    resolved_at: UTCDateTime | None = None
    verification_status: str = "UNVERIFIED"
    risk_reasons: list[str] | None = None
    involved_object_ids: list[dict] | None = None
    detection_method: str | None = None
    has_evidence: bool = False
    recommended_action: str | None
    recommended_department: str | None
    created_at: UTCDateTime
    updated_at: UTCDateTime

    @staticmethod
    def suggested_action(actions):
        """Most urgent of the newest recommendation per department (escalations add newer ones), matching
        how the dashboard groups recommendations. Equal priority goes to the department the playbook lists
        first, which is the one stored first."""
        newest = {}
        for a in actions:  # ordered oldest -> newest
            newest[a.recommended_department] = a
        if not newest:
            return None
        order = list(actions)
        return min(newest.values(), key=lambda a: (a.priority.value, order.index(a)))

    @classmethod
    def from_incident(cls, inc) -> "IncidentOut":
        latest = cls.suggested_action(inc.response_actions)
        return cls(
            id=inc.id, incident_type=inc.incident_type, severity=inc.severity, risk_score=inc.risk_score,
            status=inc.status, source=inc.source, is_demo=inc.source == IncidentSource.DEMO_HEURISTIC,
            camera_id=inc.camera_id, camera_name=inc.camera.name if inc.camera else None,
            camera_code=inc.camera.code if inc.camera else None,
            location_id=inc.location_id, location_name=inc.location.name if inc.location else None,
            latitude=inc.location.latitude if inc.location else None,
            longitude=inc.location.longitude if inc.location else None,
            source_label=inc.source_label, description=inc.description,
            detection_timestamp=inc.detection_timestamp, last_detection_at=inc.last_detection_at,
            peak_confidence=inc.peak_confidence, frames_observed=inc.frames_observed,
            resolved_at=inc.resolved_at, verification_status=inc.verification_status,
            risk_reasons=inc.risk_reasons, involved_object_ids=inc.involved_object_ids,
            detection_method=inc.detection_method, has_evidence=bool(inc.evidence),
            recommended_action=latest.recommended_action if latest else None,
            recommended_department=latest.recommended_department if latest else None,
            created_at=inc.created_at, updated_at=inc.updated_at,
        )


class IncidentDetail(IncidentOut):
    detections: list[DetectionOut]
    alerts: list[AlertOut]
    response_actions: list[ResponseActionOut]
    history: list[AuditEntryOut]
    tracked_objects: list[dict] = []
    evidence: list[dict] = []
    operator_actions: list[dict] = []
