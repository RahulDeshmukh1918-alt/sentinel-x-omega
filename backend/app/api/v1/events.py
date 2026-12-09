"""Real-time channel: ``WS /api/v1/ws/events?token=<bearer token>``.

The server pushes small JSON events (``incident.created``, ``incident.updated``, ``alert.created``,
``alert.updated``, ``camera.status``, ``detection``); the dashboard reacts by refetching from the REST API.
Browsers cannot set headers on a WebSocket, so the short-lived bearer token travels as a query parameter
(the same approach as ``?access_token=`` on media endpoints). Nothing is ever sent from the client.
"""
from __future__ import annotations

import asyncio

import jwt
from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from backend.app.core.security import decode_access_token
from backend.app.database.connection import get_session_factory
from backend.app.models import User
from backend.app.services.events import hub

router = APIRouter(tags=["events"])

HEARTBEAT_SECONDS = 25


def _authenticate(token: str | None, settings) -> bool:
    if not token:
        return False
    try:
        user_id = int(decode_access_token(token, settings)["sub"])
    except (jwt.InvalidTokenError, ValueError, KeyError):
        return False
    with get_session_factory()() as session:
        user = session.get(User, user_id)
        return user is not None and user.is_active


@router.websocket("/ws/events")
async def events_socket(ws: WebSocket, token: str | None = None):
    if not await asyncio.to_thread(_authenticate, token, ws.app.state.settings):
        await ws.close(code=4401)  # not authenticated
        return
    await ws.accept()
    sub = hub.subscribe()
    queue = sub[1]
    await ws.send_json({"type": "hello", "subscribers": hub.subscriber_count})

    async def _drain_client() -> None:  # notice disconnects; ignore anything the client sends
        while True:
            await ws.receive_text()

    reader = asyncio.create_task(_drain_client())
    try:
        while not reader.done():
            try:
                message = await asyncio.wait_for(queue.get(), timeout=HEARTBEAT_SECONDS)
            except asyncio.TimeoutError:
                message = {"type": "ping"}
            await ws.send_json(message)
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        reader.cancel()
        hub.unsubscribe(sub)
