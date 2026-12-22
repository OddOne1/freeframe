"""Add speakers to transcripts made before speaker recognition existed.

New uploads get speakers by themselves. For older files this queues the
transcription again, for one project or for the whole server:

    docker compose exec api python -m apps.api.scripts.recognise_speakers \\
        --project-id <uuid> --dry-run

    docker compose exec api python -m apps.api.scripts.recognise_speakers --all

A SocialSnippet file keeps its transcript and only gets the speakers, unless
its folder settings changed. An ordinary file is transcribed afresh. Files
somebody edited, files with speakers and unfinished files are skipped, with
the reason. `--limit` queues only the first so many: the worker does one file
at a time, so a whole server can be days of queue, and new uploads wait in it.
"""
import argparse
import sys
import uuid

from apps.api.database import SessionLocal
from apps.api.services.snippet_admin import reprocess
from apps.api.services.speaker_backfill import find_candidates


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument("--project-id", type=uuid.UUID)
    target.add_argument("--all", action="store_true", help="every project on this server")
    parser.add_argument("--limit", type=int, help="queue at most this many files")
    parser.add_argument("--dry-run", action="store_true", help="list only; change nothing")
    args = parser.parse_args(argv)

    db = SessionLocal()
    try:
        found = find_candidates(db, project_id=args.project_id)
        todo = [c for c in found if c.enqueue]
        if args.limit is not None:
            todo = todo[:max(0, args.limit)]
        chosen = {c.media_file_id for c in todo}
        for c in found:
            if c.media_file_id in chosen:
                print(f"QUEUE {c.asset_id}  {c.asset_name}")
            else:
                print(f"skip  {c.asset_id}  {c.asset_name}  "
                      f"({'over --limit' if c.enqueue else c.reason})")
        if args.dry_run:
            print(f"Dry run: {len(todo)} would be queued. Nothing changed.")
            return 0
        from apps.api.tasks.transcribe_tasks import transcribe_asset
        print(f"Queued {reprocess(db, todo, transcribe_asset.delay)}.")
        return 0
    finally:
        db.close()


if __name__ == "__main__":
    sys.exit(main())
