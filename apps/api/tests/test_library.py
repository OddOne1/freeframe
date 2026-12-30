"""The clip library: saving, lists, search, client links, rendering.

Runs on the world and app of test_snippet_api.py, so on SQLite and, with
TEST_DATABASE_URL, on a migrated Postgres. The client-link half is written as
attacks: what somebody holding a link and its password must not be able to do.
"""
import io
import json
import shutil
import subprocess
import uuid
from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock, patch

import pytest

from apps.api.models.library import (
    LibraryClip, LibraryDownload, LibraryLink, LibraryLinkActivity, LibraryListClip,
)
from apps.api.models.project import ProjectMember, ProjectRole
from apps.api.models.snippet import Snippet
from apps.api.models.user import UserStatus
from apps.api.services import library, library_search
from apps.api.services.library_search import Doc
from apps.api.tests.test_snippet_api import api, db, pg_engine, world  # noqa: F401  -- fixtures
from apps.api.tests.test_snippet_export import FakeBucket, _NoClose

PASSWORD = "river-otter-41"
needs_ffmpeg = pytest.mark.skipif(
    shutil.which("ffmpeg") is None or shutil.which("ffprobe") is None, reason="needs ffmpeg"
)


@pytest.fixture(autouse=True)
def sent():
    """Queued tasks: [(task name, *args)]. Nothing reaches a broker."""
    calls = []

    def record(task, *args, **_kw):
        calls.append((task.name, *args))

    with patch("apps.api.routers.library.send_task_safe", record), \
         patch("apps.api.routers.library_client.send_task_safe", record), \
         patch("apps.api.middleware.rate_limit.check_rate_limit", return_value=(True, 0)):
        yield calls


@pytest.fixture
def lib(db, world, api):
    """One list of the editor's with a ready clip, and a link to it."""
    class Lib:
        pass

    o = Lib()
    o.list = _list(api, world.editor, "Anna Example", "person")
    o.clip = _save(api, world.editor, world.SC.id, list_ids=[o.list], extra_ms=1000)
    _ready(db, o.clip)
    o.link = _link(api, world.editor, [o.list])
    o.client = Client(api, o.link["token"])
    return o


#: Project A's id, the library most tests work in.
A = {}


@pytest.fixture(autouse=True)
def project_a(request):
    if "world" in request.fixturenames:
        A["id"] = str(request.getfixturevalue("world").A.id)


def _in(project=None):
    return {"project_id": str(project.id) if project else A["id"]}


def _list(api, user, name="A list", kind="collection", project=None):
    r = api.as_(user).post("/library/lists", json={**_in(project), "name": name, "kind": kind})
    assert r.status_code == 201, r.text
    return r.json()["id"]


def _save(api, user, source, status=201, **body):
    r = api.as_(user).post("/library/clips", json={"source_id": str(source), **body})
    assert r.status_code == status, r.text
    return r.json()["id"] if status == 201 else r.json()


def _ready(db, clip_id):
    clip = db.get(LibraryClip, uuid.UUID(clip_id))
    prefix = library.clip_prefix(clip)
    clip.status, clip.s3_key, clip.thumb_key = "ready", prefix + "clip.mp4", prefix + "thumb.jpg"
    db.commit()
    return clip


def _link(api, user, lists, status=201, project=None, **body):
    r = api.as_(user).post("/library/links", json={
        **_in(project), "name": "For the client", "password": PASSWORD, "list_ids": lists, **body})
    assert r.status_code == status, r.text
    return r.json()


class Client:
    """Somebody with the link and nothing else."""

    def __init__(self, api, token):
        self.http = api.as_(None)
        self.base = f"/library/shared/{token}"
        self.session = None

    def unlock(self, password=PASSWORD):
        r = self.http.post(f"{self.base}/unlock", json={"password": password})
        self.session = r.json().get("session") if r.status_code == 200 else self.session
        return r

    @property
    def headers(self):
        return {"X-Library-Session": self.session} if self.session else {}

    def get(self, path, **kw):
        return self.http.get(self.base + path, headers=self.headers, **kw)

    def cut(self, clip_id, start, end, aspect="original"):
        return self.http.post(f"{self.base}/clips/{clip_id}/downloads", headers=self.headers,
                              json={"start_ms": start, "end_ms": end, "aspect": aspect})

    def clips(self, **params):
        r = self.get("/clips", params=params)
        assert r.status_code == 200, r.text
        return r.json()

    def fetch(self, url, body=b"0123456789", **headers):
        s3 = MagicMock()
        s3.get_object.side_effect = lambda **kw: {"Body": io.BytesIO(body), "ContentLength": len(body)}
        s3.head_object.return_value = {"ContentLength": len(body)}
        with patch("apps.api.routers.library_client.get_s3_client", return_value=s3):
            r = self.http.get(url, headers=headers)
        return r, s3


# ═══ Saving ════════════════════════════════════════════════════════════════


