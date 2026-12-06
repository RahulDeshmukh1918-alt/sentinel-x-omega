"""Demo controls for the seven-camera smart-city demo (see services/demo_service.py)."""
from __future__ import annotations

from fastapi import APIRouter, Depends
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from backend.app.api.deps import get_app_settings, get_current_user, get_job_manager, require_role
from backend.app.core.config import Settings
from backend.app.core.enums import IncidentSource, UserRole
from backend.app.database.connection import get_db
from backend.app.models import Incident, User
from backend.app.services import demo_service
from backend.app.services.detection_service import DetectionJobManager

router = APIRouter(prefix="/demo", tags=["demo"])


@router.get("/status")
def demo_status(db: Session = Depends(get_db), settings: Settings = Depends(get_app_settings),
                jobs: DetectionJobManager = Depends(get_job_manager), _: User = Depends(get_current_user)) -> dict:
    cams = demo_service.demo_cameras(db)
    ids = [c.id for c in cams]
    incidents = db.scalar(select(func.count(Incident.id)).where(
        Incident.camera_id.in_(ids), Incident.source == IncidentSource.DEMO_HEURISTIC)) if ids else 0
    return {
        "seeded": len(cams) == len(demo_service.DEMO_CAMERAS),
        "cameras": len(cams),
        "monitoring": sum(1 for c in cams if jobs.active_for_camera(c.id)),
        "demo_incidents": incidents or 0,
        "real_accident_clips": all((settings.sample_video_path / s.video).is_file()
                                   for s in demo_service.DEMO_CAMERAS if s.scenario.value == "ROAD_ACCIDENT"),
    }


@router.post("/seed", status_code=200)
def seed(db: Session = Depends(get_db), settings: Settings = Depends(get_app_settings),
         _: User = Depends(require_role(UserRole.OPERATOR))) -> dict:
    """Create the seven demo cameras and their clips if missing (idempotent)."""
    assets = demo_service.ensure_assets(settings)
    cams = demo_service.seed_cameras(db, settings)
    return {"cameras": [c.code for c in cams], **assets}


@router.post("/start", status_code=202)
def start(db: Session = Depends(get_db), settings: Settings = Depends(get_app_settings),
          jobs: DetectionJobManager = Depends(get_job_manager),
          _: User = Depends(require_role(UserRole.OPERATOR))) -> dict:
    """Seed if needed and start monitoring on all seven demo cameras."""
    return demo_service.start_demo(db, settings, jobs)


@router.post("/stop")
def stop(db: Session = Depends(get_db), jobs: DetectionJobManager = Depends(get_job_manager),
         _: User = Depends(require_role(UserRole.OPERATOR))) -> dict:
    return demo_service.stop_demo(db, jobs)


@router.post("/reset")
def reset(db: Session = Depends(get_db), settings: Settings = Depends(get_app_settings),
          jobs: DetectionJobManager = Depends(get_job_manager),
          user: User = Depends(require_role(UserRole.OPERATOR))) -> dict:
    """Stop the demo cameras and delete only demo-detector incidents recorded on them."""
    return demo_service.reset_demo(db, settings, jobs, user.id)
