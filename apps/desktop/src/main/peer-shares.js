/**
 * Shared folders: the owner's side.
 *
 * A user can share specific folders or drives from this Mac. Colleagues on
 * the same FreeFrame server can then browse them and copy files to their own
 * machine, over the same signed, DTLS-encrypted channel as a direct send
 * (peer-transfer.js). Nothing is uploaded anywhere, and browsing only works
 * while this app is running.
 *
 * The three safeguards, and where each is enforced:
 *   1. **Specific folders, read-only.** Only folders the owner added are
 *      reachable. Every path from the other side is resolved with realpath
 *      and must stay inside the share's real root, so neither `..` nor a
 *      symlink can climb out. There is no write operation in the protocol.
 *   2. **Access log and revocation.** Every browse and every pull is
 *      appended to `shares-log.jsonl` with who, from which machine, what and
 *      when. The owner can stop sharing a folder or revoke a person. Both
 *      are re-checked on EVERY request, and `onRevoke` lets the transport
 *      close that person's open sessions immediately.
 *   3. **Only while running.** This is structural: the files are served by
 *      this process, not by a server.
 *
 * No `electron` import, so it runs under plain node in tests.
 */

const crypto = require("node:crypto");
const fsp = require("node:fs/promises");
const path = require("node:path");

const MAX_LIST = 5000;
const MAX_PULL_ITEMS = 1000;
const LOG_KEEP = 2000;
const MAX_LABEL = 80;

