/**
 * The same-network fast path: file bytes over plain TCP instead of the
 * WebRTC data channel, whose userland SCTP stack tops out around 100 MB/s.
 *
 * It adds no trust of its own. The receiver makes a random 32-byte key and
 * sends it over the data channel, which is already DTLS-encrypted and pinned
 * to the other Mac's device key (see peer-transfer.js). Only a holder of
 * that key can open the TCP connection or read anything on it: every frame is
 * AES-256-GCM, under keys derived per connection from fresh salts on both
 * sides, so a nonce is never reused and nothing can be replayed. The server
 * is not involved.
 *
 *   receiver -> salt (16)
 *   sender   -> salt (16), frame(HELLO)
 *   receiver -> frame(HELLO)
 *   sender   -> frame(CONTROL | DATA)...
 *
 * frame = u32 length | ciphertext (1 type byte + payload) | tag (16)
 *
 * The listener exists only while an accepted transfer is waiting for its
 * connection, and takes exactly one authenticated sender. If no address
 * connects (firewall, different network), the caller falls back to the data
 * channel.
 *
 * No `electron` import, like peer-transfer.js.
 */

const net = require("node:net");
const os = require("node:os");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");

const CONTROL = 0;
const DATA = 1;
const HELLO = 2;
const SALT_LEN = 16;
const TAG_LEN = 16;
const MAX_FRAME = 2 * 1024 * 1024;
const HELLO_TIMEOUT_MS = 3000;
const CONNECT_TIMEOUT_MS = 1500;
const MAX_PENDING = 8;
const MAX_HOSTS = 16;

// ── which wire ────────────────────────────────────────────────────────────

/** `ifconfig` output -> {en0: 1000, en7: 10000} in Mbit/s, from the media line. */
function parseLinkSpeeds(text) {
  const out = {};
  let name = null;
  for (const line of String(text).split("\n")) {
    const head = /^([a-z0-9]+):\s/i.exec(line);
    if (head) name = head[1];
    const m = /^\s+media:.*?\(?(\d+(?:\.\d+)?)(G?)base/i.exec(line);
    if (name && m) out[name] = Number(m[1]) * (m[2] ? 1000 : 1);
  }
  return out;
}

function linkSpeeds() {
  if (process.platform !== "darwin") return Promise.resolve({});
  return new Promise((resolve) => {
    execFile("/sbin/ifconfig", [], { timeout: 2000 }, (err, stdout) => resolve(err ? {} : parseLinkSpeeds(stdout)));
  });
}

function ipv4ToInt(a) {
  return a.split(".").reduce((n, x) => (n * 256) + Number(x), 0) >>> 0;
}

function sameSubnet(a, b, netmask) {
  const m = ipv4ToInt(netmask);
  return ((ipv4ToInt(a) & m) >>> 0) === ((ipv4ToInt(b) & m) >>> 0);
}

/** This Mac's usable IPv4 addresses, fastest wire first. */
async function localAddresses() {
  const speeds = await linkSpeeds();
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    // Tunnels and Apple's peer-to-peer radios are never the fast wire.
    if (/^(utun|awdl|llw|bridge1\d\d|docker|veth)/.test(name)) continue;
    for (const a of list || []) {
      if (a.family !== "IPv4" || a.internal) continue;
      out.push({ address: a.address, netmask: a.netmask, speed: speeds[name] || 0 });
    }
  }
  return out.sort((a, b) => b.speed - a.speed);
}

/**
 * Turn the receiver's address list into connect attempts. An address on a
 * network this Mac is also on is bound to the fastest local interface there,
 * so a Mac on both Wi-Fi and 10GbE uses the cable. Addresses on no shared
 * network are only worth trying when ICE already proved the two are on one
 * LAN (a routed office network).
 */
function planAttempts(hosts, locals, { allowRouted }) {
  const near = [];
  const far = [];
  for (const h of (Array.isArray(hosts) ? hosts : []).slice(0, MAX_HOSTS)) {
    if (!h || !net.isIPv4(h.address)) continue;
    const speed = Number(h.speed) || 0;
    if (h.address.startsWith("127.")) continue;
    const local = locals.find((l) => sameSubnet(l.address, h.address, l.netmask));
    if (local) near.push({ host: h.address, localAddress: local.address, speed: Math.min(speed, local.speed) });
    else if (allowRouted) far.push({ host: h.address, speed });
  }
  near.sort((a, b) => b.speed - a.speed);
  return [...near, ...far];
}

// ── framing ───────────────────────────────────────────────────────────────

function deriveKeys(key, serverSalt, clientSalt) {
  const salt = Buffer.concat([serverSalt, clientSalt]);
  const k = (label) => Buffer.from(crypto.hkdfSync("sha256", key, salt, label, 32));
  return { up: k("ff-fast-v1 sender"), down: k("ff-fast-v1 receiver") };
}

function nonce(counter) {
  const iv = Buffer.alloc(12);
  iv.writeBigUInt64BE(counter, 4);
  return iv;
}

/** Buffered reads over a socket without re-concatenating what's waiting. */
class Reader {
  constructor() {
    this.chunks = [];
    this.length = 0;
  }
  push(b) {
    this.chunks.push(b);
    this.length += b.length;
  }
  peek32() {
    if (this.chunks[0].length < 4) this.chunks = [Buffer.concat(this.chunks)];
    return this.chunks[0].readUInt32BE(0);
  }
  take(n) {
    const parts = [];
    let need = n;
    while (need > 0) {
      const head = this.chunks[0];
      if (head.length <= need) {
        parts.push(head);
        this.chunks.shift();
        need -= head.length;
      } else {
        parts.push(head.subarray(0, need));
        this.chunks[0] = head.subarray(need);
        need = 0;
      }
    }
    this.length -= n;
    return parts.length === 1 ? parts[0] : Buffer.concat(parts, n);
  }
}

