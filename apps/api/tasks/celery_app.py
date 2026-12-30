from celery import Celery
from celery.schedules import crontab
from kombu import Queue
from kombu.exceptions import OperationalError

try:
    from ..config import settings
except ImportError:
    from config import settings

celery_app = Celery(
    "freeframe",
    broker=settings.redis_url,
    backend=settings.redis_url,
    include=[
        "apps.api.tasks.transcode_tasks",
        "apps.api.tasks.transcribe_tasks",
        "apps.api.tasks.lut_tasks",
        "apps.api.tasks.watermark_tasks",
        "apps.api.tasks.reminder_tasks",
        "apps.api.tasks.email_tasks",
        "apps.api.tasks.purge_tasks",
        "apps.api.tasks.cleanup_tasks",
        "apps.api.tasks.zip_tasks",
        "apps.api.tasks.reconcile_tasks",
        "apps.api.tasks.upload_sweep_tasks",
        "apps.api.tasks.crc_tasks",
        "apps.api.tasks.snippet_export_tasks",
        "apps.api.tasks.library_tasks",
        "apps.api.tasks.sync_tasks",
        "apps.api.tasks.ai_tasks",
    ],
)

celery_app.conf.update(
    task_serializer="json",
    result_serializer="json",
    accept_content=["json"],
    timezone="UTC",
    enable_utc=True,
    broker_connection_retry_on_startup=True,
    broker_connection_retry=True,
    broker_connection_max_retries=5,
    broker_pool_limit=0,  # Disable connection pooling in web process to avoid stale connections
    # §114 — a task is acked when it FINISHES, not when it is received.
    #
    # Celery's default acks a task the moment a worker picks it up. Every
    # deploy runs `up -d --build`, which SIGTERM/SIGKILLs the worker, so a
    # transcode in flight was already acked and simply vanished: nothing
    # requeued it, and because the process was killed rather than raising,
    # the except/finally that would have marked the version `failed` never
    # ran either. The row sat at `processing` forever with no error anywhere.
    # Traced live against production — `inspect active` and `inspect
    # reserved` were both empty on all three nodes while a row claimed to be
    # processing.
    #
    # reject_on_worker_lost completes the pair: without it a task whose
    # worker dies is marked failed rather than redelivered.
    task_acks_late=True,
    task_reject_on_worker_lost=True,
    # §219 — and late acks are only safe if the broker waits longer than the
    # task takes.
    #
    # Redis has no real ack: kombu emulates one by hiding a delivered message
    # for `visibility_timeout` seconds and restoring it to the queue if it is
    # not acked by then. That default is 3600. With acks_late a transcode
    # stays unacked for its entire run, so every job over an hour was being
    # restored and STARTED A SECOND TIME on the next free slot while the
    # first was still encoding — both writing to the same deterministic
    # output prefix. Seen on the live server as one task id active twice on a
    # single worker. task_acks_late above cannot detect this and
    # process_asset's idempotency guard cannot either: it skips only `ready`,
    # and a version mid-encode is `processing`.
    #
    # Must stay above the longest legitimate task; see the setting's own
    # comment for the ~8 h worst case this is sized against, and
    # test_celery_wiring.py for the assertion that keeps it there.
    broker_transport_options={
        "visibility_timeout": settings.celery_visibility_timeout_seconds,
    },
    # With acks_late, prefetched-but-unstarted tasks are also redelivered on
    # a restart. Fetching one at a time keeps that set to the task actually
    # running, and matters more here than throughput: these are minutes-long
    # ffmpeg jobs, not a high-rate queue where prefetch earns anything.
    worker_prefetch_multiplier=1,
    # Define queues
    task_queues=(
        Queue("default"),
        Queue("transcoding"),
        # Own queue + own worker container: a single CPU Whisper pass runs
        # for minutes and would otherwise block HLS jobs behind it, since
        # Celery concurrency is per-process, not per-queue-within-a-process.
        Queue("transcription"),
        Queue("email_high"),  # Magic codes, invites - immediate
        Queue("email_low"),   # Mentions, comments - can be delayed
    ),
    task_default_queue="default",
    # Route tasks to queues
    task_routes={
        "apps.api.tasks.transcode_tasks.*": {"queue": "transcoding"},
        "apps.api.tasks.transcribe_tasks.*": {"queue": "transcription"},
        # Same ffmpeg/CPU profile as a normal transcode -- shares the
        # existing worker rather than needing its own.
        "apps.api.tasks.lut_tasks.*": {"queue": "transcoding"},
        "apps.api.tasks.email_tasks.send_magic_code_email": {"queue": "email_high"},
        "apps.api.tasks.email_tasks.send_invite_email": {"queue": "email_high"},
        # §200 — both immediate and both security-relevant: a backup-address
        # code somebody is waiting on, and a notice that an account was
        # changed. email_low is for things that can arrive in a minute.
        "apps.api.tasks.email_tasks.send_backup_email_code_email": {"queue": "email_high"},
        "apps.api.tasks.email_tasks.send_security_notice_email": {"queue": "email_high"},
        "apps.api.tasks.email_tasks.send_mention_email": {"queue": "email_low"},
        "apps.api.tasks.email_tasks.send_comment_email": {"queue": "email_low"},
        "apps.api.tasks.email_tasks.send_assignment_email": {"queue": "email_low"},
        "apps.api.tasks.email_tasks.send_new_version_email": {"queue": "email_low"},
        "apps.api.tasks.email_tasks.send_share_email": {"queue": "email_low"},
        "apps.api.tasks.email_tasks.send_approval_email": {"queue": "email_low"},
        "apps.api.tasks.email_tasks.send_project_added_email": {"queue": "email_low"},
        "apps.api.tasks.email_tasks.send_project_invite_email": {"queue": "email_low"},
        # §114 — a task with no route here falls through to
        # task_default_queue="default", and NO CONTAINER CONSUMES "default".
        # docker-compose.prod.yml starts exactly three consumers, for
        # `transcoding`, `transcription` and `email_high,email_low`. Nothing
        # listens on `default` at all, so an unrouted scheduled task is
        # queued by beat and then simply sits there, forever, silently.
        #
        # `purge_expired_trash` and `send_due_date_reminders` are both in
        # that state today and have never executed in production. They are
        # deliberately NOT routed here -- see KNOWN_UNROUTED below, which
        # records why that is a decision rather than an oversight.
        #
        # The sweeper sits with the transcoding worker: it needs the DB, it
        # is not latency-sensitive, and that container is already the one
        # whose stranded work it exists to clean up.
        "apps.api.tasks.cleanup_tasks.*": {"queue": "transcoding"},
        # §126 — routed by its EXPLICIT name, because that is what it has: a
        # module glob cannot match a task declared as name="apply_watermark".
        # It was therefore falling through to `default`, which nothing
        # consumes — so every watermark request has been answered with
        # {"status": "watermark_queued"} and then silently dropped. Found by
        # extending the wiring check from beat-scheduled tasks to all tasks.
        #
        # `transcoding` because it is ffmpeg/Pillow work on an asset, the
        # same profile as lut_tasks above. Safe to switch on: it writes a new
        # derivative rather than deleting anything, and the already-stranded
        # messages stay in `default`, which still has no consumer — so
        # nothing floods when this starts working.
        "apply_watermark": {"queue": "transcoding"},
        # Same trap, same fix: both carry an explicit name= and so were
        # invisible to their module's glob, falling through to `default`.
        # sweep_lut_exports is the safety net that deletes graded exports
        # orphaned by a worker restart (§19-era), and sweep_stuck_processing
        # is §114's own backstop — neither has ever reached a worker.
        "sweep_lut_exports": {"queue": "transcoding"},
        "sweep_stuck_processing": {"queue": "transcoding"},
        # §143 — all four carry an explicit name=, so they need explicit
        # routes for exactly the reason the three above do: a module glob
        # cannot match a task declared as name="build_zip_export", and an
        # unrouted task falls through to `default`, which nothing consumes.
        # That is how every watermark request was silently dropped (§126).
        # `transcoding` because zipping multi-GB originals is the same
        # long-running, disk-and-bandwidth profile as the ffmpeg work.
        # Both forms, deliberately. The bare names are what Celery actually
        # routes on, since each of these declares an explicit name=. The
        # module glob covers any task added to zip_tasks later that does
        # NOT declare one — the omission that stranded apply_watermark.
        "apps.api.tasks.zip_tasks.*": {"queue": "transcoding"},
        "build_zip_export": {"queue": "transcoding"},
        "delete_zip_export": {"queue": "transcoding"},
        "purge_share_link_zips": {"queue": "transcoding"},
        "sweep_zip_exports": {"queue": "transcoding"},
        # §182 — the third instance of the SAME bug, and the one that had
        # been live longest. `purge_expired_trash` carries an explicit
        # name=, so `apps.api.tasks.purge_tasks.*` never matched it and it
        # fell through to `default`, which nothing consumes. It has been in
        # beat_schedule since Recently Deleted shipped and has never once
        # executed: the 30-day retention has been a promise the scheduler
        # made and no worker kept.
        #
        # `transcoding` for the same reasons the zip and LUT sweeps sit
        # there: it needs the DB, it issues a lot of S3 deletes, and it is
        # not latency-sensitive.
        #
        # Both forms, as above — the bare name is what Celery routes on,
        # and the glob covers anything added to purge_tasks later that does
        # not declare a name= of its own.
        "apps.api.tasks.purge_tasks.*": {"queue": "transcoding"},
        "purge_expired_trash": {"queue": "transcoding"},
        # §181/§182 — the file-size reconciliation sweep. Routed explicitly
        # from the start rather than after someone notices it never ran:
        # that is the whole lesson of the four tasks above.
        "apps.api.tasks.reconcile_tasks.*": {"queue": "transcoding"},
        "reconcile_file_sizes": {"queue": "transcoding"},
        # §215 — the abandoned-upload sweep. Routed EXPLICITLY, in both
        # forms, from the first commit: the bare name because that is what
        # Celery routes on for a task declaring `name=`, and the module glob
        # so anything added to this module later that forgets a name= is
        # covered too. Five tasks in this file reached production unrouted
        # and silently never ran (§126, §143, §182); this one is not going
        # to be the sixth.
        #
        # `transcoding` because it is the DB-plus-many-S3-calls profile the
        # purge, LUT and zip sweeps already have, it is not
        # latency-sensitive, and that container is the one whose stranded
        # work it cleans up.
        "apps.api.tasks.upload_sweep_tasks.*": {"queue": "transcoding"},
        "sweep_abandoned_uploads": {"queue": "transcoding"},
        # §217 — the CRC-32 pass a streamed zip cannot exist without, and
        # the backfill that drains the already-uploaded library. BOTH
        # FORMS, from the first commit, for the sixth time in this file:
        # each declares an explicit `name=`, so the module glob alone
        # cannot match it, and an unrouted task lands on `default`, which
        # no container consumes. The symptom here would be every batch
        # download stuck at `preparing` forever with nothing in the logs.
        #
        # `transcoding` rather than a new queue, and that is a deliberate
        # trade recorded in tasks/crc_tasks.py's module docstring: a new
        # queue needs a new container in docker-compose.prod.yml and a
        # change to CLAUDE.md's six-service rebuild rule, and missing
        # either on the deploy reproduces §126/§143/§182 exactly. The cost
        # of sharing — a long read holding a transcode slot — is bounded
        # instead by a Redis lease that caps CRC work at
        # `settings.crc_max_concurrent` (1), so one of the worker's two
        # slots always stays free for the ladder.
        "apps.api.tasks.crc_tasks.*": {"queue": "transcoding"},
        "compute_object_crc32": {"queue": "transcoding"},
        "backfill_object_crc32": {"queue": "transcoding"},
        # SocialSnippet clip exports (prompt #8). Both forms from the first
        # commit, as above: each task declares `name=`, so the glob alone
        # would strand it on `default`. `transcoding` because a clip render
        # is ffmpeg work on an asset — the LUT-export profile — and that
        # worker already has ffmpeg and its two slots; the sweep is the
        # DB-plus-S3-deletes profile of the other sweeps there.
        "apps.api.tasks.snippet_export_tasks.*": {"queue": "transcoding"},
        "render_snippet_export": {"queue": "transcoding"},
        "sweep_snippet_exports": {"queue": "transcoding"},
        # Clip library: the same ffmpeg-on-a-short-range profile, both forms.
        "apps.api.tasks.library_tasks.*": {"queue": "transcoding"},
        "render_library_clip": {"queue": "transcoding"},
        "render_library_download": {"queue": "transcoding"},
        "delete_library_objects": {"queue": "transcoding"},
        "sweep_library_downloads": {"queue": "transcoding"},
        "sync_library_ticks": {"queue": "transcoding"},
        # Server-to-server backup: its own queue and worker (sync_worker,
        # concurrency 1) so a night-long push never holds a transcode slot.
        "apps.api.tasks.sync_tasks.*": {"queue": "sync"},
        "sync_push_tick": {"queue": "sync"},
        "verify_incoming_file": {"queue": "sync"},
        # Local AI (docs/local-ai.md): its own queue and worker (ai_worker,
        # concurrency 1), since judging one file takes minutes.
        "apps.api.tasks.ai_tasks.*": {"queue": "ai"},
        "ai_tick": {"queue": "ai"},
        "ai_remember_texts": {"queue": "ai"},
    },
    # Rate limiting for email queues (SES limits)
    task_annotations={
        "apps.api.tasks.email_tasks.*": {"rate_limit": "10/s"},  # 10 emails per second
    },
)