def test_saving_copies_the_clip_with_room_to_trim_and_only_the_words_inside(db, world, api, sent):
    lid = _list(api, world.editor)
    r = api.as_(world.editor).post("/library/clips", json={
        "source_id": str(world.SC.id), "list_ids": [lid], "extra_ms": 1000})
    body = r.json()
    assert r.status_code == 201
    # The snippet is 2500-5500: a second either side is kept, the cut is where it was.
    assert (body["length_ms"], body["in_ms"], body["out_ms"]) == (5000, 1000, 4000)
    assert body["title"] == "River talk" and body["speaker"] == "Anna Example"
    assert body["topics"] == ["Rivers"] and body["status"] == "rendering"
    # Exactly the words in the kept 1500-6500, room included: the text says
    # what the file says. "to the" before and "glacier" after are not in it.
    assert body["transcript"] == "show today. We talk about rivers. The"
    assert [e["id"] for e in body["lists"]] == [lid]
    assert sent == [("render_library_clip", body["id"])]


def test_room_to_trim_stops_at_the_ends_of_the_file():
    assert library.saved_range(500, 5000, 2000, 6000) == (0, 6000, 500, 5000)
    assert library.saved_range(500, 5000, 0, 6000) == (500, 5000, 0, 4500)


def test_a_moment_can_be_saved_with_the_range_on_screen(db, world, api):
    r = api.as_(world.editor).post("/library/clips", json={
        "source_id": f"moment:{world.alpha_mf.id}:6000", "start_ms": 6000, "end_ms": 9000})
    assert r.status_code == 201
    assert r.json()["title"] == "The glacier melts every summer."
    assert r.json()["speaker"] == "Anna Example"
    _save(api, world.editor, f"moment:{world.alpha_mf.id}:6000", status=422)


def test_who_may_save(db, world, api):
    _save(api, world.viewer, world.SC.id, status=403)
    _save(api, world.outsider, world.SC.id, status=404)
    _save(api, world.editor, world.G1.id, status=404)  # its source is in the trash
    _save(api, world.editor, world.BR.id, status=422)  # audio only
    _save(api, world.editor, world.SC.id, status=404, list_ids=[str(uuid.uuid4())])
    assert db.query(LibraryClip).count() == 0


def test_editing_the_team_clip_and_the_saved_clip_do_not_touch_each_other(db, world, api, lib):
    r = api.as_(world.editor).patch(f"/library/clips/{lib.clip}", json={
        "title": "Saved name", "in_ms": 0, "out_ms": 2000})
    assert r.status_code == 200 and r.json()["title"] == "Saved name"
    api.as_(world.editor).patch(f"/snippets/{world.SC.id}", json={"title": "Team name"})
    db.expire_all()
    team, saved = db.get(Snippet, world.SC.id), db.get(LibraryClip, uuid.UUID(lib.clip))
    assert (team.title, team.start_ms, team.end_ms) == ("Team name", 2500, 5500)
    assert (saved.title, saved.in_ms, saved.out_ms) == ("Saved name", 0, 2000)


def test_a_cut_must_stay_inside_the_saved_file(db, world, api, lib):
    url = f"/library/clips/{lib.clip}"
    assert api.as_(world.editor).patch(url, json={"out_ms": 5001}).status_code == 422
    assert api.as_(world.editor).patch(url, json={"in_ms": 3500}).status_code == 422  # under 1 s
    assert api.as_(world.viewer).patch(url, json={"title": "x"}).status_code == 403


def test_a_saved_clip_survives_the_purge_of_its_source(db, world, api, lib):
    from apps.api.services import purge_service

    bucket = FakeBucket()
    with patch.object(purge_service.s3_service, "get_s3_client", bucket.client), \
         patch.object(purge_service.s3_service, "delete_object", bucket.delete):
        purge_service.purge_asset(db, world.alpha)
        db.commit()
    db.expire_all()
    clip = db.get(LibraryClip, uuid.UUID(lib.clip))
    assert clip.media_file_id is None and clip.snippet_id is None
    lib.client.unlock()
    assert lib.client.clips()["total"] == 1


def test_deleting_removes_only_that_clips_folder(db, world, api, lib, sent):
    clip = db.get(LibraryClip, uuid.UUID(lib.clip))
    prefix = library.clip_prefix(clip)
    assert api.as_(world.viewer).delete(f"/library/clips/{lib.clip}").status_code == 403
    assert api.as_(world.editor).delete(f"/library/clips/{lib.clip}").status_code == 204
    assert sent[-1] == ("delete_library_objects", prefix)
    assert db.query(LibraryListClip).count() == 0
    assert db.get(Snippet, world.SC.id) is not None

    from apps.api.tasks import library_tasks
    with patch.object(library_tasks, "_delete_prefix", return_value=3) as delete:
        assert library_tasks.delete_library_objects(prefix) == 3
        for wider in ("library/", f"library/{world.A.id}/", "", "raw/", f"{prefix}../", "library/x/y/"):
            assert library_tasks.delete_library_objects(wider) == 0
        assert delete.call_count == 1


# ═══ Who sees what in the team ═════════════════════════════════════════════


