"""In-process event hub behind the dashboard's WebSocket (``GET /api/v1/ws/events``).

Detection worker threads and request handlers call ``hub.publish(...)``; every connected dashboard gets the
message and refetches the affected data from the REST API. Events carry only ids and small facts (never
credentials or camera URLs), so the database stays the single source of truth. A client that is slow or gone
is dropped; publishing never blocks or raises.
"""
from __future__ import annotations

import asyncio
import logging
import threading
from datetime import datetime, timezone

logger = logging.getLogger(__name__)

QUEUE_SIZE = 200


class EventHub:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._subs: set[tuple[asyncio.AbstractEventLoop, asyncio.Queue]] = set()

    def subscribe(self) -> tuple[asyncio.AbstractEventLoop, asyncio.Queue]:
        sub = (asyncio.get_running_loop(), asyncio.Queue(maxsize=QUEUE_SIZE))
        with self._lock:
            self._subs.add(sub)
        return sub

    def unsubscribe(self, sub) -> None:
        with self._lock:
            self._subs.discard(sub)

    @property
    def subscriber_count(self) -> int:
        return len(self._subs)

    def publish(self, event_type: str, **data) -> None:
        message = {"type": event_type, "at": datetime.now(timezone.utc).isoformat(), **data}
        with self._lock:
            subs = list(self._subs)
        for loop, queue in subs:
            try:
                loop.call_soon_threadsafe(self._offer, queue, message)
            except RuntimeError:  # that client's event loop has closed
                self.unsubscribe((loop, queue))

    @staticmethod
    def _offer(queue: asyncio.Queue, message: dict) -> None:
        try:
            queue.put_nowait(message)
        except asyncio.QueueFull:  # slow client: drop the oldest event, keep the newest
            try:
                queue.get_nowait()
                queue.put_nowait(message)
            except (asyncio.QueueEmpty, asyncio.QueueFull):
                pass


hub = EventHub()