/** One authenticated connection. `onFrame(type, payload)`, `onClose(err)`. */
class FastLink {
  constructor(socket, reader, sendKey, recvKey) {
    this.socket = socket;
    this.reader = reader;
    this.sendKey = sendKey;
    this.recvKey = recvKey;
    this.sendCount = 0n;
    this.recvCount = 0n;
    this.onFrame = null;
    this.onClose = null;
    this.drainWaiters = [];
    socket.on("drain", () => this.wake());
  }

  wake() {
    for (const w of this.drainWaiters.splice(0)) w();
  }

  /** Resolves once the socket can take more. */
  send(type, payload) {
    if (this.socket.destroyed) return Promise.resolve();
    const c = crypto.createCipheriv("aes-256-gcm", this.sendKey, nonce(this.sendCount++));
    const head = c.update(Buffer.from([type]));
    const body = c.update(payload);
    c.final();
    const len = Buffer.alloc(4);
    len.writeUInt32BE(head.length + body.length);
    this.socket.cork();
    this.socket.write(len);
    this.socket.write(head);
    this.socket.write(body);
    const ok = this.socket.write(c.getAuthTag());
    this.socket.uncork();
    if (ok) return Promise.resolve();
    return new Promise((r) => this.drainWaiters.push(r));
  }

  /** The next whole frame in the buffer, or null. Throws if it's forged. */
  next() {
    const r = this.reader;
    if (r.length < 4) return null;
    const len = r.peek32();
    if (len < 1 || len > MAX_FRAME) throw new Error("bad frame length");
    if (r.length < 4 + len + TAG_LEN) return null;
    r.take(4);
    const d = crypto.createDecipheriv("aes-256-gcm", this.recvKey, nonce(this.recvCount++));
    const ct = r.take(len);
    d.setAuthTag(r.take(TAG_LEN));
    const plain = d.update(ct);
    d.final();
    return { type: plain[0], payload: plain.subarray(1) };
  }

  close() {
    this.socket.destroy();
    this.wake();
  }
}

/** Run the salt + HELLO exchange. Resolves with a FastLink or rejects. */
function handshake(socket, key, role) {
  return new Promise((resolve, reject) => {
    const reader = new Reader();
    const mine = crypto.randomBytes(SALT_LEN);
    let link = null;
    const fail = (e) => {
      cleanup();
      socket.destroy();
      reject(e instanceof Error ? e : new Error("handshake failed"));
    };
    const onData = (b) => {
      reader.push(b);
      try {
        if (!link) {
          if (reader.length < SALT_LEN) return;
          const theirs = reader.take(SALT_LEN);
          const keys = role === "receiver" ? deriveKeys(key, mine, theirs) : deriveKeys(key, theirs, mine);
          if (role === "receiver") {
            link = new FastLink(socket, reader, keys.down, keys.up);
          } else {
            link = new FastLink(socket, reader, keys.up, keys.down);
            socket.write(mine);
            link.send(HELLO, Buffer.alloc(0));
          }
        }
        const frame = link.next();
        if (!frame) return;
        if (frame.type !== HELLO) return fail(new Error("unexpected frame"));
        if (role === "receiver") link.send(HELLO, Buffer.alloc(0));
        cleanup();
        resolve(link);
      } catch (e) {
        fail(e);
      }
    };
    const timer = setTimeout(() => fail(new Error("handshake timed out")), HELLO_TIMEOUT_MS);
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("close", fail);
    };
    socket.on("data", onData);
    socket.on("close", fail);
    socket.on("error", () => {});
    if (role === "receiver") socket.write(mine);
  });
}

// ── the two ends ──────────────────────────────────────────────────────────

/**
 * Receiver: listen for one sender. Returns what to put in the `accept`
 * message, and `close()`. `onLink` fires at most once.
 */
async function listen({ onLink, hosts }) {
  const key = crypto.randomBytes(32);
  const pending = new Set();
  let taken = false;
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    if (taken || pending.size >= MAX_PENDING) return socket.destroy();
    pending.add(socket);
    handshake(socket, key, "receiver")
      .then((link) => {
        pending.delete(socket);
        if (taken) return link.close();
        taken = true;
        server.close();
        onLink(link);
      })
      .catch(() => pending.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "0.0.0.0", resolve);
  });
  server.on("error", () => {});
  const list = hosts || (await localAddresses()).map((a) => ({ address: a.address, speed: a.speed }));
  return {
    offer: { port: server.address().port, key: key.toString("base64"), hosts: list.slice(0, MAX_HOSTS) },
    close() {
      taken = true;
      if (server.listening) server.close();
      for (const s of pending) s.destroy();
      pending.clear();
    },
  };
}

function open({ host, port, localAddress }, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port, localAddress });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("timed out"));
    }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

/** Sender: try the offered addresses in turn. Resolves null if none works. */
async function connect(offer, { allowRouted, attempts } = {}) {
  if (!offer || !Number.isInteger(offer.port) || offer.port < 1 || offer.port > 65535 || typeof offer.key !== "string") return null;
  const key = Buffer.from(offer.key, "base64");
  if (key.length !== 32) return null;
  const plan = attempts || planAttempts(offer.hosts, await localAddresses(), { allowRouted });
  for (const a of plan) {
    try {
      const socket = await open({ host: a.host, port: offer.port, localAddress: a.localAddress }, CONNECT_TIMEOUT_MS);
      return await handshake(socket, key, "sender");
    } catch {
      /* next address */
    }
  }
  return null;
}

module.exports = { listen, connect, planAttempts, parseLinkSpeeds, CONTROL, DATA };