def test_each_project_has_a_library_of_its_own(db, world, api, lib):
    other = _save(api, world.outsider, world.B1.id)
    _ready(db, other)

    def seen(user, project=None):
        r = api.as_(user).get("/library/clips", params=_in(project))
        return {c["id"] for c in r.json()["items"]} if r.status_code == 200 else r.status_code

    assert seen(world.viewer) == {lib.clip}
    assert seen(world.outsider, world.B) == {other}
    assert seen(world.outsider) == 404 and seen(world.viewer, world.B) == 404
    assert seen(world.admin) == 404
    assert api.as_(world.editor).get("/library/clips").status_code == 422
    assert api.as_(world.outsider).patch(f"/library/clips/{lib.clip}", json={"title": "x"}).status_code == 404
    assert api.as_(world.outsider).post(f"/library/clips/{lib.clip}/downloads", json={
        "start_ms": 0, "end_ms": 5000}).status_code == 404


def test_lists_belong_to_one_project(db, world, api, lib):
    empty = _list(api, world.editor, "Secret client")

    def names(user, project=None):
        r = api.as_(user).get("/library/lists", params=_in(project))
        return [x["name"] for x in r.json()] if r.status_code == 200 else r.status_code

    assert names(world.editor) == names(world.viewer) == ["Anna Example", "Secret client"]
    assert names(world.outsider) == 404 and names(world.outsider, world.B) == []
    assert api.as_(world.viewer).delete(f"/library/lists/{lib.list}").status_code == 403
    assert api.as_(world.viewer).delete(f"/library/lists/{empty}").status_code == 403
    assert api.as_(world.outsider).delete(f"/library/lists/{empty}").status_code == 404
    for user, status in ((world.viewer, 403), (world.outsider, 404)):
        r = api.as_(user).post("/library/lists", json={**_in(), "name": "x"})
        assert r.status_code == status
    [shared, private] = api.as_(world.editor).get("/library/lists", params=_in()).json()
    assert shared["shared"] and shared["clip_count"] == 1 and not private["shared"]


def test_nothing_of_another_project_gets_into_a_library_or_a_link(db, world, api, lib):
    # Somebody who is an editor in both projects.
    db.add(ProjectMember(project_id=world.B.id, user_id=world.editor.id, role=ProjectRole.editor))
    db.commit()
    theirs = _list(api, world.editor, "Other project", project=world.B)
    r = api.as_(world.editor).patch(f"/library/clips/{lib.clip}", json={"list_ids": [theirs]})
    assert r.status_code == 404
    _save(api, world.editor, world.D1.id, status=404, list_ids=[theirs])
    _link(api, world.editor, [theirs], status=404)
    _link(api, world.editor, [lib.list], status=404, project=world.B)
    r = api.as_(world.editor).patch(f"/library/links/{lib.link['id']}",
                                    json={"list_ids": [lib.list, theirs]})
    assert r.status_code == 404

    # Even if the rows somehow said otherwise, a link shows its own project only.
    foreign = _save(api, world.editor, world.B1.id)
    _ready(db, foreign)
    db.add(LibraryListClip(list_id=uuid.UUID(lib.list), clip_id=uuid.UUID(foreign)))
    db.commit()
    assert lib.client.unlock().status_code == 200
    assert [c["id"] for c in lib.client.clips()["items"]] == [lib.clip]


# ═══ Client links ══════════════════════════════════════════════════════════


def test_nothing_is_readable_without_the_password(db, world, api, lib):
    c = lib.client
    assert c.get("").json() == {"requires_password": True}
    for path in ("/info", "/clips", f"/downloads/{uuid.uuid4()}"):
        assert c.get(path).status_code == 401
    assert c.cut(lib.clip, 0, 5000).status_code == 401
    assert c.unlock("wrong password").status_code == 403
    c.session = "not.a.token"
    assert c.get("/clips").status_code == 401
    assert c.unlock().status_code == 200
    assert c.get("/info").json() == {"name": "For the client", "allow_download": True, "allow_trim": True}


def test_a_link_always_needs_a_real_password(db, world, api, lib):
    for bad in ("", "short"):
        _link(api, world.editor, [lib.list], status=422, password=bad)
    r = api.as_(world.editor).post("/library/links", json={"name": "x", "list_ids": [lib.list]})
    assert r.status_code == 422
    assert PASSWORD not in json.dumps(lib.link) and "password" not in json.dumps(lib.link)


def test_every_dead_link_gives_the_same_answer_before_asking_for_a_password(db, world, api, lib):
    link = db.get(LibraryLink, uuid.UUID(lib.link["id"]))
    unknown = api.as_(None).get(f"/library/shared/{library.new_token()}")
    answers = [(unknown.status_code, unknown.json())]

    def answer():
        db.commit()
        for r in (lib.client.get(""), lib.client.unlock()):
            answers.append((r.status_code, r.json()))

    link.is_enabled = False
    answer()
    link.is_enabled, link.expires_at = True, datetime.now(timezone.utc) - timedelta(seconds=1)
    answer()
    link.expires_at, link.created_by = None, None
    answer()
    link.created_by = world.editor.id
    with patch("apps.api.services.sync_role.is_satellite", return_value=True):
        answer()
    assert len({json.dumps(a) for a in answers}) == 1 and answers[0][0] == 404
    db.commit()
    assert lib.client.unlock().status_code == 200


