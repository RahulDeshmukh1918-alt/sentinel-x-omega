from fastapi import APIRouter

from backend.app.api.v1 import activity, alerts, auth, cameras, analytics, dashboard, demo, detection, events, health, incidents, system, vision

api_router = APIRouter(prefix="/api/v1")
for module in (health, auth, cameras, detection, demo, incidents, alerts, dashboard, analytics, system, events, activity, vision):
    api_router.include_router(module.router)
