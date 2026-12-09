"""Human-readable names for enum values and record ids, shared by every message the backend stores
(alerts, audit trail, incident descriptions). Keep in step with ``label()`` / ``incId()`` in
``frontend/js/dashboard.js`` so the dashboard and stored text use the same vocabulary."""
from __future__ import annotations

from enum import Enum

_SPECIAL = {
    "ROAD_ACCIDENT": "Road accident",
    "ELECTRICAL_SPARK": "Electrical spark",
    "PERSON_FALL": "Person fall",
    "FALSE_ALARM": "Dismissed",
    "IN_PROGRESS": "Responding",
    "UNDER_REVIEW": "Under review",
    "OPEN": "Detected",
    "MANUAL_REPORT": "Manual report",
    "INCIDENT_CREATED": "New incident",
    "SEVERITY_ESCALATED": "Severity escalated",
    "DEMO_HEURISTIC": "Demo detector",
}


def label(value: Enum | str | None) -> str:
    """``ROAD_ACCIDENT`` -> ``Road accident``; ``HIGH`` -> ``High``."""
    if value is None:
        return "—"
    raw = value.value if isinstance(value, Enum) else str(value)
    return _SPECIAL.get(raw, raw.replace("_", " ").capitalize())


def incident_ref(incident_id: int | None) -> str:
    """``3`` -> ``INC-00003`` (same format as the dashboard)."""
    return "INC-?" if incident_id is None else f"INC-{incident_id:05d}"


def change(old: Enum | str | None, new: Enum | str | None) -> str:
    """``Detected → Resolved``."""
    return f"{label(old)} → {label(new)}"