@pytest.mark.parametrize("gone", [
    {"status": UserStatus.deactivated},
    {"deleted_at": datetime(2026, 1, 1, tzinfo=timezone.utc)},
], ids=["deactivated", "deleted"])
def test_a_link_dies_with_its_creators_account(db, world, api, lib, gone):
    assert lib.client.unlock().status_code == 200
    url = lib.client.clips()["items"][0]["stream_url"]
    for field, value in gone.items():
        setattr(world.editor, field, value)
    db.commit()
    for r in (lib.client.get(""), lib.client.unlock(), lib.client.get("/clips"), lib.client.fetch(url)[0]):
        assert r.status_code == 404, r.text


def test_what_a_client_gets_says_nothing_about_the_project(db, world, api, lib):
    lib.client.unlock()
    page = lib.client.clips()
    [item] = page["items"]
    assert set(item) == {"id", "title", "speaker", "topics", "transcript", "length_ms", "in_ms",
                         "out_ms", "lists", "match", "stream_url", "thumbnail_url", "rating", "votes", "my_stars"}
    text = json.dumps(page)
    for secret in (world.A.id, world.A.name, world.alpha.id, world.alpha_mf.id, "Alpha.mov",
                   world.SC.id, world.editor.email, "raw/", "processed/"):
        assert str(secret) not in text


def test_a_client_sees_only_the_links_lists(db, world, api, lib):
    private = _list(api, world.editor, "Internal rejects")
    second = _save(api, world.editor, world.D1.id, list_ids=[private])
    _ready(db, second)
    # The shared clip is in the private list too; its name must not show.
    api.as_(world.editor).patch(f"/library/clips/{lib.clip}", json={"list_ids": [lib.list, private]})
    lib.client.unlock()
    page = lib.client.clips()
    assert [i["id"] for i in page["items"]] == [lib.clip]
    assert "Internal rejects" not in json.dumps(page)
    assert lib.client.clips(list_id=private)["total"] == 0
    assert lib.client.clips(q="clean power")["total"] == 0
    assert lib.client.clips(q="internal rejects")["total"] == 0
    assert lib.client.cut(second, 0, 10000).status_code == 404


def test_a_link_never_shows_more_than_its_maker_may_share(db, world, api, lib):
    """Demoted or removed, the maker's link empties."""
    lib.client.unlock()
    member = db.query(ProjectMember).filter(
        ProjectMember.project_id == world.A.id, ProjectMember.user_id == world.editor.id).one()
    assert lib.client.clips()["total"] == 1
    member.role = ProjectRole.viewer  # may watch it, may not share it
    db.commit()
    assert lib.client.clips()["total"] == 0
    member.role, member.deleted_at = ProjectRole.editor, datetime.now(timezone.utc)
    db.commit()
    assert lib.client.clips()["total"] == 0


def test_a_trashed_project_and_an_unfinished_clip_are_not_shown(db, world, api, lib):
    lib.client.unlock()
    clip = db.get(LibraryClip, uuid.UUID(lib.clip))
    clip.status = "failed"
    db.commit()
    assert lib.client.clips()["total"] == 0
    clip.status, world.A.deleted_at = "ready", datetime.now(timezone.utc)
    db.commit()
    assert lib.client.clips()["total"] == 0


@pytest.mark.parametrize("change", [{"is_enabled": False}, {"password": "another-password"},
                                    {"expires_at": "2020-01-01T00:00:00Z"}])
def test_revoking_stops_open_pages_and_urls_already_handed_out(db, world, api, lib, change):
    c = lib.client
    c.unlock()
    stream = c.clips()["items"][0]["stream_url"]
    whole = c.cut(lib.clip, 0, 5000).json()["download_url"]
    assert c.fetch(stream)[0].status_code == 200 and c.fetch(whole)[0].status_code == 200

    r = api.as_(world.editor).patch(f"/library/links/{lib.link['id']}", json=change)
    assert r.status_code == 200
    api.as_(None)
    for url in (stream, whole):
        r, s3 = c.fetch(url)
        assert r.status_code in (401, 404) and not s3.get_object.called
    assert c.get("/clips").status_code in (401, 404)


def test_switching_a_link_off_and_on_again_does_not_revive_old_sessions(db, world, api, lib):
    lib.client.unlock()
    url = f"/library/links/{lib.link['id']}"
    for on in (False, True):
        api.as_(world.editor).patch(url, json={"is_enabled": on})
    api.as_(None)
    assert lib.client.get("/clips").status_code == 401


def test_media_is_ranged_uncached_and_bound_to_one_object(db, world, api, lib):
    lib.client.unlock()
    item = lib.client.clips()["items"][0]
    r, s3 = lib.client.fetch(item["stream_url"], Range="bytes=2-4")
    assert r.status_code == 206 and r.headers["content-range"] == "bytes 2-4/10"
    assert r.headers["cache-control"] == "private, no-store"
    assert s3.get_object.call_args.kwargs["Key"].startswith(f"library/{world.A.id}/{lib.clip}/")
    # The thumbnail's token does not open the video, nor another clip.
    thumb = item["thumbnail_url"]
    assert lib.client.fetch(thumb.replace("/thumb/", "/clip/"))[0].status_code == 401
    assert lib.client.fetch(thumb.replace("/thumb/", "/whole/"))[0].status_code == 401
    assert lib.client.fetch(item["stream_url"].replace(lib.clip, str(uuid.uuid4())))[0].status_code == 401
    assert lib.client.fetch(item["stream_url"].split("?")[0] + "?m=x")[0].status_code == 401