# §219 — EVERY entry carries `options: {"expires": N}`, and that is not
# optional decoration.
#
# Beat keeps dispatching on schedule regardless of whether a worker is free.
# All of these are routed to `transcoding`, which is also where the
# multi-hour ffmpeg jobs run at concurrency 2 with prefetch 1 — so while a
# large import is encoding, the maintenance jobs simply accumulate behind
# it. Measured on the live server during a 641 GiB import: the queue held
# 15x sweep_stuck_processing, 15x purge_expired_trash, 15x
# reconcile_file_sizes and 4x sweep_zip_exports, every one of which would
# have run back-to-back the moment a slot freed.
#
# `expires` makes a stale copy be discarded by the worker instead of
# replayed. Each is set just under its own interval, so at most one pending
# copy of a job can ever be waiting: the next tick's message supersedes the
# last one rather than queueing beside it. Running a sweep fifteen times in
# a row is not just wasted work — `purge_expired_trash` and
# `reconcile_file_sizes` both do real volumes of S3 calls.
#
# test_celery_wiring.py::test_every_beat_entry_expires pins this: an entry
# added without `expires`, or with one longer than its own interval, fails
# there rather than being discovered during the next big import.
celery_app.conf.beat_schedule = {
    "due-date-reminders": {
        "task": "send_due_date_reminders",
        "schedule": crontab(minute="0"),  # every hour
        # Hourly, so just under an hour.
        "options": {"expires": 3540},
    },
    # Safety net for the countdown-scheduled graded-export deletes -- an
    # in-memory ETA task does not survive the worker restart that every
    # deploy performs. See tasks/lut_tasks.py::sweep_lut_exports.
    "sweep-lut-exports": {
        "task": "sweep_lut_exports",
        # Twice a day (00:30 and 12:30), offset from the reminder job above.
        # This is only the backstop cadence -- the countdown delete still
        # runs an hour after each export, so the sweep normally finds
        # nothing. It only matters for exports orphaned by a worker restart,
        # which then survive up to ~12h instead of ~1h before being cleared.
        "schedule": crontab(minute="30", hour="*/12"),
        # Every 12 hours.
        "options": {"expires": 43140},
    },
    # §143 — same backstop, same reason, for the three-day zip archives.
    # Hourly rather than twice-daily: the countdown is three days, so a
    # sweep that ran every twelve hours could let an orphaned archive
    # outlive its promise by half a day. An hourly pass over one indexed
    # table is cheap, and normally finds nothing.
    "sweep-zip-exports": {
        "task": "sweep_zip_exports",
        "schedule": crontab(minute="15"),
        "options": {"expires": 3540},
    },
    # 30-day Recently Deleted retention. Daily is ample: the window is
    # measured in days, so the worst case is an item surviving its
    # thirtieth day by a few hours, which nobody can perceive and which
    # errs towards keeping data rather than destroying it early.
    #
    # §182 — every 15 minutes, NOT daily, and this is not a cadence change.
    # The task itself returns immediately unless it is 03:00–03:15 in
    # `site_settings.timezone`, so it still runs once a night; the tick is
    # what makes a timezone change take effect on the next tick instead of
    # needing a beat restart. Celery's own timezone stays UTC and is not
    # involved — see services/schedule_window.py.
    #
    # The other four entries in this dict are deliberately untouched:
    # `sweep-stuck-processing` (*/15), `sweep-zip-exports` (hourly),
    # `due-date-reminders` (hourly) and `sweep-lut-exports` (*/12h) are all
    # interval jobs whose comments describe a CADENCE, not a wall-clock
    # time. None of them means anything different in one zone than another.
    "purge-expired-trash": {
        "task": "purge_expired_trash",
        "schedule": crontab(minute="*/15"),
        # Every 15 minutes, so just under 15 minutes. This is one of
        # the two that stacked 15 deep.
        "options": {"expires": 840},
    },
    # §114 — the backstop for anything acks_late still cannot save (a worker
    # lost inside the ack window itself, or a task that hangs rather than
    # dies). Every 15 minutes: frequent enough that a stuck row surfaces
    # while the user still remembers uploading it, cheap enough to not care
    # — it is one indexed query that normally matches nothing.
    "sweep-stuck-processing": {
        "task": "sweep_stuck_processing",
        "schedule": crontab(minute="*/15"),
        "options": {"expires": 840},
    },
    # §181/§182 — drains the `size_verified_at IS NULL` queue nightly, so
    # the backfill stays done rather than needing someone to remember the
    # script. Same */15-tick-plus-local-window shape as the purge above,
    # for the same reason.
    #
    # Its window is 03:45 local, offset from the purge's 03:00: both do
    # meaningful volumes of S3 calls against the same AIStor endpoint, and
    # they are individually cheap only when there is nothing to do.
    "reconcile-file-sizes": {
        "task": "reconcile_file_sizes",
        "schedule": crontab(minute="*/15"),
        "options": {"expires": 840},
    },
    # §215 — hourly is plenty. The TTL it enforces is measured in DAYS, so
    # the worst case of an hourly pass is an abandoned upload surviving its
    # fourteenth day by under an hour — which costs a few GiB of storage for
    # an hour and errs towards keeping a user's bytes rather than destroying
    # them early. Minute 45, offset from the other four entries: this one
    # issues real volumes of S3 calls (one ListMultipartUploads plus a
    # ListParts per old upload) against the same AIStor endpoint as the
    # purge and reconcile windows.
    "sweep-abandoned-uploads": {
        "task": "sweep_abandoned_uploads",
        "schedule": crontab(minute="45"),
        "options": {"expires": 3540},
    },
    # SocialSnippet exports past their project's `export_retention_days`.
    # Hourly: retention is measured in days, so the worst case is a clip
    # outliving its last day by under an hour. Minute 5, clear of the other
    # S3-heavy entries (15, 30, 45 and the 03:00/03:45 local windows).
    # Rows with no expiry (retention NULL = forever) are never touched.
    "sweep-snippet-exports": {
        "task": "sweep_snippet_exports",
        "schedule": crontab(minute="5"),
        "options": {"expires": 3540},
    },
    # Clip library: rendered cuts older than services/library.DOWNLOAD_KEEP.
    # Asking for the same cut again renders it again.
    # Clip library: ticked SocialSnippet clips that have no copy yet. A tick
    # copies at once (routers/snippet.py); this catches the ones ticked before
    # that, and any that failed to.
    "sync-library-ticks": {
        "task": "sync_library_ticks",
        "schedule": crontab(minute="*/2"),
        "options": {"expires": 110},
    },
    "sweep-library-downloads": {
        "task": "sweep_library_downloads",
        "schedule": crontab(minute="10"),
        "options": {"expires": 3540},
    },
    # Server-to-server backup (docs/server-sync.md). Every minute so a
    # satellite starts pushing within a minute of being plugged in. A run
    # already in progress holds a Redis lock and the tick returns at once;
    # with no pairing it is one indexed query. Expires so ticks queued
    # while the sync worker was down do not pile up and run back to back.
    "sync-push-tick": {
        "task": "sync_push_tick",
        "schedule": crontab(minute="*/1"),
        "options": {"expires": 50},
    },
    # Local AI: indexes and judges whatever changed (tasks/ai_tasks.py). A
    # tick can work for 15 minutes; the ones queued behind it expire.
    "ai-tick": {
        "task": "ai_tick",
        "schedule": crontab(minute="*/1"),
        "options": {"expires": 50},
    },
}
# Expired messages are only dropped by a worker that receives them, and
# without the `ai` compose profile there is none: the queue would grow by one
# message a minute for ever.
if not settings.ai_enabled:
    del celery_app.conf.beat_schedule["ai-tick"]


