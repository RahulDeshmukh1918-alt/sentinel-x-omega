"""Database engine / session management.

SQLite is the default for the local prototype; set ``DATABASE_URL`` to a
PostgreSQL URL (``postgresql+psycopg://user:pw@host/db``) for deployment.
"""
from __future__ import annotations

import logging
import shutil
from collections.abc import Iterator
from pathlib import Path

from sqlalchemy import create_engine, event, inspect, text
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from backend.app.core.config import PROJECT_ROOT, get_settings

logger = logging.getLogger(__name__)
_engine: Engine | None = None
_session_factory: sessionmaker[Session] | None = None


def _normalise_sqlite_url(url: str) -> str:
    """Make relative SQLite paths relative to the project root and create the folder."""
    prefix = "sqlite:///"
    if not url.startswith(prefix) or ":memory:" in url:
        return url
    raw = url[len(prefix):]
    path = Path(raw)
    if not path.is_absolute():
        path = (PROJECT_ROOT / path).resolve()
    path.parent.mkdir(parents=True, exist_ok=True)
    return f"{prefix}{path.as_posix()}"


def build_engine(url: str, *, in_memory_shared: bool = False) -> Engine:
    url = _normalise_sqlite_url(url)
    kwargs: dict = {"future": True, "pool_pre_ping": True}
    is_sqlite = url.startswith("sqlite")
    if is_sqlite:
        # background detection threads use their own sessions
        kwargs["connect_args"] = {"check_same_thread": False, "timeout": 30}
        if in_memory_shared or ":memory:" in url:
            kwargs["poolclass"] = StaticPool
    engine = create_engine(url, **kwargs)

    if is_sqlite:
        @event.listens_for(engine, "connect")
        def _sqlite_pragmas(dbapi_conn, _record):  # pragma: no cover - trivial
            cur = dbapi_conn.cursor()
            cur.execute("PRAGMA foreign_keys=ON")
            if ":memory:" not in url:
                cur.execute("PRAGMA journal_mode=WAL")
            cur.close()

    return engine


def configure_database(url: str | None = None) -> Engine:
    """(Re)configure the global engine. Tests call this with an in-memory URL."""
    global _engine, _session_factory
    if _engine is not None:
        _engine.dispose()
    _engine = build_engine(url or get_settings().database_url)
    _session_factory = sessionmaker(bind=_engine, autoflush=False, expire_on_commit=False)
    return _engine


def get_engine() -> Engine:
    if _engine is None:
        configure_database()
    assert _engine is not None
    return _engine


def get_session_factory() -> sessionmaker[Session]:
    if _session_factory is None:
        configure_database()
    assert _session_factory is not None
    return _session_factory


def get_db() -> Iterator[Session]:
    """FastAPI dependency: one session per request."""
    session = get_session_factory()()
    try:
        yield session
    finally:
        session.close()


def init_db() -> None:
    """Create all tables (idempotent). For schema changes in production, use Alembic."""
    from backend.app import models  # noqa: F401  (registers tables)

    models.Base.metadata.create_all(bind=get_engine())
    _add_missing_columns()
    _allow_under_review_status()


# Columns added after the first release. create_all() never alters an existing table, so databases created by an
# earlier version get these added in place (additive and idempotent; SQLite and other SQL dialects accept the DDL).
_ADDED_COLUMNS = {
    "cameras": {
        "code": "VARCHAR(20)",
        "scenario": "VARCHAR(32)",
        "is_demo": "BOOLEAN NOT NULL DEFAULT 0",
        "detection_enabled": "BOOLEAN NOT NULL DEFAULT 1",
        "hazard_types": "VARCHAR(255)",
    },
    "incidents": {
        "resolved_at": "DATETIME",
        "verification_status": "VARCHAR(20) NOT NULL DEFAULT 'UNVERIFIED'",
        "risk_reasons": "JSON",
        "involved_object_ids": "JSON",
        "detection_method": "VARCHAR(200)",
    },
    "detections": {
        "tracker_id": "INTEGER",
        "meta": "JSON",
    },
}


def _add_missing_columns() -> None:
    engine = get_engine()
    inspector = inspect(engine)
    for table, columns in _ADDED_COLUMNS.items():
        if not inspector.has_table(table):
            continue
        existing = {c["name"] for c in inspector.get_columns(table)}
        with engine.begin() as conn:
            for name, ddl in columns.items():
                if name not in existing:
                    conn.execute(text(f"ALTER TABLE {table} ADD COLUMN {name} {ddl}"))
            if table == "cameras":
                conn.execute(text("CREATE UNIQUE INDEX IF NOT EXISTS ix_cameras_code ON cameras (code)"))


def _allow_under_review_status() -> None:
    """SQLite databases created before the UNDER_REVIEW status carry a CHECK that rejects it. Relaxing a CHECK does not
    change the stored rows, so the table text is edited in place (SQLite's documented ``writable_schema`` route) after a
    one-off file backup. Idempotent; other databases are created with the new constraint or need a manual ALTER."""
    engine = get_engine()
    if engine.dialect.name != "sqlite":
        return
    raw = engine.raw_connection()
    try:
        cur = raw.cursor()
        row = cur.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name='incidents'").fetchone()
        if row is None or "UNDER_REVIEW" in row[0] or "'FALSE_ALARM')" not in row[0]:
            return
        db_file = engine.url.database
        if db_file and db_file != ":memory:" and Path(db_file).is_file():
            backup = Path(db_file).with_name(Path(db_file).name + ".pre-under-review.bak")
            if not backup.exists():
                shutil.copy2(db_file, backup)
        version = cur.execute("PRAGMA schema_version").fetchone()[0]
        cur.execute("PRAGMA writable_schema=ON")
        cur.execute("UPDATE sqlite_master SET sql = replace(sql, \"'IN_PROGRESS', 'RESOLVED', 'FALSE_ALARM')\", "
                    "\"'IN_PROGRESS', 'RESOLVED', 'FALSE_ALARM', 'UNDER_REVIEW')\") "
                    "WHERE type='table' AND name='incidents'")
        cur.execute(f"PRAGMA schema_version={int(version) + 1}")
        cur.execute("PRAGMA writable_schema=OFF")
        raw.commit()
        if cur.execute("PRAGMA integrity_check").fetchone()[0] != "ok":  # pragma: no cover - defensive
            logger.error("integrity check failed after relaxing the incident status constraint")
    finally:
        raw.close()


def check_database() -> bool:
    try:
        with get_engine().connect() as conn:
            conn.execute(text("SELECT 1"))
        return True
    except Exception:  # pragma: no cover - reported via /health
        return False