def test_a_link_opens_only_with_its_own_tokens_and_they_open_nothing_else(db, world, api, lib):
    from apps.api.routers.hls_proxy import create_hls_token
    from apps.api.services.auth_service import create_access_token

    second = Client(api, _link(api, world.editor, [lib.list])["token"])
    api.as_(None)
    lib.client.unlock()
    for foreign in (lib.client.session, create_access_token(str(world.editor.id), 0),
                    create_hls_token("library")):
        second.session = foreign
        assert second.get("/clips").status_code == 401
    # Nor is a client's session or media token good at the file proxy.
    media = lib.client.clips()["items"][0]["stream_url"].split("?m=")[1]
    for token in (lib.client.session, media):
        assert api.get(f"/stream/hls/clip.mp4?token={token}").status_code == 403
    # A media token is not a session either.
    lib.client.session = media
    assert lib.client.get("/clips").status_code == 401


def test_a_clients_trim_changes_nothing_of_the_teams(db, world, api, lib, sent):
    db.expire_all()

    def state():
        db.expire_all()
        s, c = db.get(Snippet, world.SC.id), db.get(LibraryClip, uuid.UUID(lib.clip))
        return (s.title, s.start_ms, s.end_ms, s.status, s.user_edited_at,
                c.title, c.in_ms, c.out_ms, c.s3_key, c.updated_at)

    before = state()
    lib.client.unlock()
    r = lib.client.cut(lib.clip, 500, 3000, "9:16")
    assert r.status_code == 200 and r.json()["status"] == "queued" and r.json()["download_url"] is None
    assert sent[-1] == ("render_library_download", r.json()["id"])
    # The same cut again is the same download, not a second render.
    n = len(sent)
    assert lib.client.cut(lib.clip, 500, 3000, "9:16").json()["id"] == r.json()["id"]
    assert len(sent) == n
    assert state() == before
    # There is no way to write to a clip, by any method.
    for method in ("patch", "put", "delete", "post"):
        r = getattr(lib.client.http, method)(f"{lib.client.base}/clips/{lib.clip}", headers=lib.client.headers)
        assert r.status_code in (404, 405)


def test_the_link_decides_about_downloads_and_trimming(db, world, api, lib):
    url = f"/library/links/{lib.link['id']}"
    c = lib.client
    c.unlock()
    trimmed = c.cut(lib.clip, 500, 3000).json()["id"]
    whole = c.cut(lib.clip, 0, 5000).json()["download_url"]

    api.as_(world.editor).patch(url, json={"allow_trim": False})
    api.as_(None)
    assert c.cut(lib.clip, 500, 3000).status_code == 403
    assert c.get(f"/downloads/{trimmed}").status_code == 403
    assert c.fetch(whole)[0].status_code == 403
    assert c.cut(lib.clip, 1000, 4000).status_code == 200  # the team's own cut

    api.as_(world.editor).patch(url, json={"allow_download": False})
    api.as_(None)
    assert c.cut(lib.clip, 1000, 4000).status_code == 403
    assert c.clips()["total"] == 1  # still there to watch


def test_cuts_outside_the_saved_file_are_refused(db, world, api, lib):
    lib.client.unlock()
    for start, end, aspect in ((0, 5001, "original"), (0, 500, "original"), (3000, 2000, "original"),
                               (-1, 3000, "original"), (0, 3000, "1:1")):
        assert lib.client.cut(lib.clip, start, end, aspect).status_code == 422
    assert db.query(LibraryDownload).count() == 0


def test_a_link_has_only_so_many_renders_at_once(db, world, api, lib):
    lib.client.unlock()
    codes = [lib.client.cut(lib.clip, i * 100, 3000).status_code for i in range(5)]
    assert codes == [200, 200, 200, 429, 429]


def test_password_guesses_are_metered(db, world, api, lib):
    with patch("apps.api.middleware.rate_limit.check_rate_limit",
               side_effect=lambda _k, action, *_a: (action != "library_unlock_token", 60)):
        assert lib.client.unlock().status_code == 429


def test_the_maker_sees_what_the_client_did_and_nobody_else_does(db, world, api, lib):
    lib.client.unlock()
    lib.client.cut(lib.clip, 500, 3000, "16:9")
    url = f"/library/links/{lib.link['id']}"
    rows = api.as_(world.editor).get(f"{url}/activity").json()
    assert {r["action"] for r in rows} == {"opened", "downloaded"}
    [download] = [r for r in rows if r["action"] == "downloaded"]
    assert download["detail"] == {"start_ms": 500, "end_ms": 3000, "aspect": "16:9"}
    for user in (world.viewer, world.owner):
        assert api.as_(user).get(f"{url}/activity").status_code == 404
        assert api.as_(user).delete(url).status_code == 404
        r = api.as_(user).get("/library/links", params=_in())
        assert r.json() == []
    assert len(api.as_(world.admin).get("/library/links", params=_in()).json()) == 1