import threading
import logging

_task_logger = logging.getLogger("celery.dispatch")


def _task_label(task):
    """A name for the log line that cannot itself throw.

    `task.name` only exists on a registered Celery task. When the thing
    handed to send_task_safe is NOT one -- which is exactly the case worth
    logging about -- reading `.name` raises inside the error handler, so the
    real failure is replaced by a second traceback from the code trying to
    report it. That happened for real: a decorator that had drifted onto the
    wrong function left process_asset a plain function, and the resulting
    AttributeError was reported only as a crash in this logger.
    """
    return getattr(task, "name", None) or getattr(task, "__name__", None) or repr(task)


def _dispatch_task(task, args, kwargs):
    """Actually send the task to Celery broker (runs in background thread)."""
    try:
        task.delay(*args, **kwargs)
    except (OperationalError, ConnectionError, OSError):
        try:
            with celery_app.producer_or_acquire() as producer:
                task.apply_async(args=args, kwargs=kwargs, producer=producer)
        except Exception:
            _task_logger.warning(
                "Failed to dispatch task %s after retry", _task_label(task), exc_info=True
            )
    except Exception:
        # exc_info because the label alone does not say WHY. "Failed to
        # dispatch task process_asset" with no traceback is what turned a
        # one-line bug into a production outage nobody could see the cause
        # of; the AttributeError underneath names it immediately.
        _task_logger.warning(
            "Failed to dispatch task %s", _task_label(task), exc_info=True
        )


