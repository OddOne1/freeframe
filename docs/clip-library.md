# Clip library and client links

The clip library is the archive of clips worth keeping. The SocialSnippet page is where clips are found and
worked on; the library is where the good ones go, sorted into lists, and what clients get to see.

## How it works

- **The green tick moves a clip here.** Approving a SocialSnippet clip renders a copy into the library, and the
  clip leaves the Clips page. The library is an archive: a clip stays until someone deletes it here, and deleting it
  puts the clip back on the Clips page, unticked. Clips ticked before this existed are moved by a sweep
  (`sync_library_ticks`, every 2 minutes, 10 at a time). Audio-only clips cannot be held and stay on the Clips page.
- **Saving by hand.** "Save to library" (the bookmark) copies a clip that is not ticked; the clip stays where it is.
  Nothing done in the library changes a clip.
- **Room for trimming.** A copy holds the clip and, if asked for, up to 30 seconds either side (the dialog offers
  2, 5 or 10). *Everything in the file can be watched, heard and read by a client*, not only the part between the
  in and out points.
- **One library per project**, the Library tab of SocialSnippet, next to Clips and Files. Every member sees it, and
  it stays reachable where SocialSnippet is switched off if something was saved. Clips, lists and client links belong to
  that project; nothing is shared between projects.
- **Lists** are a person, an event, a topic or a collection. A clip can be in several.
- **Stars.** Every project member, whatever their role, and everybody with a client link can give a clip 1 to 5
  stars. A client types a name once; that name on that link is one vote. Among the clips that fit, "Best match"
  puts the better rated first: real matches still come before close ones. An unrated clip ranks as average, so
  one five does not beat twenty, and a poorly rated clip ranks below an unrated one.
- **Search** covers title, speaker, topics, lists and what is said. Real matches come first. Below them, under "These
  come close", are misspellings, partial matches and related clips. If the server offers local AI ranking,
  close matches also go by meaning; without it search works the same, minus that.
- **Sound.** Every audio track somebody speaks on in the range is mixed in, so a second microphone is not lost.

### Who can do what

| | See saved clips and lists | Save, edit, delete, make lists | Share with clients |
|---|---|---|---|
| Owner, admin, editor of the project | yes | yes | yes |
| Reviewer, viewer | yes | no | no |
| Not in the project | no | no | no |
| Client with a link | the link's lists only | no | no |

A list is renamed or deleted by whoever made it (or a superadmin). A link is managed by whoever made it, while
they are still in the project (or by a superadmin).

## Security design of client links

### What is protected

1. The team's work: projects, originals, SocialSnippet clips, transcripts. A client must not be able to change
   or see any of it.
2. The saved clips: only for people who have both the link and its password, for as long as the team wants.

### Who we defend against

| Who | What they have |
|---|---|
| A stranger | Nothing, or a link found in a forwarded mail or a browser history |
| A client | Link and password, and any tool they like, not only our page |
| A former client | Everything they had before the link was switched off, including addresses of videos |

### The rules

**A client cannot change anything of the team's.** The client routes (`routers/library_client.py`) write four
things: the activity log, the time of the last visit, a row describing a cut to render, and the client's stars. No client route touches a saved clip, a
list, or a SocialSnippet clip. A trim exists in the client's page and in the file they download.

**One query decides what a client sees.** Every read starts from `link_clips()`: finished clips, in one of the
link's lists, of the link's one project, while that project is live and the link's *creator* can edit it. If
that person leaves the project or loses the editor role, the link empties at the same moment. Clients never get the name or id of a
project or source file.

**Always a password.** At least 8 characters; the page suggests one with about 59 bits. Only a bcrypt hash is stored,
so the password is shown once and can be replaced but not looked up.

**Revoking works at once.** Every request looks the link up again, *including every request for video bytes*.
Switching a link off, deleting it, changing its password or letting it expire stops addresses that were
already handed out. This is stricter than the older share links, whose video and download addresses keep working for 24
to 72 hours. Video therefore goes through the API instead of straight from storage, marked
`private, no-store`.

**A dead link says nothing.** Unknown, off, expired, or its creator's account deactivated or deleted: the same 404, before a password
is asked for. A working link says only that it needs a password, not even its name.

**Tokens are narrow.** The address holds 256 random bits. The session (12 hours) is kept in the browser tab and sent
in a header, so no other site can use it. A video address (4 hours) names one object of one link. All of
them carry the link's version, which changes with the password and when the link is switched off. None is accepted as a
FreeFrame login.

**Limits.** 20 password attempts per 10 minutes per link, and 60 per address; 60 downloads an hour per link; 3
renders at a time per link.

**The page.** Not indexed by search engines, and it does not pass its address on to other sites.

**Satellites** (see [server-sync.md](server-sync.md)) refuse client links entirely.

### What this does not protect against

- **A client who may watch can keep a copy.** "Allow downloads" off removes the download and refuses it on the
  server, but the player needs the video, and the video can be saved from it.
- **Stars are not proof of who voted.** Somebody with a link can vote again under another name (300 votes an hour
  per link at most). Links are for people you invited.
- **A password passed on.** The log shows what was done through a link, not who did it. Use one link per client.
- **A leaked link can be blocked on purpose.** Someone with the address can use up the password attempts, and the
  client then waits up to 10 minutes. They still get in nowhere.
- **If Redis is down, the limits do not apply**, as everywhere in FreeFrame. The suggested password stays out of reach of
  guessing.
- **A download that is already running** when a link is switched off runs to its end.

### Tests

`apps/api/tests/test_library.py` is written as attacks on the rules above and runs on SQLite and Postgres.

## Not there yet

- Search looks through the newest 5,000 clips a reader may see. Older ones do not appear, without a notice.
  A misspelt three-word search over 5,000 clips takes about a second of server time.

- Audio-only clips cannot be saved.
- Library files are not counted in the storage display.