def test_taken_out_of_the_project_the_maker_loses_their_link(db, world, api, lib):
    url = f"/library/links/{lib.link['id']}"
    db.query(ProjectMember).filter(
        ProjectMember.project_id == world.A.id, ProjectMember.user_id == world.editor.id,
    ).update({"deleted_at": datetime.now(timezone.utc)})
    db.commit()
    editor = api.as_(world.editor)
    assert editor.patch(url, json={"name": "still mine"}).status_code == 404
    assert editor.get(f"{url}/activity").status_code == 404
    assert editor.delete(url).status_code == 404
    assert editor.get("/library/links", params=_in()).status_code == 404
    assert api.as_(world.admin).get(f"{url}/activity").status_code == 200


def test_a_satellite_neither_saves_nor_shares(db, world, api, lib):
    with patch("apps.api.routers.library.is_satellite", return_value=True), \
         patch("apps.api.services.sync_role.is_satellite", return_value=True):
        _save(api, world.editor, world.SC.id, status=409)
        _link(api, world.editor, [lib.list], status=409)


# ═══ Search ════════════════════════════════════════════════════════════════

DOCS = [
    Doc(1, "The jump that nearly failed", "Marcel Hirscher", ["Fear", "Racing"], ["Kitzbühel 2026"],
        "I was afraid at the start"),
    Doc(2, "Morning routine", "Marcel Hirscher", ["Training"], [], "coffee first then the gym"),
    Doc(3, "On losing", "Anna Berger", ["Fear"], [], "you learn more when you fail"),
    Doc(4, "Sponsors", "Ben", ["Business"], [], "contracts and money"),
]


def _found(q, docs=DOCS):
    return [(m.id, m.kind) for m in library_search.search(q, docs)]


def test_real_matches_come_first_and_related_ones_are_marked_close():
    assert _found("jump") == [(1, "exact"), (3, "close"), (2, "close")]  # shares topic, then speaker
    assert _found("money") == [(4, "exact")]
    assert _found("submarine") == []
    assert _found("") == []


def test_accents_case_word_starts_and_typos():
    assert _found("KITZBUHEL")[0] == (1, "exact")
    assert _found("kitz")[0] == (1, "exact")
    assert {i for i, k in _found("Hirsher") if k == "close"} == {1, 2}
    assert _found("the jump")[0] == (1, "exact")


def test_part_of_a_query_is_close_not_exact():
    assert _found("jump trampoline") == [(1, "close")]
    assert _found("jump trampoline olympics") == []


def test_search_by_meaning_adds_close_results_and_never_breaks_search():
    import sys
    import types

    fake = types.ModuleType("apps.api.services.ai_search")
    with patch.dict(sys.modules, {"apps.api.services.ai_search": fake}), \
            patch("apps.api.services.ai_search", fake, create=True):
        fake.rank_texts = lambda q, texts: [(4, 0.9), (2, 0.1)]
        assert _found("salary") == [(4, "close")]
        fake.rank_texts = lambda q, texts: None
        assert _found("money") == [(4, "exact")]
        fake.rank_texts = MagicMock(side_effect=RuntimeError("model is down"))
        assert _found("money") == [(4, "exact")]


def test_the_ai_is_warmed_with_the_very_text_it_is_later_asked_about(db, world, api):
    import sys
    import types

    warmed, ranked = [], []
    fake = types.ModuleType("apps.api.services.ai_search")
    fake.MEANING_CUTOFF = 0.4
    fake.warm_texts = warmed.extend
    fake.rank_texts = lambda q, items: ranked.extend(t for _, t in items) or []
    with patch.dict(sys.modules, {"apps.api.services.ai_search": fake}), \
            patch("apps.api.services.ai_search", fake, create=True):
        list_id = _list(api, world.editor)
        clip_id = _save(api, world.editor, world.D1.id, list_ids=[list_id])
        _ready(db, clip_id)
        for change in (None, {"title": "Another name"}):
            if change:
                r = api.as_(world.editor).patch(f"/library/clips/{clip_id}", json=change)
                assert r.status_code == 200
            api.as_(world.editor).get("/library/clips", params={**_in(), "q": "power"})
            assert ranked[-1] == warmed[-1]
        assert len(warmed) == 2 and warmed[0] != warmed[1]


def test_search_filters_and_facets_over_http(db, world, api, lib):
    second = _save(api, world.editor, world.D1.id)
    _ready(db, second)
    # Saved within the same second, the two can tie and swap places.
    for clip_id, day in ((lib.clip, 1), (second, 2)):
        db.get(LibraryClip, uuid.UUID(clip_id)).created_at = datetime(2026, 1, day, tzinfo=timezone.utc)
    db.commit()
    get = lambda **p: api.as_(world.viewer).get("/library/clips", params={**_in(), **p}).json()  # noqa: E731
    page = get(q="river")
    assert [(i["id"], i["match"]) for i in page["items"]] == [(lib.clip, "exact"), (second, "close")]
    assert get(topic="climate")["total"] == 1 and get(list_id=lib.list)["total"] == 1
    assert [i["id"] for i in get(sort="longest")["items"]] == [second, lib.clip]
    assert get(topic="climate")["facets"] == get()["facets"]
    assert get(page=2, page_size=1)["items"][0]["id"] == lib.clip


# ═══ Rendering ═════════════════════════════════════════════════════════════