def send_task_safe(task, *args, **kwargs):
    """Send a Celery task in a background thread so it never blocks the API response.

    Broker connections can take seconds (especially with pool_limit=0).
    This ensures the API returns immediately while the task is dispatched async.
    """
    thread = threading.Thread(
        target=_dispatch_task,
        args=(task, args, kwargs),
        daemon=True,
    )
    thread.start()

# §114 — scheduled tasks knowingly left on the unconsumed `default` queue.
#
# Real bugs, found while wiring the stuck-processing sweeper, each one line
# away from being fixed. That line is not safe to add without someone
# deciding to:
#
#   send_due_date_reminders   Starts emailing real users on the hour. The
#                             first runs would fire reminders for due dates
#                             that are long past.
#
# Enabling it is an operational decision with a blast radius, not a
# refactor. tests/test_celery_wiring.py asserts every OTHER scheduled task
# reaches a consumed queue, and treats this one as known -- so the check
# stays green and honest, and removing a name from this set is what turns
# the fix on.
#
# §182 — `purge_expired_trash` was removed from this set and routed for
# real. Its blast radius was never a reason to leave it silently broken,
# only a reason to look before switching it on: the backlog is reported
# first and cleaned up as a separate, deliberate action. The set is pinned
# by test_the_unrouted_exemption_list_is_exactly_what_we_expect, so nothing
# can be added to it quietly — which is how this bug survived three
# separate discoveries of its own bug class.
KNOWN_UNROUTED = {"send_due_date_reminders"}

