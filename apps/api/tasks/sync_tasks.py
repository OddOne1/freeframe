"""Celery side of server-to-server backup (docs/server-sync.md).

Both tasks run on their own `sync` queue, consumed by the `sync_worker`
container at concurrency 1. Not `transcoding`: a push run holds its slot
for up to `SYNC_PUSH_RUN_SECONDS` while it streams originals over a hotel
uplink, and that must never stop the satellite transcoding the footage
being ingested at the same time.

* `sync_push_tick` (beat, every minute) — on a satellite, one push run.
  On a primary, or a server with no pairing, it finds nothing and returns.
  A Redis lock keeps it to one run at a time, whatever beat does.
* `verify_incoming_file` — on a primary, hash one received file and
  accept or reject it.
"""
import logging
import threading
import uuid

from celery.exceptions import SoftTimeLimitExceeded

from ..config import settings
from ..database import SessionLocal
from ..services.redis_service import get_redis
from .celery_app import celery_app

logger = logging.getLogger(__name__)

PUSH_LOCK_KEY = "sync:push:lock"
_LOCK_TTL = 120


class _PushLock:
    """Held for a whole push run, refreshed in the background.

    The TTL is short and refreshed, so a worker killed mid-run (the
    satellite being unplugged is the NORMAL case here) frees the lock
    within two minutes rather than blocking the next boot's runs.
    """

    def __init__(self):
        self.token = uuid.uuid4().hex
        self._stop = threading.Event()
        self._thread = None

    def acquire(self) -> bool:
        if not get_redis().set(PUSH_LOCK_KEY, self.token, nx=True, ex=_LOCK_TTL):
            return False
        self._thread = threading.Thread(target=self._refresh, daemon=True)
        self._thread.start()
        return True

    def _refresh(self):
        r = get_redis()
        while not self._stop.wait(_LOCK_TTL / 3):
            try:
                if r.get(PUSH_LOCK_KEY) != self.token:
                    return
                r.expire(PUSH_LOCK_KEY, _LOCK_TTL)
            except Exception:  # noqa: BLE001
                logger.warning("sync: could not refresh the push lock", exc_info=True)

    def release(self):
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=2)
        try:
            r = get_redis()
            if r.get(PUSH_LOCK_KEY) == self.token:
                r.delete(PUSH_LOCK_KEY)
        except Exception:  # noqa: BLE001
            logger.warning("sync: could not release the push lock", exc_info=True)


@celery_app.task(
    name="sync_push_tick",
    soft_time_limit=settings.sync_push_run_seconds + 15 * 60,
    time_limit=settings.sync_push_run_seconds + 20 * 60,
)
def sync_push_tick():
    from ..services import sync_satellite

    lock = _PushLock()
    try:
        if not lock.acquire():
            return "already running"
    except Exception:  # noqa: BLE001 — no Redis, no run
        logger.warning("sync: push lock unavailable", exc_info=True)
        return "no lock"
    db = SessionLocal()
    try:
        from ..services import sync_primary
        try:
            sync_primary.redispatch_stale_verifications(db)
        except Exception:  # noqa: BLE001 — never let this stop a push run
            db.rollback()
            logger.warning("sync: could not re-check stale verifications", exc_info=True)
        summary = sync_satellite.run_push(db)
        if summary != "no primary":
            logger.info("sync push run: %s", summary)
        return summary
    except SoftTimeLimitExceeded:
        logger.error("sync push run exceeded its time limit")
        raise
    finally:
        db.close()
        lock.release()


@celery_app.task(
    bind=True,
    name="verify_incoming_file",
    max_retries=3,
    default_retry_delay=60,
    soft_time_limit=6 * 3600,
    time_limit=6 * 3600 + 300,
)
def verify_incoming_file(self, incoming_id: str):
    from ..services import sync_primary

    db = SessionLocal()
    try:
        return sync_primary.verify(db, uuid.UUID(incoming_id))
    finally:
        db.close()