@needs_ffmpeg
def test_real_render_keeps_every_speaking_microphone_and_cuts_from_the_copy(db, world, api, tmp_path):
    """Track 0 is silent and track 1 has a tone: a first-track export would be mute."""
    from apps.api.tasks import library_tasks

    source = tmp_path / "source.mov"
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=s=640x360:r=25:d=24",
                    "-f", "lavfi", "-i", "anullsrc=d=24", "-f", "lavfi", "-i", "sine=440:d=24",
                    "-map", "0", "-map", "1", "-map", "2", "-c:v", "libx264", "-preset", "ultrafast",
                    "-c:a", "aac", str(source)], check=True)
    clip_id = _save(api, world.editor, f"moment:{world.alpha_mf.id}:20000",
                    start_ms=20000, end_ms=22000, extra_ms=500)
    store = {world.alpha_mf.s3_key_raw: source}

    def upload(path, _bucket, key, ExtraArgs=None):  # noqa: N803
        store[key] = tmp_path / key.replace("/", "_")
        shutil.copy(path, store[key])

    client = MagicMock()
    client.upload_file.side_effect = upload
    with patch.object(library_tasks, "SessionLocal", lambda: _NoClose(db)), \
         patch.object(library_tasks, "_presigned_input_url", lambda k: str(store[k])), \
         patch.object(library_tasks.s3_service, "get_s3_client", return_value=client):
        library_tasks.render_library_clip(clip_id)
        db.expire_all()
        clip = db.get(LibraryClip, uuid.UUID(clip_id))
        assert (clip.status, clip.error) == ("ready", None)
        assert store[clip.thumb_key].stat().st_size > 0
        assert _probe(store[clip.s3_key]) == (640, 360, pytest.approx(3.0, abs=0.1))
        assert _loudness(store[clip.s3_key]) > -40

        del store[world.alpha_mf.s3_key_raw]  # a cut never goes back to the source
        for aspect, size in (("original", (640, 360)), ("9:16", (1080, 1920))):
            row = api.as_(world.editor).post(f"/library/clips/{clip_id}/downloads", json={
                "start_ms": 500, "end_ms": 2000, "aspect": aspect}).json()
            library_tasks.render_library_download(row["id"])
            db.expire_all()
            done = db.get(LibraryDownload, uuid.UUID(row["id"]))
            assert (done.status, done.error) == ("done", None)
            assert _probe(store[done.s3_key]) == (*size, pytest.approx(1.5, abs=0.1))


def _probe(path):
    out = json.loads(subprocess.run(
        ["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", str(path)],
        capture_output=True, check=True).stdout)
    video = next(s for s in out["streams"] if s["codec_type"] == "video")
    return video["width"], video["height"], float(out["format"]["duration"])


def _loudness(path):
    err = subprocess.run(["ffmpeg", "-i", str(path), "-af", "volumedetect", "-f", "null", "-"],
                         capture_output=True, text=True).stderr
    return float(err.split("mean_volume:")[1].split("dB")[0])


def test_a_failed_render_says_so_and_can_be_tried_again(db, world, api, sent):
    from apps.api.tasks import library_tasks

    clip_id = _save(api, world.editor, world.SC.id)
    assert api.as_(world.editor).post(f"/library/clips/{clip_id}/retry").status_code == 409
    with patch.object(library_tasks, "SessionLocal", lambda: _NoClose(db)), \
         patch.object(library_tasks, "_presigned_input_url", lambda k: k), \
         patch.object(library_tasks, "_run_ffmpeg", return_value=(1, "No such file")):
        library_tasks.render_library_clip(clip_id)
    db.expire_all()
    assert db.get(LibraryClip, uuid.UUID(clip_id)).status == "failed"
    r = api.as_(world.editor).post(f"/library/clips/{clip_id}/retry")
    assert r.status_code == 200 and r.json()["status"] == "rendering"
    assert sent[-1] == ("render_library_clip", clip_id)


def test_the_sweep_drops_old_cuts_and_keeps_clips(db, world, api, lib):
    from apps.api.tasks import library_tasks

    lib.client.unlock()
    old, new = (uuid.UUID(lib.client.cut(lib.clip, i, 3000).json()["id"]) for i in (0, 100))
    db.query(LibraryDownload).filter(LibraryDownload.id == old).update({
        "s3_key": "library/x/old.mp4", "status": "done",
        "updated_at": datetime.now(timezone.utc) - timedelta(days=8)})
    db.commit()
    bucket = FakeBucket()
    with patch.object(library_tasks, "SessionLocal", lambda: _NoClose(db)), \
         patch.object(library_tasks.s3_service, "delete_object", bucket.delete):
        assert library_tasks.sweep_library_downloads() == {"dropped": 1}
    assert bucket.deleted == ["library/x/old.mp4"]
    assert [r.id for r in db.query(LibraryDownload).all()] == [new]
    assert db.query(LibraryClip).count() == 1 and db.query(LibraryLinkActivity).count() == 3


# ── The green tick ──────────────────────────────────────────────────────────


@pytest.fixture
def ticks(sent):
    def record(task, *args, **_kw):
        sent.append((task.name, *args))

    with patch("apps.api.routers.snippet.send_task_safe", record):
        yield sent


def _patch(api, world, snippet, **body):
    r = api.as_(world.editor).patch(f"/snippets/{snippet.id}", json=body)
    assert r.status_code == 200, r.text