function cleanLabel(s) {
  return String(s || "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, MAX_LABEL);
}

class ShareHost {
  /** @param {{dir: string}} o  where shares.json / shares-log.jsonl live */
  constructor({ dir }) {
    this.file = path.join(dir, "shares.json");
    this.logFile = path.join(dir, "shares-log.jsonl");
    this.dir = dir;
    this.state = { shares: [], revokedUsers: [] };
    this.log = [];
    this.listeners = new Set();
  }

  async load() {
    try {
      const raw = JSON.parse(await fsp.readFile(this.file, "utf8"));
      this.state.shares = Array.isArray(raw.shares) ? raw.shares.filter((s) => s && s.id && path.isAbsolute(s.path)) : [];
      this.state.revokedUsers = Array.isArray(raw.revokedUsers) ? raw.revokedUsers.filter((u) => u && u.userId) : [];
    } catch {
      /* first run */
    }
    try {
      const lines = (await fsp.readFile(this.logFile, "utf8")).trim().split("\n");
      this.log = lines.slice(-LOG_KEEP).map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      }).filter(Boolean);
    } catch {
      this.log = [];
    }
    return this;
  }

  async save() {
    await fsp.mkdir(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
    await fsp.rename(tmp, this.file);
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  changed(what) {
    for (const fn of this.listeners) fn(what);
  }

  // ── owner's controls ────────────────────────────────────────────────────

  async addShare(absPath, label) {
    const real = await fsp.realpath(absPath);
    const st = await fsp.stat(real);
    if (!st.isDirectory()) throw new Error("Only folders and drives can be shared.");
    const existing = this.state.shares.find((s) => s.path === real);
    if (existing) return existing;
    const share = {
      id: crypto.randomBytes(9).toString("base64url"),
      path: real,
      label: cleanLabel(label) || path.basename(real) || real,
      readOnly: true,
      createdAt: new Date().toISOString(),
    };
    this.state.shares.push(share);
    await this.save();
    this.changed({ kind: "shares" });
    return share;
  }

  async removeShare(id) {
    const before = this.state.shares.length;
    this.state.shares = this.state.shares.filter((s) => s.id !== id);
    if (this.state.shares.length !== before) {
      await this.save();
      this.changed({ kind: "shares", removedShare: id });
    }
  }

  async revokeUser({ userId, userName, userEmail }) {
    if (!userId || this.isRevoked(userId)) return;
    this.state.revokedUsers.push({ userId, userName, userEmail, revokedAt: new Date().toISOString() });
    await this.save();
    this.changed({ kind: "revoked", userId });
  }

  async restoreUser(userId) {
    this.state.revokedUsers = this.state.revokedUsers.filter((u) => u.userId !== userId);
    await this.save();
    this.changed({ kind: "shares" });
  }

  isRevoked(userId) {
    return this.state.revokedUsers.some((u) => u.userId === userId);
  }

  shareCount() {
    return this.state.shares.length;
  }

  /** May this peer browse at all right now? */
  allows(peer) {
    return Boolean(peer && peer.user_id && !this.isRevoked(peer.user_id) && this.state.shares.length);
  }

  snapshot() {
    return {
      shares: this.state.shares.map(({ id, path: p, label, readOnly, createdAt }) => ({ id, path: p, label, readOnly, createdAt })),
      revokedUsers: this.state.revokedUsers,
      log: this.log.slice(-200).reverse(),
    };
  }

  async record(peer, entry) {
    const rec = {
      ts: new Date().toISOString(),
      userId: peer.user_id,
      userName: peer.user_name,
      userEmail: peer.user_email,
      deviceName: peer.device_name,
      deviceId: peer.device_id,
      ...entry,
    };
    this.log.push(rec);
    if (this.log.length > LOG_KEEP) this.log = this.log.slice(-LOG_KEEP);
    await fsp.mkdir(this.dir, { recursive: true });
    await fsp.appendFile(this.logFile, `${JSON.stringify(rec)}\n`, { mode: 0o600 });
    this.changed({ kind: "log" });
  }

  // ── what the other machine can ask ──────────────────────────────────────

  /**
   * Resolve `rel` inside share `shareId`, following symlinks, and refuse
   * anything whose real location is outside the share's real root.
   */
  async resolve(shareId, rel) {
    const share = this.state.shares.find((s) => s.id === shareId);
    if (!share) throw new Error("That folder is no longer shared.");
    const root = await fsp.realpath(share.path).catch(() => null);
    if (!root) throw new Error("The shared folder isn't available right now (drive unplugged?).");
    const r = typeof rel === "string" ? rel : "";
    if (r.length > 4096 || r.includes("\0") || r.includes("\\")) throw new Error("Bad path.");
    const segs = r.split("/").filter(Boolean);
    if (segs.some((s) => s === "." || s === "..")) throw new Error("Bad path.");
    const real = await fsp.realpath(path.join(root, ...segs)).catch(() => null);
    if (!real || (real !== root && !real.startsWith(root + path.sep))) throw new Error("Not found.");
    return { share, root, real, rel: segs.join("/") };
  }

  /** Folder opens are logged, but one entry per person, folder and minute:
   * clicking back and forth through a tree shouldn't bury the pulls. */
  async recordOpen(peer, share, rel) {
    const key = `${peer.user_id}|${share.id}|${rel}`;
    const now = Date.now();
    this.recentOpens = this.recentOpens || new Map();
    if (now - (this.recentOpens.get(key) || 0) < 60_000) return;
    this.recentOpens.set(key, now);
    await this.record(peer, { action: "open", share: share.label, path: rel || "/" });
  }

  /** One request from a colleague's machine. Re-checks access every time. */
  async handle(peer, msg) {
    if (!peer || this.isRevoked(peer.user_id)) throw new Error("You don't have access to this Mac's shared folders.");
    switch (msg.op) {
      case "shares":
        await this.record(peer, { action: "browse", share: null, path: "" });
        return this.state.shares.map((s) => ({ id: s.id, label: s.label, readOnly: true }));
      case "list": {
        const { real, share, rel } = await this.resolve(msg.share, msg.rel);
        await this.recordOpen(peer, share, rel);
        const st = await fsp.stat(real);
        if (!st.isDirectory()) throw new Error("Not a folder.");
        const names = (await fsp.readdir(real)).filter((n) => !n.startsWith(".") && !n.endsWith(".ffpart")).sort((a, b) => a.localeCompare(b));
        const entries = [];
        for (const name of names.slice(0, MAX_LIST)) {
          const lst = await fsp.lstat(path.join(real, name)).catch(() => null);
          // Symlinks aren't listed: they're how a folder points outside itself.
          if (!lst || lst.isSymbolicLink()) continue;
          if (lst.isDirectory()) entries.push({ name, dir: true });
          else if (lst.isFile()) entries.push({ name, dir: false, size: lst.size, mtime: lst.mtimeMs });
        }
        return { share: share.id, label: share.label, rel, entries, truncated: names.length > MAX_LIST };
      }
      case "pull": {
        if (!Array.isArray(msg.rels) || !msg.rels.length || msg.rels.length > MAX_PULL_ITEMS) throw new Error("Bad selection.");
        const paths = [];
        let share = null;
        for (const rel of msg.rels) {
          const r = await this.resolve(msg.share, rel);
          if (r.real === r.root) throw new Error("Pick files or folders inside the share, not the share itself.");
          share = r.share;
          paths.push(r.real);
        }
        await this.record(peer, { action: "pull", share: share.label, path: msg.rels.slice(0, 20).join(", "), items: msg.rels.length });
        return { paths };
      }
      default:
        throw new Error("Unknown request.");
    }
  }
}

module.exports = { ShareHost };
