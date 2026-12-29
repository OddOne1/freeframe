# Direct machine-to-machine transfers

FreeFrame Desktop can send files straight from one Mac to another. Everyone signed in to the same FreeFrame server sees everyone else's online machines under **Machines**. This works on the same network and over the internet. File bytes go machine to machine and are never stored on, or readable by, the FreeFrame server.

## How it works

```
 Mac A ──(1) presence, signed──▶ FreeFrame API ◀──(1) presence, signed── Mac B
 Mac A ──(2) offer/answer/ICE, signed by device key, via API inbox ──▶ Mac B
 Mac A ════════(3) WebRTC data channel, DTLS-encrypted, direct═══════▶ Mac B
                 (or, opt-in, through coturn: still DTLS end to end)
```

1. **Presence.** Each app has an Ed25519 device key, kept in the macOS Keychain via `safeStorage`. Every 20 s the app announces itself with a signature over `(user id, device id, timestamp)`. The device id is `base64url(sha256(public key))[:22]`, and the server enforces that. An entry expires after 60 s.
2. **Signaling.** The WebRTC offer, answer and ICE candidates go through a per-device inbox on the API (`POST /peers/signal`, long-poll `GET /peers/signals`). Every message is signed by the sending device. The receiver checks that the signature verifies against the key whose hash is the server-stamped sender id.
3. **Transfer.** The transfer runs over a WebRTC data channel from libdatachannel (`node-datachannel`, MPL-2.0), in the Electron main process.
   - DTLS encrypts every byte. The DTLS fingerprint is part of the signed SDP, so the server can't swap in its own certificate.
   - The receiver must accept each transfer and picks the folder in a native dialog.
   - Every file is xxHash64-verified by re-reading it from the receiver's disk.
   - Nothing is overwritten. A clashing name gets ` (1)`.
   - A dropped transfer keeps its `.ffpart`, and sending again resumes from it.

4. **Same network: the fast path.** File bytes move to a plain TCP connection (`peer-fast.js`), because the data channel's SCTP stack tops out around 100 MB/s.
   - The receiver makes a random key and sends it over the data channel, so only the Mac that passed the signed handshake can use the connection. Every frame is AES-256-GCM.
   - The listener exists only while an accepted transfer waits for its connection, on a random port, and takes one sender.
   - With several network ports (say Wi-Fi and 10GbE) the faster one that both Macs share is tried first.
   - If no connection can be made (firewall, different networks, an older app on either end), the bytes go over the data channel as before. The FreeFrame server is not involved and needs no update.
   - If the connection drops, or goes silent for 15 s, the transfer carries on over the data channel from what is already on disk.

### Safety codes

A malicious server can't read or alter a transfer between two machines that trust each other's keys. What it *could* do is introduce its own device under a colleague's name. To rule that out, two people compare a 20-digit code once (**Machines › Verify**, or in the incoming prompt). After that the device is pinned. The code is 20 digits rather than 6 because both public keys are known in advance, so a short code could be brute-forced offline.

### NAT traversal

ICE tries each path in order:

1. LAN host candidates.
2. STUN hole-punching, plus IPv6 where both ends have it.
3. TURN, only if the user has turned on **Settings › Machines › Allow encrypted relay** *and* the server runs a relay.

Without a relay, pairs behind symmetric NAT or strict corporate firewalls can't connect. The app says so and points at the relay setting.

## Shared folders

A user can share specific folders or drives from their Mac (**Machines › Shared from this Mac › Share a folder…**). Colleagues on the same server then see a **Browse** button on that machine. They can navigate the folders and copy files or whole folders to their own Mac. A copy is an ordinary transfer over the same encrypted channel, verified the same way. It starts without a prompt because the requester asked for it: their app generated the pull token and only auto-accepts a transfer carrying that token from that machine within two minutes.

Safeguards, agreed with the owner on 2026-12-18:

1. **Specific folders only, read-only.** Only the folders the owner added can be reached. Every requested path is resolved with `realpath` and must stay inside the share's real root, so `..` and symlinks can't escape. Symlinks aren't even listed. The protocol has no write, rename or delete operation at all.
2. **Access log and revocation.** Each folder open (deduplicated per person, folder and minute) and each copy is appended to `shares-log.jsonl` on the owner's Mac and shown under **Recent access**.
   - **Revoke** cuts a person off from all shares on that Mac. It closes their open browse sessions and in-flight copies at once, and new attempts are refused with a clear message.
   - **Stop sharing** removes one folder. Access is re-checked on every request.
3. **Only while the owner's app is running.** The files are served by the owner's app process. Nothing is copied to a server, and the server only learns *how many* folders a machine shares, never their names or paths.

## Running STUN/TURN (optional, self-hosted)

Everything is open source and self-hosted. No third-party STUN is used by default.

```bash
# .env.prod
PEER_STUN_URLS=stun:files.example.com:3478
PEER_TURN_URLS=turn:files.example.com:3478?transport=udp,turn:files.example.com:3478?transport=tcp
PEER_TURN_SECRET=$(openssl rand -hex 32)

docker compose --env-file .env.prod -f docker-compose.prod.yml --profile relay up -d coturn
```

Open 3478/udp+tcp and 49160–49200/udp on the host. The TURN credentials are coturn REST-API style (`use-auth-secret`). The API mints them per connection and they expire after `PEER_TURN_TTL_SECONDS` (24 h). The compose file denies relaying to private address ranges, so the relay can't be used to reach the server's own network.

Leave the URLs empty for LAN-only transfers. Set `PEER_TRANSFERS_ENABLED=false` to turn the feature off for the whole server.

## Limits and known gaps

- **Throughput.** On one Linux test machine running both ends, a 2 GB transfer including verification went at about 100 MB/s over the data channel and 500–600 MB/s over the fast path. It has not been measured between two Macs on 10GbE. Internet and relay transfers still use the data channel.
- **Signature algorithm.** Device keys are Ed25519 because Node in Electron 31 has no post-quantum signatures. The keys only authenticate live handshakes, so a future quantum attacker can't use recorded traffic to forge one after the fact. Key exchange is libdatachannel's DTLS (ECDHE).
- **Windows** isn't built, like the rest of the desktop app.
- **macOS firewall.** If the receiving Mac blocks incoming connections for the app, transfers still work, at data-channel speed.
- **macOS prompts.** The first same-network send triggers macOS's Local Network permission prompt (the app ships `NSLocalNetworkUsageDescription`). An unsigned dev build may also trigger the firewall's "accept incoming connections" prompt.

## Tests

- `apps/api/tests/test_peers.py`: presence signatures, device/account binding, inbox isolation, sender stamping, rate limit, TURN credential format (fakeredis).
- `apps/desktop/scripts/test-peer-transfer.js` (`pnpm test:peers`): two real WebRTC peers in one process. Covers folder transfer, no-overwrite, decline, resume, a corrupt resume caught by verification, cancel, forged/stale/tampered signals, path traversal and ICE server parsing. For shared folders it covers listing, `..`/symlink escapes, a pull with no prompt and full verification, a forged pull token still prompting, the access log, revocation closing open sessions, and stop-sharing.
