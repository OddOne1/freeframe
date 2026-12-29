/**
 * Direct machine-to-machine file transfer over a WebRTC data channel.
 *
 * The channel is libdatachannel (via `node-datachannel`, MPL-2.0), running in
 * the main process so files stream straight from and to disk. WebRTC gives
 * us the two hard parts for free and in a well-trodden form:
 *   - NAT traversal (ICE: LAN host candidates, STUN hole-punching, and an
 *     optional TURN relay — all self-hosted coturn);
 *   - encryption: every byte is DTLS. The DTLS certificate fingerprint sits
 *     in the SDP, the SDP is signed by the sending device's key
 *     (peer-directory.js), and libdatachannel refuses a peer whose
 *     certificate doesn't match it. A relay therefore forwards ciphertext it
 *     cannot read, and the server that carried the handshake can't swap in
 *     its own certificate without breaking the signature.
 *
 * On top of the channel this module speaks a small protocol (JSON control
 * messages + binary chunks on ONE ordered, reliable channel, so data can
 * never overtake its own FILE header):
 *
 *   sender                         receiver
 *   manifest {files, total}  ->
 *                            <-    accept {offsets} | decline
 *   file {i, offset}         ->
 *   <binary chunks>          ->    (written to <name>.ffpart)
 *                            <-    ack {bytes}       (flow control)
 *   end {i, size, hash}      ->    re-read from disk, re-hash, compare
 *                            <-    result {i, ok}
 *   done                     ->
 *
 * On the same network the `file`, binary and `end` messages move to a plain
 * TCP connection (peer-fast.js), which is several times faster. The sender
 * says it can (`manifest.fast`), the receiver offers an address and a key
 * (`accept.fast`), and everything else stays on the data channel. If the TCP
 * connection can't be made, the bytes go over the data channel as before. If
 * it drops or stalls partway, the receiver sends `fallback {offsets}`, the
 * sender answers `restart` and carries on over the data channel from there.
 *
 * The receiver must accept every transfer and chooses where it lands.
 * Nothing is overwritten: a name that exists gets " (1)" etc. A partial
 * file survives a dropped connection, and sending the same files again
 * resumes from where the `.ffpart` stopped — the sender re-hashes the whole
 * file, so a source that changed under the resume is caught, not merged.
 *
 * No `electron` import, on purpose: the two-peer test runs both ends in one
 * plain node process.
 */

const { EventEmitter } = require("node:events");
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const fast = require("./peer-fast");

const CHUNK = 64 * 1024;
const FAST_CHUNK = 1024 * 1024;
/** Stop reading the TCP socket while this much is waiting for the disk. */
const FAST_BACKLOG = 32 * 1024 * 1024;
/** A TCP connection silent this long while files are due is given up on (a
 * pulled cable doesn't close a socket). */
const FAST_STALL_MS = 15_000;
const BUFFER_HIGH = 8 * 1024 * 1024;
const BUFFER_LOW = 2 * 1024 * 1024;
/** Max bytes sent but not yet confirmed written by the receiver. Bounds the
 * receiver's memory when its disk is slower than the network. */
const ACK_WINDOW = 64 * 1024 * 1024;
const ACK_EVERY = 4 * 1024 * 1024;
const MAX_FILES = 100_000;
const MAX_REL_LEN = 1024;
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const ACCEPT_TIMEOUT_MS = 10 * 60_000;
const MAX_INCOMING = 8;
const PART_SUFFIX = ".ffpart";
const BROWSE_IDLE_MS = 10 * 60_000;

// ── helpers ───────────────────────────────────────────────────────────────

/** Receiver-side guard: a relative path from the other machine must stay
 * inside the chosen folder. Returns normalized segments or null. */
function safeRelSegments(rel) {
  if (typeof rel !== "string" || !rel || rel.length > MAX_REL_LEN) return null;
  if (rel.includes("\0") || rel.includes("\\") || rel.startsWith("/")) return null;
  const segs = rel.split("/");
  for (const s of segs) {
    if (!s || s === "." || s === ".." || s.endsWith(PART_SUFFIX)) return null;
  }
  return segs;
}

/** A name from a Mac that Windows can't create (":" would even write into a
 * hidden NTFS stream): swap the offending characters for "_". */