def _copies(db, snippet):
    db.expire_all()
    return db.query(LibraryClip).filter(LibraryClip.snippet_id == snippet.id).all()


def _shown(api, user):
    return [c["id"] for c in api.as_(user).get("/library/clips", params=_in()).json()["items"]]


def test_the_tick_adds_the_clip_once_and_exactly_its_range(db, world, api, ticks):
    _patch(api, world, world.SC, status="approved")
    _patch(api, world, world.SC, status="approved")
    [copy] = _copies(db, world.SC)
    assert ticks == [("render_library_clip", str(copy.id))]
    assert (copy.source_start_ms, copy.source_end_ms) == (world.SC.start_ms, world.SC.end_ms)
    assert _shown(api, world.editor) == [str(copy.id)]


def _clip_ids(api, world):
    r = api.as_(world.editor).get(f"/projects/{world.A.id}/snippet/search")
    assert r.status_code == 200, r.text
    return [c["id"] for g in r.json()["groups"] for c in g["items"]]


def test_a_ticked_clip_moves_off_the_clips_page_and_stays_in_the_library(db, world, api, ticks):
    assert str(world.SC.id) in _clip_ids(api, world)
    _patch(api, world, world.SC, status="approved")
    assert str(world.SC.id) not in _clip_ids(api, world)
    [copy] = _copies(db, world.SC)
    _patch(api, world, world.SC, status="suggested")  # an archive keeps it
    assert _shown(api, world.editor) == [str(copy.id)]


def test_a_new_trim_of_a_ticked_clip_renders_its_copy_again(db, world, api, ticks):
    _patch(api, world, world.SC, status="approved")
    [copy] = _copies(db, world.SC)
    _ready(db, str(copy.id))
    end = world.SC.end_ms - 1000
    _patch(api, world, world.SC, end_ms=end, title="Shorter")
    [copy] = _copies(db, world.SC)
    assert (copy.source_end_ms, copy.status, copy.title) == (end, "rendering", "Shorter")
    assert len(ticks) == 2


def test_clips_ticked_earlier_are_found_and_added_once(db, world, api):
    db.query(Snippet).filter(Snippet.id == world.SC.id).update({"status": "approved"})
    db.commit()
    assert world.SC.id in library.unsynced_ticks(db)
    assert len(library.sync_ticked(db, world.SC.id)) == 1
    assert world.SC.id not in library.unsynced_ticks(db)


def test_deleting_the_copy_removes_the_tick(db, world, api, ticks):
    _patch(api, world, world.SC, status="approved")
    [copy] = _copies(db, world.SC)
    assert api.as_(world.editor).delete(f"/library/clips/{copy.id}").status_code == 204
    assert world.SC.id not in library.unsynced_ticks(db)
    db.expire_all()
    assert db.get(Snippet, world.SC.id).status.value == "suggested"
    assert str(world.SC.id) in _clip_ids(api, world)


# ── Stars ───────────────────────────────────────────────────────────────────


def _rate(api, user, clip, stars):
    return api.as_(user).put(f"/library/clips/{clip}/rating", json={"stars": stars})


def _client_rate(client, clip, name, stars):
    return client.http.post(f"{client.base}/clips/{clip}/rating", headers=client.headers,
                            json={"name": name, "stars": stars})


def test_every_member_votes_once_and_can_take_it_back(db, world, api, lib):
    assert _rate(api, world.viewer, lib.clip, 5).status_code == 200
    r = _rate(api, world.viewer, lib.clip, 2)
    assert r.json() == {"rating": 2.0, "votes": 1, "my_stars": 2}
    assert _rate(api, world.editor, lib.clip, 5).json()["rating"] == 3.5
    assert _rate(api, world.viewer, lib.clip, 0).json() == {"rating": 5.0, "votes": 1, "my_stars": None}
    assert _rate(api, world.outsider, lib.clip, 5).status_code == 404


def test_a_client_votes_under_a_name_and_only_on_the_links_clips(db, world, api, lib):
    lib.client.unlock()
    assert _client_rate(lib.client, lib.clip, "Pat  Producer", 4).status_code == 200
    assert _client_rate(lib.client, lib.clip, "pat producer", 3).json()["votes"] == 1
    assert _client_rate(lib.client, lib.clip, "   ", 3).status_code == 422
    r = lib.client.http.get(f"{lib.client.base}/clips",
                            headers={**lib.client.headers, "X-Library-Voter": "Pat%20Producer"})
    assert r.json()["items"][0]["my_stars"] == 3
    other = _save(api, world.editor, world.SC.id)
    _ready(db, other)
    assert _client_rate(lib.client, other, "Pat", 5).status_code == 404


def test_the_better_rated_comes_first_among_what_fits(db, world, api, lib):
    newer = _save(api, world.editor, world.SC.id)
    _ready(db, newer)

    def order(**params):
        r = api.as_(world.editor).get("/library/clips", params={**_in(), **params})
        return [c["id"] for c in r.json()["items"]]

    assert order() == [newer, lib.clip]
    _rate(api, world.editor, lib.clip, 5)
    assert order() == [lib.clip, newer]
    assert order(sort="newest") == [newer, lib.clip]
    _rate(api, world.editor, lib.clip, 1)
    assert order() == [newer, lib.clip]
