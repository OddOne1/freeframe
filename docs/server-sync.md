# Server-to-server backup (satellite → primary)

Back a travelling FreeFrame server up to a main one. A small SSD server on a
production (the **satellite**) is plugged in at night. It sends every original
to the **primary** one file at a time. Each file counts as backed up only after
both servers have computed the same SHA-256 for it.

Nothing ever flows back to the satellite, and nothing is ever deleted on it.
Comments, approvals and other review data are not part of satellite backup.
SocialSnippet is switched off on a satellite. The primary transcribes
everything it receives, so clips are made there.

> A full two-way **mirror** between servers is intentionally not built yet. If
> it is added later, it has to mirror everything (comments, approvals, the
> whole toolset) for redundancy. Mirroring only files would not be enough.

## Setting it up (once)

1. **On the primary:** Settings → Admin → Server sync → *Create pairing code*.
   The code is single use and valid for 15 minutes.
2. **On the satellite:** in the same tab, enter the primary's API address
   (for example `https://frame.example.com/api`), the code, and a name for the
   satellite. Both servers then show each other's key fingerprint, and you can
   check that they match.
3. **On the satellite:** for each project, choose where it goes on the primary.
   That can be an existing project or a new one, and you can name the new one.
4. **On the primary:** approve each project. You can still redirect it to a
   different project before approving.

Pairing is stored in both databases. Turning either server off and on doesn't
affect it.

## What happens every night

The `sync_worker` runs `sync_push_tick` every minute. On a satellite that can
reach its primary, each run:

1. pulls the primary's approvals,
2. queues every original in an approved project that is not queued yet,
3. hashes each original (SHA-256) from the satellite's own storage,
4. sends files **one at a time, oldest first**, as multipart uploads straight
   into the primary's storage,
5. waits for the primary to read the stored file back and hash it. Matching
   hashes mean *backed up*. On a mismatch the primary deletes the bad copy and
   the satellite sends the file again.

If the cable is pulled or the satellite is switched off mid-file, the next run
asks the primary which parts it already holds and sends only the rest.

On the primary, a verified file goes through the usual processing: previews,
HLS and transcripts. It lands in the same folder path as on the satellite, and
a new version of a satellite file becomes a new version of the same asset.

Each project on the satellite shows **Safe to wipe** once every file in it is
backed up and verified.

## Network and security

- The satellite connects to the primary only, over HTTPS. Plain `http://` is
  refused unless `SYNC_ALLOW_INSECURE_HTTP=true`, which is only for a cable or
  a trusted LAN. The satellite also has to reach the primary's
  `S3_PUBLIC_ENDPOINT`, the same address browsers upload to.
- Every request is signed with the satellite's own ECDSA P-384 key. The
  signature covers the method, path, time, nonce and body hash. Requests older
  than 5 minutes and replays are refused. No password or token is sent.
- A satellite can only list project names, propose links, and send files into
  projects the primary's admin approved.
- The private key is stored encrypted with a key derived from `JWT_SECRET`. If
  `JWT_SECRET` changes, unpair and pair again.
- Unpairing on either side stops the backup. Files already copied stay on both
  servers.

## Backing up from offsite

A satellite does not need to be on the same network as the primary. It works
from a hotel, a set or a phone hotspot, behind NAT, with no port forwarding.

- The satellite only makes outgoing HTTPS connections. Nothing ever connects
  to it, so no ports need to be opened where it is.
- The primary's API address and its `S3_PUBLIC_ENDPOINT` must be reachable from
  the internet over HTTPS (for example through Cloudflare or a reverse proxy).
  If either is only on the office LAN, offsite backups fail with "primary
  unreachable".
- Hotel Wi-Fi login pages: if the network redirects to a sign-in page, the
  satellite stops and asks you to sign in to the Wi-Fi first. Open any web page on
  that network once, accept the terms, and the next run carries on.
- Wrong clock: a satellite that was off for weeks can have a wrong clock. The
  primary tells it the right time and it corrects itself, so signatures still
  pass.
- Slow links: each file part gets its upload address just before it is sent,
  so a part never fails because its address expired. An interrupted file
  resumes from the last finished part on the next run.

## No sharing from a satellite

A satellite only backs up. It cannot create share links, collection shares or
social snippets, and existing share links on it stop working once it is
paired. Share from the primary instead. The web app hides the share buttons
on a satellite.

## Not yet covered

- Carousels are skipped and shown as such.
- One primary per satellite.
- Hotel uplinks are slow. At 20–50 Mbit/s, 300 GB takes 13–33 hours, so very
  large camera originals may need several nights.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `SYNC_ALLOW_INSECURE_HTTP` | `false` | Allow an `http://` primary address |
| `SYNC_PAIRING_CODE_MINUTES` | `15` | How long a pairing code is valid |
| `SYNC_SIGNATURE_MAX_SKEW_SECONDS` | `300` | Allowed clock difference between the servers |
| `SYNC_PUSH_RUN_SECONDS` | `3000` | How long one push run may hold the worker |
| `SYNC_MAX_ATTEMPTS` | `5` | Failures before a file waits for a manual retry |