function localName(segment, platform = process.platform) {
  if (platform !== "win32") return segment;
  const s = segment.replace(/[<>:"|?*\x00-\x1f]/g, "_").replace(/[. ]+$/, (m) => "_".repeat(m.length));
  return /^(con|prn|aux|nul|com\d|lpt\d)( *\.|$)/i.test(s) ? `_${s}` : s;
}

function resolveInside(destDir, rel) {
  const segs = safeRelSegments(rel);
  if (!segs) return null;
  const root = path.resolve(destDir);
  const full = path.resolve(root, ...segs.map((s) => localName(s)));
  // A drive or filesystem root already ends in the separator.
  if (!full.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) return null;
  return full;
}

async function exists(p) {
  try {
    await fsp.lstat(p);
    return true;
  } catch {
    return false;
  }
}

async function uniquePath(p) {
  if (!(await exists(p))) return p;
  const dir = path.dirname(p);
  const ext = path.extname(p);
  const base = path.basename(p, ext);
  for (let n = 1; n < 10_000; n++) {
    const candidate = path.join(dir, `${base} (${n})${ext}`);
    if (!(await exists(candidate))) return candidate;
  }
  throw new Error(`No free name for ${p}`);
}

/**
 * Expand what the user picked (files and folders) into a flat send list.
 * A picked folder keeps its own name as the top segment, the way Finder
 * copies it. Symlinks and special files are skipped, not followed.
 */
async function collectFiles(paths) {
  const out = [];
  const seen = new Set();
  async function walk(abs, rel) {
    const st = await fsp.lstat(abs);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      const names = (await fsp.readdir(abs)).sort();
      for (const n of names) {
        if (n === ".DS_Store" || n.endsWith(PART_SUFFIX)) continue;
        await walk(path.join(abs, n), `${rel}/${n}`);
      }
      return;
    }
    if (!st.isFile()) return;
    if (seen.has(rel)) throw new Error(`Two items would land at the same name: ${rel}`);
    seen.add(rel);
    out.push({ path: abs, rel, size: st.size });
    if (out.length > MAX_FILES) throw new Error(`More than ${MAX_FILES} files in one send`);
  }
  for (const p of paths) await walk(path.resolve(p), path.basename(p));
  return out;
}

/** /peers/config's RTCIceServer list -> node-datachannel's config. TURN
 * goes in object form because coturn REST usernames contain ':' and would
 * break the `turn:user:pass@host` string form. */
function toNdcIceServers(iceServers, { includeRelay }) {
  const out = [];
  for (const s of iceServers || []) {
    const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
    for (const u of urls) {
      const m = /^(stun|stuns|turn|turns):([^?]+?)(?::(\d+))?(?:\?transport=(udp|tcp))?$/i.exec(String(u).trim());
      if (!m) continue;
      const scheme = m[1].toLowerCase();
      const hostname = m[2];
      if (scheme.startsWith("stun")) {
        out.push(`stun:${hostname}:${m[3] || 3478}`);
      } else if (includeRelay && s.username && s.credential) {
        out.push({
          hostname,
          port: Number(m[3] || (scheme === "turns" ? 5349 : 3478)),
          username: s.username,
          password: s.credential,
          relayType: scheme === "turns" ? "TurnTls" : (m[4] || "udp").toLowerCase() === "tcp" ? "TurnTcp" : "TurnUdp",
        });
      }
    }
  }
  return out;
}

function isPrivateAddress(addr) {
  const a = String(addr || "").toLowerCase();
  if (/^(10\.|192\.168\.|169\.254\.|127\.)/.test(a)) return true;
  const m = /^172\.(\d+)\./.exec(a);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
  return /^(fe8|fe9|fea|feb|fc|fd)/.test(a) || a === "::1";
}

/**
 * "lan" | "internet" | "relay", for the UI. libdatachannel often reports
 * the far end as `prflx` (learned from a connectivity check before its
 * candidate arrived) even on a LAN, so the type alone can't say "same
 * network"; a direct pair to a private address can.
 */
function routeFromPair(pair) {
  if (!pair || !pair.local || !pair.remote) return null;
  const lt = String(pair.local.type || "").toLowerCase();
  const rt = String(pair.remote.type || "").toLowerCase();
  if (lt === "relay" || rt === "relay") return "relay";
  if (lt === "host" && (rt === "host" || rt === "prflx")) {
    if (isPrivateAddress(pair.remote.address) || pair.remote.address === pair.local.address) return "lan";
  }
  return "internet";
}

// ── sessions ──────────────────────────────────────────────────────────────

class PeerTransfers extends EventEmitter {
  /**
   * @param {object} o
   * @param {import('./peer-directory').PeerDirectory} o.directory
   * @param {object} o.ndc                    the node-datachannel module
   * @param {() => Promise<() => {update(b: Buffer): void, digest(): string}>} o.hasherFactory
   * @param {() => boolean} [o.allowRelay]
   * @param {number} [o.connectTimeoutMs]
   * @param {object|null} [o.fastPath]        peer-fast.js, or null to turn it off
   * @param {number} [o.fastStallMs]
   */
  constructor({ directory, ndc, hasherFactory, allowRelay = () => false, connectTimeoutMs = 30_000, shareHost = null, fastPath = fast, fastStallMs = FAST_STALL_MS }) {
    super();
    this.fastPath = fastPath;
    this.fastStallMs = fastStallMs;
    this.shareHost = shareHost;
    /** pullToken -> { deviceId, destDir, expires } for pulls this machine asked for. */
    this.expectedPulls = new Map();
    this.directory = directory;
    this.ndc = ndc;
    this.hasherFactory = hasherFactory;
    this.allowRelay = allowRelay;
    this.connectTimeoutMs = connectTimeoutMs;
    this.sessions = new Map();
    this.onSignal = this.onSignal.bind(this);
    directory.on("signal", this.onSignal);
  }

  dispose() {
    this.directory.off("signal", this.onSignal);
    for (const s of this.sessions.values()) this.finish(s, "cancelled", "App closed");
  }

  list() {
    return Array.from(this.sessions.values())
      .filter((s) => s.role === "send" || s.role === "receive")
      .map(publicView);
  }

  // ── shared folders: browsing side ───────────────────────────────────────

  /** Open a browse session to a colleague's shared folders. */
  async browse(deviceId) {
    const peer = this.directory.get(deviceId);
    if (!peer) throw new Error("That machine is no longer online.");
    const s = this.newSession({
      sid: crypto.randomBytes(16).toString("base64url"),
      role: "browse",
      kind: "browse",
      peer,
      files: [],
      pending: new Map(),
      nextReq: 1,
    });
    await this.openPeerConnection(s);
    s.dc = s.pc.createDataChannel("ff-browse");
    this.wireChannel(s);
    await new Promise((resolve, reject) => {
      s.openWaiter = { resolve, reject };
    });
    return s.sid;
  }

  /** One request on an open browse session. */
  request(sid, op, args = {}, timeoutMs = 20_000) {
    const s = this.sessions.get(sid);
    if (!s || s.role !== "browse" || isFinal(s)) return Promise.reject(new Error(s && s.error ? s.error : "Not connected."));
    const id = s.nextReq++;
    s.lastActive = Date.now();
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        s.pending.delete(id);
        reject(new Error("The other Mac didn't answer."));
      }, timeoutMs);
      s.pending.set(id, { resolve, reject, t });
      this.ctl(s, { type: "req", id, op, ...args });
    });
  }

  /** Ask for files; they arrive as an ordinary transfer, accepted into destDir. */
  async pull(sid, share, rels, destDir) {
    const s = this.sessions.get(sid);
    if (!s) throw new Error("Not connected.");
    const st = await fsp.stat(destDir).catch(() => null);
    if (!st || !st.isDirectory()) throw new Error("Pick an existing folder to copy into.");
    const token = crypto.randomBytes(16).toString("base64url");
    this.expectedPulls.set(token, { deviceId: s.peer.device_id, destDir: path.resolve(destDir), expires: Date.now() + 120_000 });
    try {
      await this.request(sid, "pull", { share, rels, token });
    } catch (e) {
      this.expectedPulls.delete(token);
      throw e;
    }
    return token;
  }

  closeBrowse(sid) {
    const s = this.sessions.get(sid);
    if (s && (s.role === "browse" || s.role === "serve")) this.finish(s, "done", null);
  }

  /** Owner revoked someone or stopped sharing: drop their open sessions now. */
  closeServeSessions(pred) {
    for (const s of this.sessions.values()) {
      if ((s.role === "serve" || (s.role === "send" && s.pullToken)) && !isFinal(s) && pred(s.peer)) {
        this.ctl(s, { type: "revoked" });
        this.finish(s, "cancelled", "Access revoked.");
      }
    }
  }

  // ── public API ──────────────────────────────────────────────────────────

  async send(deviceId, paths, { pullToken } = {}) {
    const peer = this.directory.get(deviceId);
    if (!peer) throw new Error("That machine is no longer online.");
    const files = await collectFiles(paths);
    if (!files.length) throw new Error("Nothing to send — the selection has no regular files.");
    const s = this.newSession({
      sid: crypto.randomBytes(16).toString("base64url"),
      role: "send",
      peer,
      files,
      pullToken: pullToken || undefined,
    });
    await this.openPeerConnection(s);
    s.dc = s.pc.createDataChannel("ff-transfer");
    this.wireChannel(s);
    return publicView(s);
  }

  /** Receiver's answer to the incoming prompt. */
  async respond(sid, { accept, destDir }) {
    const s = this.sessions.get(sid);
    if (!s || s.role !== "receive" || s.state !== "waiting-accept") throw new Error("That request is no longer waiting.");
    clearTimeout(s.acceptTimer);
    if (!accept) {
      this.ctl(s, { type: "decline" });
      return this.finish(s, "declined", "You declined.");
    }
    const st = await fsp.stat(destDir).catch(() => null);
    if (!st || !st.isDirectory()) throw new Error("Pick an existing folder to receive into.");
    s.destDir = path.resolve(destDir);
    const offsets = [];
    for (const f of s.files) {
      f.target = resolveInside(s.destDir, f.rel);
      f.part = f.target + PART_SUFFIX;
      const ps = await fsp.stat(f.part).catch(() => null);
      offsets.push(ps && ps.isFile() && ps.size <= f.size ? ps.size : 0);
    }
    s.offsets = offsets;
    s.resumedBytes = offsets.reduce((a, b) => a + b, 0);
    s.state = "transferring";
    s.dataStartedAt = Date.now();
    let offer;
    if (s.senderFast && this.fastPath && s.route !== "relay") {
      try {
        s.fastListener = await this.fastPath.listen({ onLink: (link) => this.useFastLink(s, link) });
        offer = s.fastListener.offer;
      } catch (e) {
        this.emit("warning", e);
      }
      // Cancelled while the listener was opening.
      if (isFinal(s)) {
        this.closeFast(s);
        return publicView(s);
      }
    }
    this.ctl(s, { type: "accept", offsets, fast: offer });
    this.update(s, true);
    return publicView(s);
  }

  cancel(sid) {
    const s = this.sessions.get(sid);
    if (!s) return;
    this.ctl(s, { type: "cancel" });
    this.finish(s, "cancelled", "Cancelled.");
  }

  // ── plumbing ────────────────────────────────────────────────────────────

  newSession(fields) {
    const s = {
      state: "connecting",
      route: null,
      totalBytes: 0,
      doneBytes: 0,
      resumedBytes: 0,
      filesOk: 0,
      filesFailed: [],
      startedAt: Date.now(),
      pendingCandidates: [],
      sendChain: Promise.resolve(),
      recvChain: Promise.resolve(),
      lastEmit: 0,
      ...fields,
    };
    if (s.files) s.totalBytes = s.files.reduce((a, f) => a + f.size, 0);
    this.sessions.set(s.sid, s);
    this.update(s, true);
    return s;
  }

  async openPeerConnection(s) {
    const cfg = await this.directory.iceConfig().catch(() => null);
    const relay = Boolean(this.allowRelay() && cfg && cfg.relay_available);
    s.relayTried = relay;
    const pc = new this.ndc.PeerConnection(`ff-${s.role}-${s.sid.slice(0, 6)}`, {
      iceServers: toNdcIceServers(cfg && cfg.ice_servers, { includeRelay: relay }),
      maxMessageSize: 256 * 1024,
    });
    s.pc = pc;
    pc.onLocalDescription((sdp, type) => this.signal(s, { t: type.toLowerCase(), sdp, kind: s.kind || "send" }));
    pc.onLocalCandidate((cand, mid) => this.signal(s, { t: "cand", cand, mid }));
    pc.onStateChange((state) => {
      if ((state === "failed" || state === "closed" || state === "disconnected") && !isFinal(s)) {
        this.finish(s, "failed", s.dcOpen ? "The connection dropped. Send again to resume." : this.noPathMessage(s));
      }
    });
    s.connectTimer = setTimeout(() => {
      if (!s.dcOpen && !isFinal(s)) this.finish(s, "failed", this.noPathMessage(s));
    }, this.connectTimeoutMs);
  }

  noPathMessage(s) {
    const who = s.peer ? `${s.peer.user_name}'s ${s.peer.device_name}` : "the other machine";
    return s.relayTried
      ? `Couldn't connect to ${who}, even through the encrypted relay.`
      : `Couldn't reach ${who} directly. Turn on "Allow encrypted relay" in Settings, or upload to FreeFrame instead.`;
  }

  signal(s, fields) {
    // Serialised per session so the inbox sees offer before its candidates.
    s.sendChain = s.sendChain
      .then(() => this.directory.send(s.peer.device_id, { sid: s.sid, ...fields }))
      .catch((e) => this.emit("warning", e));
  }

  async onSignal(msg, from) {
    try {
      const s = this.sessions.get(msg.sid);
      if (msg.t === "offer") {
        if (s) return; // replay / duplicate
        if (typeof msg.sid !== "string" || msg.sid.length > 64) return;
        const role = msg.kind === "browse" ? "serve" : "receive";
        const active = Array.from(this.sessions.values()).filter((x) => x.role === role && !isFinal(x));
        if (active.length >= MAX_INCOMING) return;
        let peer = this.directory.get(from.deviceId);
        if (!peer) {
          await this.directory.refreshPeers().catch(() => {});
          peer = this.directory.get(from.deviceId);
        }
        if (!peer) return;
        if (role === "serve" && !(this.shareHost && this.shareHost.allows(peer))) {
          // Say so rather than let them wait out the connect timeout.
          this.directory
            .send(peer.device_id, { sid: msg.sid, t: "reject", reason: this.shareHost && this.shareHost.isRevoked(peer.user_id) ? "revoked" : "none" })
            .catch(() => {});
          return;
        }
        const r = this.newSession({ sid: msg.sid, role, peer, files: [] });
        await this.openPeerConnection(r);
        r.pc.onDataChannel((dc) => {
          if (r.dc) return dc.close();
          r.dc = dc;
          this.wireChannel(r);
        });
        r.pc.setRemoteDescription(msg.sdp, "Offer");
        r.remoteSet = true;
        for (const c of r.pendingCandidates) r.pc.addRemoteCandidate(c.cand, c.mid);
        r.pendingCandidates = [];
        return;
      }
      if (!s || s.peer.device_id !== from.deviceId || isFinal(s)) return;
      if (msg.t === "answer" && (s.role === "send" || s.role === "browse") && !s.remoteSet) {
        s.pc.setRemoteDescription(msg.sdp, "Answer");
        s.remoteSet = true;
        for (const c of s.pendingCandidates) s.pc.addRemoteCandidate(c.cand, c.mid);
        s.pendingCandidates = [];
      } else if (msg.t === "reject" && s.role === "browse") {
        this.finish(s, "failed", msg.reason === "revoked"
          ? `${s.peer.user_name} has turned off your access to their shared folders.`
          : `${s.peer.user_name} isn't sharing any folders from this Mac.`);
      } else if (msg.t === "cand" && typeof msg.cand === "string") {
        if (s.remoteSet) s.pc.addRemoteCandidate(msg.cand, msg.mid || "0");
        else if (s.pendingCandidates.length < 64) s.pendingCandidates.push(msg);
      }
    } catch (e) {
      this.emit("warning", e);
    }
  }

  wireChannel(s) {
    const dc = s.dc;
    dc.setBufferedAmountLowThreshold(BUFFER_LOW);
    dc.onBufferedAmountLow(() => {
      const w = s.drainWaiter;
      s.drainWaiter = null;
      if (w) w();
    });
    dc.onOpen(() => {
      s.dcOpen = true;
      clearTimeout(s.connectTimer);
      try {
        s.route = routeFromPair(s.pc.getSelectedCandidatePair());
      } catch {
        s.route = null;
      }
      if (s.role === "send") {
        s.state = "waiting-accept";
        this.ctl(s, {
          type: "manifest",
          files: s.files.map((f) => ({ rel: f.rel, size: f.size })),
          total: s.totalBytes,
          pullToken: s.pullToken,
          fast: this.fastPath ? 1 : undefined,
        });
      } else if (s.role === "browse" || s.role === "serve") {
        s.state = "open";
        s.lastActive = Date.now();
        s.idleTimer = setInterval(() => {
          if (Date.now() - s.lastActive > BROWSE_IDLE_MS) this.finish(s, "done", null);
        }, 30_000);
        if (s.openWaiter) s.openWaiter.resolve();
      }
      this.update(s, true);
    });
    dc.onClosed(() => {
      if (!isFinal(s)) this.finish(s, "failed", "The connection dropped. Send again to resume.");
    });
    dc.onError((err) => {
      if (!isFinal(s)) this.finish(s, "failed", `Connection error: ${err}`);
    });
    dc.onMessage((m) => {
      if (isFinal(s)) return;
      if (typeof m === "string") {
        let msg;
        try {
          msg = JSON.parse(m);
        } catch {
          return this.protocolError(s, "malformed control message");
        }
        if (s.role === "send") this.onSenderMessage(s, msg);
        else if (s.role === "serve") s.recvChain = s.recvChain.then(() => this.onServeRequest(s, msg)).catch(() => {});
        else if (s.role === "browse") this.onBrowseReply(s, msg);
        else {
          if (msg.type === "restart") {
            s.awaitRestart = false;
            return undefined;
          }
          if (s.awaitRestart && (msg.type === "file" || msg.type === "end")) return undefined;
          s.recvChain = s.recvChain.then(() => this.onReceiverControl(s, msg, m.length)).catch((e) => this.failLocal(s, e));
        }
      } else if (s.role === "receive" && !s.awaitRestart) {
        const buf = Buffer.from(m);
        s.recvChain = s.recvChain.then(() => this.onReceiverData(s, buf)).catch((e) => this.failLocal(s, e));
      }
    });
  }

  // ── same-network fast path ──────────────────────────────────────────────

  /** Receiver: the sender's TCP connection has authenticated. */
  useFastLink(s, link) {
    if (isFinal(s)) return link.close();
    s.fast = link;
    s.route = "lan";
    let backlog = 0;
    let queued = 0;
    let lastData = Date.now();
    const chain = (fn) => {
      queued++;
      s.recvChain = s.recvChain
        .then(fn)
        .catch((e) => this.failLocal(s, e))
        .then(() => {
          queued--;
          lastData = Date.now();
        });
    };
    const feed = () => {
      let frame;
      while (!isFinal(s) && (frame = link.next())) {
        const { type, payload } = frame;
        if (type === fast.DATA) {
          backlog += payload.length;
          if (backlog > FAST_BACKLOG) link.socket.pause();
          chain(async () => {
            await this.onReceiverData(s, payload);
            backlog -= payload.length;
            if (backlog <= FAST_BACKLOG) link.socket.resume();
          });
        } else {
          const msg = JSON.parse(payload.toString());
          if (msg.type !== "file" && msg.type !== "end") throw new Error("unexpected message");
          chain(() => this.onReceiverControl(s, msg, payload.length));
        }
      }
    };
    const pump = () => {
      try {
        feed();
      } catch {
        this.protocolError(s, "bad data on the local connection");
      }
    };
    link.socket.on("data", (buf) => {
      lastData = Date.now();
      link.reader.push(buf);
      pump();
    });
    link.socket.on("close", () => this.fastLost(s, link));
    s.stallTimer = setInterval(() => {
      // Quiet because this end is busy (writing, verifying) isn't a stall.
      if (!queued && !link.socket.isPaused() && Date.now() - lastData > this.fastStallMs) this.fastLost(s, link);
    }, Math.min(1000, this.fastStallMs));
    this.update(s, true);
    pump();
  }

  /** Receiver: the TCP connection died or stalled. Carry on over the data
   * channel from what is on disk. */
  fastLost(s, link) {
    if (s.fast !== link) return;
    // The sender hangs up as soon as it has every result, and that can get
    // here before its `done` does. Nothing was lost.
    if (s.files.every((f) => f.result)) return;
    clearInterval(s.stallTimer);
    s.fast = null;
    link.close();
    if (isFinal(s)) return;
    // Whatever the sender put on the data channel before it hears of this is
    // stale; its `restart` marks where the good data begins.
    s.awaitRestart = true;
    s.recvChain = s.recvChain
      .then(async () => {
        if (isFinal(s) || s.files.every((f) => f.result)) return;
        if (s.current) await s.current.fh.close();
        s.current = null;
        let have = 0;
        for (const [i, f] of s.files.entries()) {
          if (f.result) {
            have += f.size;
            continue;
          }
          const ps = await fsp.stat(f.part).catch(() => null);
          s.offsets[i] = ps && ps.isFile() && ps.size <= f.size ? ps.size : 0;
          have += s.offsets[i];
        }
        s.baseBytes = have;
        s.recvWire = 0;
        s.lastAck = 0;
        this.ctl(s, { type: "fallback", offsets: s.offsets });
        this.update(s, true);
      })
      .catch((e) => this.failLocal(s, e));
  }

  closeFast(s) {
    clearInterval(s.stallTimer);
    if (s.fastListener) s.fastListener.close();
    s.fastListener = null;
    if (s.fast) s.fast.close();
  }

  /** Sender: one `file`/`end` message, in order with the bytes around it. */
  async sendStreamControl(s, msg) {
    if (s.fast) await s.fast.send(fast.CONTROL, Buffer.from(JSON.stringify(msg)));
    else this.ctl(s, msg);
  }

  async openFastPath(s, offer) {
    if (!offer || !this.fastPath || s.route === "relay") return;
    const link = await this.fastPath.connect(offer, { allowRouted: s.route === "lan" });
    if (!link) return;
    if (isFinal(s)) return link.close();
    s.fast = link;
    s.route = "lan";
    link.socket.on("data", () => {});
    // A lost connection is the receiver's call (`fallback`); just stop waiting.
    link.socket.on("close", () => link.wake());
    this.update(s, true);
  }

  ctl(s, msg) {
    try {
      if (s.dc && s.dcOpen) s.dc.sendMessage(JSON.stringify(msg));
    } catch {
      /* channel already gone; finish() handles the state */
    }
  }

  protocolError(s, why) {
    this.ctl(s, { type: "cancel", reason: "protocol" });
    this.finish(s, "failed", `The other machine sent something unexpected (${why}).`);
  }

  failLocal(s, err) {
    if (isFinal(s)) return;
    this.ctl(s, { type: "cancel", reason: "error" });
    this.finish(s, "failed", err && err.message ? err.message : String(err));
  }

  // ── shared folders: serving side ────────────────────────────────────────

  async onServeRequest(s, msg) {
    if (msg.type !== "req" || typeof msg.id !== "number") return;
    s.lastActive = Date.now();
    try {
      const result = await this.shareHost.handle(s.peer, msg);
      if (msg.op === "pull") {
        if (typeof msg.token !== "string" || msg.token.length > 64) throw new Error("Bad request.");
        // The files go back as an ordinary transfer, tagged with the token
        // the requester generated, which is how it knows to accept it
        // without asking.
        await this.send(s.peer.device_id, result.paths, { pullToken: msg.token });
        this.ctl(s, { type: "res", id: msg.id, ok: true, result: { started: true } });
      } else {
        this.ctl(s, { type: "res", id: msg.id, ok: true, result });
      }
    } catch (e) {
      this.ctl(s, { type: "res", id: msg.id, ok: false, error: String(e.message || e).slice(0, 300) });
    }
  }

  onBrowseReply(s, msg) {
    if (msg.type === "revoked") return this.finish(s, "failed", `${s.peer.user_name} has turned off your access to their shared folders.`);
    if (msg.type !== "res") return;
    const p = s.pending.get(msg.id);
    if (!p) return;
    s.pending.delete(msg.id);
    clearTimeout(p.t);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new Error(msg.error || "Request failed."));
  }

  // ── sender side ─────────────────────────────────────────────────────────

  onSenderMessage(s, msg) {
    switch (msg.type) {
      case "accept":
        if (s.state !== "waiting-accept" || !Array.isArray(msg.offsets) || msg.offsets.length !== s.files.length) {
          return this.protocolError(s, "bad accept");
        }
        s.state = "transferring";
        s.dataStartedAt = Date.now();
        s.files.forEach((f, i) => {
          const o = Number(msg.offsets[i]);
          f.offset = Number.isInteger(o) && o >= 0 && o <= f.size ? o : 0;
        });
        s.resumedBytes = s.files.reduce((a, f) => a + f.offset, 0);
        s.sentWire = 0;
        s.ackedWire = 0;
        this.update(s, true);
        s.round = 0;
        s.pumping = this.openFastPath(s, msg.fast)
          .then(() => this.pump(s, 0))
          .catch((e) => this.failLocal(s, e));
        break;
      case "fallback": {
        if (s.state !== "transferring" || !Array.isArray(msg.offsets) || msg.offsets.length !== s.files.length) {
          return this.protocolError(s, "bad fallback");
        }
        const round = ++s.round;
        if (s.fast) s.fast.close();
        // Release a pump that is waiting on the old connection.
        if (s.drainWaiter) s.drainWaiter();
        if (s.ackWaiter) s.ackWaiter();
        s.pumping = s.pumping
          .then(() => {
            if (isFinal(s) || round !== s.round) return undefined;
            s.fast = null;
            let have = 0;
            s.files.forEach((f, i) => {
              const o = Number(msg.offsets[i]);
              f.offset = Number.isInteger(o) && o >= 0 && o <= f.size ? o : 0;
              have += f.result ? f.size : f.offset;
            });
            s.baseBytes = have;
            s.sentWire = 0;
            s.ackedWire = 0;
            this.ctl(s, { type: "restart" });
            this.update(s, true);
            return this.pump(s, round);
          })
          .catch((e) => this.failLocal(s, e));
        break;
      }
      case "decline":
        this.finish(s, "declined", `${s.peer.user_name} declined.`);
        break;
      case "ack":
        if (typeof msg.bytes === "number" && msg.bytes > s.ackedWire) {
          s.ackedWire = msg.bytes;
          const w = s.ackWaiter;
          s.ackWaiter = null;
          if (w) w();
        }
        break;
      case "result": {
        const f = s.files[msg.i];
        if (!f || f.result) return;
        f.result = msg.ok ? "ok" : "failed";
        if (msg.ok) s.filesOk++;
        else s.filesFailed.push({ rel: f.rel, reason: String(msg.reason || "verification failed").slice(0, 200) });
        this.update(s, true);
        if (s.files.every((x) => x.result)) {
          this.ctl(s, { type: "done" });
          this.finish(s, s.filesFailed.length ? "failed" : "done", s.filesFailed.length ? `${s.filesFailed.length} file(s) failed verification.` : null);
        }
        break;
      }
      case "cancel":
        this.finish(s, "cancelled", `${s.peer.user_name} cancelled.`);
        break;
      default:
        break;
    }
  }

  async waitDrain(s, stale) {
    while (!stale() && !s.fast && s.dc.bufferedAmount() > BUFFER_HIGH) {
      await new Promise((r) => {
        s.drainWaiter = r;
        // Belt and braces: never hang if a low-water callback is missed.
        setTimeout(r, 250);
      });
    }
    while (!stale() && s.sentWire - s.ackedWire > ACK_WINDOW) {
      await new Promise((r) => {
        s.ackWaiter = r;
        setTimeout(r, 1000);
      });
    }
  }

  async pump(s, round) {
    const createHasher = await this.hasherFactory();
    const stale = () => isFinal(s) || s.round !== round || Boolean(s.fast && s.fast.socket.destroyed);
    for (let i = 0; i < s.files.length; i++) {
      if (stale()) return;
      const f = s.files[i];
      if (f.result) continue;
      await this.sendStreamControl(s, { type: "file", i, offset: f.offset });
      const h = createHasher();
      let pos = 0;
      // Whole file is read and hashed even on resume: the receiver re-hashes
      // the whole file too, so a source that changed since the partial copy
      // fails verification instead of producing a spliced file.
      const stream = fs.createReadStream(f.path, { highWaterMark: 1024 * 1024 });
      try {
        for await (const chunk of stream) {
          if (stale()) {
            stream.destroy();
            return;
          }
          h.update(chunk);
          const start = Math.max(0, f.offset - pos);
          pos += chunk.length;
          if (start >= chunk.length) continue;
          const size = s.fast ? FAST_CHUNK : CHUNK;
          for (let o = start; o < chunk.length; o += size) {
            await this.waitDrain(s, stale);
            if (stale()) return;
            const piece = chunk.subarray(o, Math.min(o + size, chunk.length));
            if (s.fast) await s.fast.send(fast.DATA, piece);
            else s.dc.sendMessageBinary(Buffer.from(piece));
            s.sentWire += piece.length;
            s.doneBytes = (s.baseBytes ?? s.resumedBytes) + s.sentWire;
            this.update(s);
          }
        }
      } catch (e) {
        throw new Error(`Couldn't read ${f.rel}: ${e.message}`);
      }
      if (stale()) return;
      // If the file grew or shrank since the manifest, `pos` says so and the
      // receiver fails this file's size check rather than trust a moving
      // target.
      await this.sendStreamControl(s, { type: "end", i, size: pos, hash: h.digest(), algo: "xxhash64" });
    }
  }

  // ── receiver side ───────────────────────────────────────────────────────

  async onReceiverControl(s, msg, rawLen) {
    if (isFinal(s)) return;
    switch (msg.type) {
      case "manifest": {
        if (s.state !== "connecting" || s.files.length) return this.protocolError(s, "duplicate manifest");
        if (rawLen > MAX_MANIFEST_BYTES || !Array.isArray(msg.files) || !msg.files.length || msg.files.length > MAX_FILES) {
          return this.protocolError(s, "bad manifest");
        }
        const files = [];
        const seen = new Set();
        for (const f of msg.files) {
          if (!f || !safeRelSegments(f.rel) || !Number.isSafeInteger(f.size) || f.size < 0) return this.protocolError(s, "unsafe file name");
          // Compared as it will be written, so two names can't land on one file.
          const key = f.rel.split("/").map((s) => localName(s)).join("/").normalize("NFC").toLowerCase();
          if (seen.has(key)) return this.protocolError(s, "duplicate file name");
          seen.add(key);
          files.push({ rel: f.rel, size: f.size });
        }
        s.files = files;
        s.senderFast = msg.fast === 1;
        s.totalBytes = files.reduce((a, f) => a + f.size, 0);
        s.state = "waiting-accept";
        s.acceptTimer = setTimeout(() => {
          if (s.state === "waiting-accept") {
            this.ctl(s, { type: "decline" });
            this.finish(s, "declined", "Not answered in time.");
          }
        }, ACCEPT_TIMEOUT_MS);
        this.update(s, true);
        const pull = typeof msg.pullToken === "string" ? this.expectedPulls.get(msg.pullToken) : null;
        if (pull && pull.deviceId === s.peer.device_id && pull.expires > Date.now()) {
          // We asked for exactly this, from exactly this machine, moments ago.
          this.expectedPulls.delete(msg.pullToken);
          s.pulled = true;
          setImmediate(() => this.respond(s.sid, { accept: true, destDir: pull.destDir }).catch((e) => this.failLocal(s, e)));
          return;
        }
        this.emit("incoming", publicView(s));
        return;
      }
      case "file": {
        if (s.state !== "transferring") return this.protocolError(s, "file before accept");
        const f = s.files[msg.i];
        if (!f || s.current) return this.protocolError(s, "bad file index");
        // The sender is on the data channel: stop listening.
        if (!s.fast && s.fastListener) {
          s.fastListener.close();
          s.fastListener = null;
        }
        await fsp.mkdir(path.dirname(f.part), { recursive: true });
        const offset = msg.offset;
        if (offset !== s.offsets[msg.i]) return this.protocolError(s, "resume offset mismatch");
        const fh = await fsp.open(f.part, offset > 0 ? "r+" : "w", 0o644);
        if (offset > 0) await fh.truncate(offset);
        // Cancelled while the file was opening: nobody else would close it.
        if (isFinal(s)) return fh.close();
        s.current = { index: msg.i, fh, pos: offset };
        return;
      }
      case "end": {
        const cur = s.current;
        if (!cur || cur.index !== msg.i) return this.protocolError(s, "end without file");
        s.current = null;
        await cur.fh.close();
        const f = s.files[msg.i];
        const result = await this.verifyReceived(f, msg);
        if (result.ok) {
          const final = await uniquePath(f.target);
          await fsp.rename(f.part, final);
          f.finalPath = final;
          f.result = "ok";
          s.filesOk++;
        } else {
          await fsp.rm(f.part, { force: true });
          f.result = "failed";
          s.filesFailed.push({ rel: f.rel, reason: result.reason });
        }
        this.ctl(s, { type: "result", i: msg.i, ok: result.ok, reason: result.reason });
        this.update(s, true);
        return;
      }
      case "done":
        return this.finish(s, s.filesFailed.length ? "failed" : "done", s.filesFailed.length ? `${s.filesFailed.length} file(s) failed verification.` : null);
      case "cancel":
        if (s.current) await s.current.fh.close().catch(() => {});
        s.current = null;
        return this.finish(s, "cancelled", `${s.peer.user_name} cancelled.`);
      default:
        return undefined;
    }
  }

  async onReceiverData(s, buf) {
    if (isFinal(s)) return;
    const cur = s.current;
    if (!cur) return this.protocolError(s, "data outside a file");
    const f = s.files[cur.index];
    if (cur.pos + buf.length > f.size) return this.protocolError(s, "more data than declared");
    await cur.fh.write(buf, 0, buf.length, cur.pos);
    cur.pos += buf.length;
    s.recvWire = (s.recvWire || 0) + buf.length;
    s.doneBytes = (s.baseBytes ?? s.resumedBytes) + s.recvWire;
    if (s.recvWire - (s.lastAck || 0) >= ACK_EVERY) {
      s.lastAck = s.recvWire;
      this.ctl(s, { type: "ack", bytes: s.recvWire });
    }
    this.update(s);
  }

  /** Proves what landed: re-reads the part file from disk and hashes it,
   * rather than trusting the bytes we just wrote from memory. */
  async verifyReceived(f, end) {
    const st = await fsp.stat(f.part).catch(() => null);
    if (!st) return { ok: false, reason: "partial file missing" };
    if (st.size !== f.size || end.size !== f.size) {
      return { ok: false, reason: `size mismatch (expected ${f.size}, got ${st.size})` };
    }
    const createHasher = await this.hasherFactory();
    const h = createHasher();
    for await (const chunk of fs.createReadStream(f.part, { highWaterMark: 1024 * 1024 })) h.update(chunk);
    const got = h.digest();
    if (got !== end.hash) return { ok: false, reason: "checksum mismatch" };
    return { ok: true, hash: got };
  }

  // ── lifecycle ───────────────────────────────────────────────────────────

  finish(s, state, error) {
    if (isFinal(s)) return;
    s.state = state;
    s.error = error || null;
    s.finishedAt = Date.now();
    clearTimeout(s.connectTimer);
    clearTimeout(s.acceptTimer);
    clearInterval(s.idleTimer);
    if (s.openWaiter) s.openWaiter.reject(new Error(s.error || "Couldn't connect."));
    s.openWaiter = null;
    if (s.pending) {
      for (const p of s.pending.values()) {
        clearTimeout(p.t);
        p.reject(new Error(s.error || "Disconnected."));
      }
      s.pending.clear();
    }
    if (s.drainWaiter) s.drainWaiter();
    if (s.ackWaiter) s.ackWaiter();
    this.closeFast(s);
    if (s.current) {
      // Keep the .ffpart: it is what a resend resumes from.
      s.current.fh.close().catch(() => {});
      s.current = null;
    }
    this.update(s, true);
    // Let the last control message flush before tearing the channel down.
    setTimeout(() => {
      try {
        if (s.dc) s.dc.close();
      } catch {}
      try {
        if (s.pc) s.pc.close();
      } catch {}
    }, 500);
  }

  update(s, force = false) {
    const now = Date.now();
    if (!force && now - s.lastEmit < 200) return;
    s.lastEmit = now;
    this.emit("transfer", publicView(s));
  }
}

function isFinal(s) {
  return s.state === "done" || s.state === "failed" || s.state === "declined" || s.state === "cancelled";
}

/** What crosses into the renderer: no handles, no absolute source paths. */
function publicView(s) {
  return {
    sid: s.sid,
    role: s.role,
    state: s.state,
    route: s.route,
    fast: Boolean(s.fast),
    error: s.error || null,
    peer: s.peer
      ? {
          deviceId: s.peer.device_id,
          deviceName: s.peer.device_name,
          userName: s.peer.user_name,
          userEmail: s.peer.user_email,
          verified: Boolean(s.peer.verified),
          safetyCode: s.peer.safetyCode,
        }
      : null,
    fileCount: s.files ? s.files.length : 0,
    files: s.files && s.files.length <= 200 ? s.files.map((f) => ({ rel: f.rel, size: f.size, result: f.result || null })) : undefined,
    totalBytes: s.totalBytes,
    doneBytes: s.doneBytes,
    resumedBytes: s.resumedBytes,
    filesOk: s.filesOk,
    filesFailed: s.filesFailed,
    destDir: s.destDir || null,
    pulled: Boolean(s.pulled),
    startedAt: s.startedAt,
    dataStartedAt: s.dataStartedAt || null,
    finishedAt: s.finishedAt || null,
  };
}

module.exports = {
  PeerTransfers,
  collectFiles,
  safeRelSegments,
  localName,
  resolveInside,
  toNdcIceServers,
  routeFromPair,
  PART_SUFFIX,
};
