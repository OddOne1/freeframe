#!/usr/bin/env node
// Direct machine-to-machine transfers: two real WebRTC peers in one process.
//
// Both ends are the real modules — peer-identity (keys, signatures, trust),
// peer-directory (presence, signed signaling) and peer-transfer (the data
// channel protocol) — over a real libdatachannel connection on this machine.
// Only the FreeFrame server is faked, as an in-memory version of /peers with
// the same rules the API enforces (device id = hash of key, server-stamped
// sender, per-device inbox), so what's asserted is the client's behaviour
// against a server that does its job — plus one that doesn't (forged
// signals).
//
// Run: node scripts/test-peer-transfer.js
const assert = require("node:assert");
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");

const ndc = require("node-datachannel");
const { loadOrCreateIdentity, safetyCode, deviceIdFor, verifySignal } = require("../src/main/peer-identity");
const { PeerDirectory } = require("../src/main/peer-directory");
const { PeerTransfers, safeRelSegments, resolveInside, toNdcIceServers, routeFromPair, collectFiles } = require("../src/main/peer-transfer");
const fast = require("../src/main/peer-fast");
const { getHasherFactory } = require("../src/main/hashers");
const { ShareHost } = require("../src/main/peer-shares");

let fail = 0;
let pass = 0;
async function check(label, fn) {
  try {
    await fn();
    pass++;
    console.log(`  PASS  ${label}`);
  } catch (e) {
    fail++;
    console.log(`  FAIL  ${label}  — ${e && e.stack ? e.stack.split("\n").slice(0, 3).join(" | ") : e}`);
  }
}

// ── fake /peers server ──────────────────────────────────────────────────────
function fakeServer() {
  const presence = new Map(); // deviceId -> {user, pk, name}
  const inbox = new Map(); // deviceId -> []
  const waiters = new Map(); // deviceId -> resolve
  const users = new Map();
  function err(status, msg) {
    const e = new Error(msg);
    e.status = status;
    return e;
  }
  return {
    presence,
    inject(toDevice, envelope) {
      (inbox.get(toDevice) || inbox.set(toDevice, []).get(toDevice)).push(envelope);
      const w = waiters.get(toDevice);
      if (w) {
        waiters.delete(toDevice);
        w();
      }
    },
    apiFor(user) {
      users.set(user.id, user);
      const self = this;
      return async (method, endpoint, body) => {
        const [p, q] = endpoint.split("?");
        const qs = new URLSearchParams(q || "");
        if (method === "GET" && p === "/peers/config") return { enabled: true, ice_servers: [], relay_available: false };
        if (method === "POST" && p === "/peers/presence") {
          if (deviceIdFor(Buffer.from(body.public_key, "base64url")) !== body.device_id) throw err(422, "id");
          presence.set(body.device_id, { user: user.id, pk: body.public_key, name: body.device_name });
          return { ok: true };
        }
        if (method === "POST" && p === "/peers/presence/withdraw") {
          presence.delete(body.device_id);
          return { ok: true };
        }
        if (method === "GET" && p === "/peers") {
          return Array.from(presence.entries()).map(([id, v]) => ({
            device_id: id,
            device_name: v.name,
            public_key: v.pk,
            user_id: v.user,
            user_name: users.get(v.user).name,
            user_email: `${v.user}@example.test`,
            is_self_user: v.user === user.id,
          }));
        }
        if (method === "POST" && p === "/peers/signal") {
          const from = presence.get(body.from_device);
          if (!from || from.user !== user.id) throw err(404, "not yours");
          if (!presence.get(body.to_device)) throw err(404, "offline");
          self.inject(body.to_device, { from_device: body.from_device, from_user: user.id, payload: body.payload });
          return { ok: true };
        }
        if (method === "GET" && p === "/peers/signals") {
          const dev = qs.get("device_id");
          const mine = presence.get(dev);
          if (!mine || mine.user !== user.id) throw err(404, "not yours");
          const q2 = inbox.get(dev) || [];
          if (!q2.length) {
            await new Promise((r) => {
              waiters.set(dev, r);
              setTimeout(r, 500);
            });
          }
          const msgs = inbox.get(dev) || [];
          inbox.set(dev, []);
          return { messages: msgs };
        }
        throw err(404, `unhandled ${method} ${endpoint}`);
      };
    },
  };
}

async function machine(server, user, name, dir) {
  const enc = (s) => Buffer.from(`enc:${s}`);
  const dec = (b) => Buffer.from(b.toString().slice(4));
  const identity = await loadOrCreateIdentity({ dir, encrypt: enc, decrypt: dec });
  const directory = new PeerDirectory({
    api: server.apiFor(user),
    identity,
    userId: () => user.id,
    deviceName: () => name,
  });
  const shareHost = await new ShareHost({ dir }).load();
  const transfers = new PeerTransfers({
    directory,
    ndc,
    hasherFactory: () => getHasherFactory("xxhash64"),
    connectTimeoutMs: 15_000,
    shareHost,
  });
  shareHost.onChange((w) => {
    if (w.kind === "revoked") transfers.closeServeSessions((p) => p.user_id === w.userId);
  });
  directory.on("error", () => {});
  return { identity, directory, transfers, shareHost, user, name };
}

function waitFor(emitter, event, pred, ms = 30_000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      emitter.off(event, h);
      // Say where each side stood, so a hang on someone else's machine can
      // be diagnosed from its output.
      const state = [...(emitter.sessions ? emitter.sessions.values() : [])]
        .map((s) => `${s.role}:${s.state} ${s.doneBytes}/${s.totalBytes} tcp=${Boolean(s.fast)} ${s.error || ""}`);
      reject(new Error(`timeout waiting for ${event} [${state.join(" | ")}]`));
    }, ms);
    function h(v) {
      if (pred(v)) {
        clearTimeout(t);
        emitter.off(event, h);
        resolve(v);
      }
    }
    emitter.on(event, h);
  });
}

const final = (v) => ["done", "failed", "declined", "cancelled"].includes(v.state);

async function sha(file) {
  return crypto.createHash("sha256").update(await fsp.readFile(file)).digest("hex");
}

(async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "ff-peer-"));
  const server = fakeServer();
  const A = await machine(server, { id: "u-alice", name: "Alice" }, "Alice's MacBook", path.join(tmp, "idA"));
  const B = await machine(server, { id: "u-bob", name: "Bob" }, "Edit Bay 2", path.join(tmp, "idB"));
  await A.directory.start();
  await B.directory.start();
  await A.directory.refreshPeers();
  await B.directory.refreshPeers();

  // Source tree.
  const src = path.join(tmp, "src", "Shoot");
  await fsp.mkdir(path.join(src, "A001", "CLIP"), { recursive: true });
  await fsp.writeFile(path.join(src, "notes.txt"), "slate 1 take 3\n");
  await fsp.writeFile(path.join(src, "empty.bin"), "");
  await fsp.writeFile(path.join(src, "A001", "CLIP", "big.mov"), crypto.randomBytes(24 * 1024 * 1024 + 123));
  await fsp.writeFile(path.join(src, "A001", "CLIP", "Ünïcode clip.mxf"), crypto.randomBytes(300_000));

  console.log("identity");
  await check("device id is the hash of the key, and presence was accepted", async () => {
    assert.strictEqual(A.identity.deviceId, deviceIdFor(Buffer.from(A.identity.publicKey, "base64url")));
    assert.ok(server.presence.has(A.identity.deviceId));
  });
  await check("identity persists across launches via the injected keychain", async () => {
    const again = await loadOrCreateIdentity({
      dir: path.join(tmp, "idA"),
      encrypt: (s) => Buffer.from(`enc:${s}`),
      decrypt: (b) => Buffer.from(b.toString().slice(4)),
    });
    assert.strictEqual(again.deviceId, A.identity.deviceId);
    assert.ok(again.persisted);
  });
  await check("no keychain -> key is not written to disk", async () => {
    const d = path.join(tmp, "idNoKeychain");
    const id = await loadOrCreateIdentity({ dir: d });
    assert.strictEqual(id.persisted, false);
    assert.ok(!fs.existsSync(path.join(d, "identity.bin")));
  });
  await check("safety code is 20 digits and the same on both machines", async () => {
    const a = A.identity.safetyCodeWith(B.identity.publicKey);
    const b = B.identity.safetyCodeWith(A.identity.publicKey);
    assert.strictEqual(a, b);
    assert.match(a, /^\d{5} \d{5} \d{5} \d{5}$/);
    assert.notStrictEqual(a, safetyCode(A.identity.publicKey, (await loadOrCreateIdentity({ dir: path.join(tmp, "x") })).publicKey));
  });
  await check("trust store pins a verified device and survives reload", async () => {
    const peer = A.directory.get(B.identity.deviceId);
    assert.ok(peer && !peer.verified);
    await A.identity.trust.verify(peer.device_id, { publicKey: peer.public_key, deviceName: peer.device_name, userName: peer.user_name });
    await A.directory.refreshPeers();
    assert.ok(A.directory.get(B.identity.deviceId).verified);
  });

  console.log("signaling");
  await check("a signal signed by the wrong key is dropped", async () => {
    const mallory = await loadOrCreateIdentity({ dir: path.join(tmp, "idM") });
    let got = 0;
    const h = () => got++;
    B.directory.on("signal", h);
    const forged = mallory.signSignal({ v: 1, from: A.identity.deviceId, to: B.identity.deviceId, ts: Date.now(), t: "offer", sid: "x", sdp: "v=0" });
    B.directory.handleEnvelope({ from_device: A.identity.deviceId, from_user: "u-alice", payload: forged });
    // and a correctly signed one whose claimed sender differs from the server-stamped one
    const real = A.identity.signSignal({ v: 1, from: A.identity.deviceId, to: B.identity.deviceId, ts: Date.now(), t: "noop", sid: "y" });
    B.directory.handleEnvelope({ from_device: mallory.deviceId, from_user: "u-m", payload: real });
    // stale
    const stale = A.identity.signSignal({ v: 1, from: A.identity.deviceId, to: B.identity.deviceId, ts: Date.now() - 3600_000, t: "noop", sid: "z" });
    B.directory.handleEnvelope({ from_device: A.identity.deviceId, from_user: "u-alice", payload: stale });
    // tampered after signing
    const tampered = { ...real, sdp: "evil" };
    B.directory.handleEnvelope({ from_device: A.identity.deviceId, from_user: "u-alice", payload: tampered });
    // control: the genuine one IS accepted
    B.directory.handleEnvelope({ from_device: A.identity.deviceId, from_user: "u-alice", payload: real });
    B.directory.off("signal", h);
    assert.strictEqual(got, 1);
    assert.ok(verifySignal(real, A.identity.publicKey));
  });

  console.log("transfer");
  const dest = path.join(tmp, "dest");
  await fsp.mkdir(dest);
  await check("folder transfer lands byte-identical, verified, over LAN", async () => {
    const incoming = waitFor(B.transfers, "incoming", () => true);
    const sent = await A.transfers.send(B.identity.deviceId, [src]);
    const inc = await incoming;
    assert.strictEqual(inc.fileCount, 4);
    assert.strictEqual(inc.peer.userName, "Alice");
    assert.strictEqual(inc.peer.safetyCode, B.identity.safetyCodeWith(A.identity.publicKey));
    const doneA = waitFor(A.transfers, "transfer", (v) => v.sid === sent.sid && final(v), 60_000);
    const doneB = waitFor(B.transfers, "transfer", (v) => v.sid === sent.sid && final(v), 60_000);
    await B.transfers.respond(inc.sid, { accept: true, destDir: dest });
    const [a, b] = await Promise.all([doneA, doneB]);
    assert.strictEqual(a.state, "done", a.error);
    assert.strictEqual(b.state, "done", b.error);
    assert.strictEqual(b.filesOk, 4);
    assert.strictEqual(a.route, "lan");
    for (const rel of ["notes.txt", "empty.bin", "A001/CLIP/big.mov", "A001/CLIP/Ünïcode clip.mxf"]) {
      assert.strictEqual(await sha(path.join(dest, "Shoot", rel)), await sha(path.join(src, rel)), rel);
    }
    const leftovers = (await collectFiles([dest])).filter((f) => f.rel.endsWith(".ffpart"));
    assert.strictEqual(leftovers.length, 0);
  });

  await check("sending again never overwrites: lands as ' (1)'", async () => {
    const incoming = waitFor(B.transfers, "incoming", () => true);
    const sent = await A.transfers.send(B.identity.deviceId, [path.join(src, "notes.txt")]);
    const inc = await incoming;
    const done = waitFor(B.transfers, "transfer", (v) => v.sid === sent.sid && final(v));
    await B.transfers.respond(inc.sid, { accept: true, destDir: path.join(dest, "Shoot") });
    const b = await done;
    assert.strictEqual(b.state, "done", b.error);
    assert.ok(fs.existsSync(path.join(dest, "Shoot", "notes (1).txt")));
  });

  await check("decline reaches the sender", async () => {
    const incoming = waitFor(B.transfers, "incoming", () => true);
    const sent = await A.transfers.send(B.identity.deviceId, [path.join(src, "notes.txt")]);
    const inc = await incoming;
    const done = waitFor(A.transfers, "transfer", (v) => v.sid === sent.sid && final(v));
    await B.transfers.respond(inc.sid, { accept: false });
    const a = await done;
    assert.strictEqual(a.state, "declined");
  });

  await check("resume: an existing .ffpart is continued, not restarted", async () => {
    const d2 = path.join(tmp, "dest2");
    const target = path.join(d2, "big.mov");
    await fsp.mkdir(d2);
    const full = await fsp.readFile(path.join(src, "A001", "CLIP", "big.mov"));
    await fsp.writeFile(`${target}.ffpart`, full.subarray(0, 10 * 1024 * 1024));
    const incoming = waitFor(B.transfers, "incoming", () => true);
    const sent = await A.transfers.send(B.identity.deviceId, [path.join(src, "A001", "CLIP", "big.mov")]);
    const inc = await incoming;
    const doneA = waitFor(A.transfers, "transfer", (v) => v.sid === sent.sid && final(v), 60_000);
    await B.transfers.respond(inc.sid, { accept: true, destDir: d2 });
    const a = await doneA;
    assert.strictEqual(a.state, "done", a.error);
    assert.strictEqual(a.resumedBytes, 10 * 1024 * 1024);
    assert.strictEqual(await sha(target), await sha(path.join(src, "A001", "CLIP", "big.mov")));
  });

  await check("resume onto a part that doesn't match the source fails verification and is discarded", async () => {
    const d3 = path.join(tmp, "dest3");
    const target = path.join(d3, "big.mov");
    await fsp.mkdir(d3);
    await fsp.writeFile(`${target}.ffpart`, crypto.randomBytes(1024 * 1024));
    const incoming = waitFor(B.transfers, "incoming", () => true);
    const sent = await A.transfers.send(B.identity.deviceId, [path.join(src, "A001", "CLIP", "big.mov")]);
    const inc = await incoming;
    const doneB = waitFor(B.transfers, "transfer", (v) => v.sid === sent.sid && final(v), 60_000);
    await B.transfers.respond(inc.sid, { accept: true, destDir: d3 });
    const b = await doneB;
    assert.strictEqual(b.state, "failed");
    assert.match(b.filesFailed[0].reason, /checksum/);
    assert.ok(!fs.existsSync(target) && !fs.existsSync(`${target}.ffpart`));
  });

  await check("sender cancel mid-transfer leaves the receiver cancelled with its part kept", async () => {
    const d4 = path.join(tmp, "dest4");
    await fsp.mkdir(d4);
    const incoming = waitFor(B.transfers, "incoming", () => true);
    const huge = path.join(tmp, "huge.bin");
    const fd = fs.openSync(huge, "w");
    const block = crypto.randomBytes(8 * 1024 * 1024);
    for (let i = 0; i < 24; i++) fs.writeSync(fd, block);
    fs.closeSync(fd);
    const sent = await A.transfers.send(B.identity.deviceId, [huge]);
    const inc = await incoming;
    const doneB = waitFor(B.transfers, "transfer", (v) => v.sid === sent.sid && final(v), 60_000);
    // Cancel once the receiver has written 1 MiB. What the sender has
    // queued says nothing about that: a cancel can overtake bytes still in
    // the TCP socket.
    const write = B.transfers.onReceiverData;
    B.transfers.onReceiverData = async function (session, buf) {
      await write.call(this, session, buf);
      if (session.sid === sent.sid && session.current && session.current.pos >= 1024 * 1024) {
        B.transfers.onReceiverData = write;
        A.transfers.cancel(sent.sid);
      }
    };
    await B.transfers.respond(inc.sid, { accept: true, destDir: d4 });
    const b = await doneB;
    assert.strictEqual(b.state, "cancelled", `${b.state}: ${b.error}`);
    assert.ok(fs.existsSync(path.join(d4, "huge.bin.ffpart")), "part kept for resume");
  });

  console.log("same-network fast path");
  const big = path.join(src, "A001", "CLIP", "big.mov");
  // Over loopback, so the result doesn't depend on this machine's network.
  const loopback = {
    listen: (o) => fast.listen({ ...o, hosts: [] }),
    connect: (offer) => fast.connect(offer, { attempts: [{ host: "127.0.0.1" }] }),
  };
  const sendOnce = async (dir, { onProgress } = {}) => {
    const d = path.join(tmp, dir);
    await fsp.mkdir(d);
    const incoming = waitFor(B.transfers, "incoming", () => true);
    const sent = await A.transfers.send(B.identity.deviceId, [big]);
    const inc = await incoming;
    const doneA = waitFor(A.transfers, "transfer", (v) => v.sid === sent.sid && final(v), 60_000);
    const doneB = waitFor(B.transfers, "transfer", (v) => v.sid === sent.sid && final(v), 60_000);
    if (onProgress) onProgress(sent.sid);
    await B.transfers.respond(inc.sid, { accept: true, destDir: d });
    const [a, b] = await Promise.all([doneA, doneB]);
    return { a, b, target: path.join(d, "big.mov") };
  };
  const withFastPath = async (a, b, fn) => {
    const before = [A.transfers.fastPath, B.transfers.fastPath];
    A.transfers.fastPath = a;
    B.transfers.fastPath = b;
    try {
      await fn();
    } finally {
      [A.transfers.fastPath, B.transfers.fastPath] = before;
    }
  };
  await check("file bytes go over TCP and verify", () => withFastPath(loopback, loopback, async () => {
    const { a, b, target } = await sendOnce("fast1");
    assert.strictEqual(a.state, "done", a.error);
    assert.strictEqual(b.state, "done", b.error);
    assert.ok(a.fast && b.fast);
    assert.strictEqual(await sha(target), await sha(big));
  }));
  await check("the sender hanging up before its `done` arrives changes nothing", () => withFastPath(loopback, loopback, async () => {
    const control = B.transfers.onReceiverControl;
    B.transfers.onReceiverControl = async function (session, msg, len) {
      if (msg.type === "done") await new Promise((r) => setTimeout(r, 300));
      return control.call(this, session, msg, len);
    };
    try {
      const { a, b } = await sendOnce("late-done");
      assert.strictEqual(b.state, "done", b.error);
      assert.ok(a.fast && b.fast && !B.transfers.sessions.get(b.sid).awaitRestart);
    } finally {
      B.transfers.onReceiverControl = control;
    }
  }));
  await check("no address connects -> falls back to the data channel", () => withFastPath(
    { ...loopback, connect: (offer) => fast.connect(offer, { attempts: [] }) },
    loopback,
    async () => {
      const { a, b, target } = await sendOnce("fast2");
      assert.strictEqual(a.state, "done", a.error);
      assert.strictEqual(b.state, "done", b.error);
      assert.ok(!a.fast && !b.fast);
      assert.strictEqual(await sha(target), await sha(big));
      for (const x of B.transfers.sessions.values()) assert.ok(!x.fastListener, "nothing left listening");
    },
  ));
  await check("an older app on either end still works", async () => {
    for (const [dir, a, b] of [["old1", null, loopback], ["old2", loopback, null]]) {
      await withFastPath(a, b, async () => {
        const r = await sendOnce(dir);
        assert.strictEqual(r.b.state, "done", r.b.error);
        assert.ok(!r.b.fast);
      });
    }
  });
  // Break the connection after the first megabyte has been written.
  const afterFirstMegabyte = async (breakIt, run) => {
    const write = B.transfers.onReceiverData;
    let broken = false;
    B.transfers.onReceiverData = async function (session, buf) {
      await write.call(this, session, buf);
      if (!broken && session.current && session.current.pos >= 1024 * 1024) {
        broken = true;
        breakIt(session);
      }
    };
    try {
      await run();
    } finally {
      B.transfers.onReceiverData = write;
    }
    assert.ok(broken);
  };
  const finishedOverChannel = async ({ a, b, target }) => {
    assert.strictEqual(a.state, "done", a.error);
    assert.strictEqual(b.state, "done", b.error);
    assert.ok(!a.fast && !b.fast);
    assert.strictEqual(await sha(target), await sha(big));
    assert.ok(!fs.existsSync(`${target}.ffpart`));
  };
  await check("a dropped TCP connection carries on over the data channel", () => withFastPath(loopback, loopback, () =>
    afterFirstMegabyte((session) => session.fast.socket.destroy(), async () => finishedOverChannel(await sendOnce("fast3")))));
  await check("a stalled TCP connection (pulled cable) does too", () => withFastPath(loopback, loopback, async () => {
    B.transfers.fastStallMs = 500;
    try {
      // Nothing more arrives, and the socket never closes by itself.
      await afterFirstMegabyte((session) => session.fast.socket.removeAllListeners("data"), async () => finishedOverChannel(await sendOnce("fast4")));
    } finally {
      B.transfers.fastStallMs = 15_000;
    }
  }));
  await check("the listener rejects a wrong key and garbage, then takes the right one", async () => {
    let links = 0;
    const l = await fast.listen({ onLink: (link) => { links++; link.close(); }, hosts: [] });
    const attempts = [{ host: "127.0.0.1" }];
    const wrong = { ...l.offer, key: crypto.randomBytes(32).toString("base64") };
    assert.strictEqual(await fast.connect(wrong, { attempts }), null);
    await new Promise((resolve) => {
      const c = net.connect(l.offer.port, "127.0.0.1", () => c.write(crypto.randomBytes(4096)));
      c.on("data", () => {});
      c.on("error", () => {});
      c.on("close", resolve);
    });
    assert.strictEqual(links, 0);
    const good = await fast.connect(l.offer, { attempts });
    assert.ok(good);
    good.close();
    assert.strictEqual(links, 1);
    assert.strictEqual(await fast.connect(l.offer, { attempts }), null); // one sender only
    l.close();
  });
  await check("the fastest shared wire is tried first", async () => {
    const speeds = fast.parseLinkSpeeds(
      "en0: flags=8863<UP> mtu 1500\n\tmedia: autoselect\nen7: flags=8863<UP> mtu 9000\n\tmedia: autoselect (10Gbase-T <full-duplex>)\nen8: flags=1<UP>\n\tmedia: autoselect (1000baseT <full-duplex>)\n",
    );
    assert.deepStrictEqual(speeds, { en7: 10000, en8: 1000 });
    const locals = [
      { address: "192.168.1.5", netmask: "255.255.255.0", speed: 10000 },
      { address: "192.168.1.6", netmask: "255.255.255.0", speed: 0 },
      { address: "169.254.3.1", netmask: "255.255.0.0", speed: 1000 },
    ];
    const hosts = [
      { address: "10.9.9.9", speed: 10000 },
      { address: "169.254.7.7", speed: 1000 },
      { address: "192.168.1.20", speed: 10000 },
      { address: "127.0.0.1" },
      { address: "nonsense" },
    ];
    assert.deepStrictEqual(fast.planAttempts(hosts, locals, { allowRouted: false }), [
      { host: "192.168.1.20", localAddress: "192.168.1.5", speed: 10000 },
      { host: "169.254.7.7", localAddress: "169.254.3.1", speed: 1000 },
    ]);
    assert.strictEqual(fast.planAttempts(hosts, locals, { allowRouted: true })[2].host, "10.9.9.9");
  });

  console.log("shared folders");
  const shareRoot = path.join(tmp, "RAID", "Projects");
  await fsp.mkdir(path.join(shareRoot, "Job 42", "Footage"), { recursive: true });
  await fsp.writeFile(path.join(shareRoot, "Job 42", "Footage", "A.mov"), crypto.randomBytes(3 * 1024 * 1024));
  await fsp.writeFile(path.join(shareRoot, "Job 42", "edit.drp"), "timeline");
  await fsp.writeFile(path.join(tmp, "RAID", "secret.txt"), "outside the share");
  await fsp.symlink(path.join(tmp, "RAID"), path.join(shareRoot, "escape"));
  let sid = null;
  await check("browsing a Mac that shares nothing is refused quickly", async () => {
    await assert.rejects(A.transfers.browse(B.identity.deviceId), /isn't sharing/);
  });
  await check("owner shares a folder; colleague lists shares and folders", async () => {
    const share = await B.shareHost.addShare(shareRoot, "Projects RAID");
    sid = await A.transfers.browse(B.identity.deviceId);
    const shares = await A.transfers.request(sid, "shares");
    assert.deepStrictEqual(shares, [{ id: share.id, label: "Projects RAID", readOnly: true }]);
    const root = await A.transfers.request(sid, "list", { share: share.id, rel: "" });
    assert.deepStrictEqual(root.entries.map((e) => e.name), ["Job 42"]); // symlink not listed
    const sub = await A.transfers.request(sid, "list", { share: share.id, rel: "Job 42/Footage" });
    assert.strictEqual(sub.entries[0].name, "A.mov");
    assert.strictEqual(sub.entries[0].size, 3 * 1024 * 1024);
  });
  await check("no way out of the share: .. and symlinks are refused", async () => {
    const id = B.shareHost.state.shares[0].id;
    await assert.rejects(A.transfers.request(sid, "list", { share: id, rel: "../" }), /Bad path/);
    await assert.rejects(A.transfers.request(sid, "list", { share: id, rel: "escape" }), /Not found/);
    await assert.rejects(A.transfers.request(sid, "pull", { share: id, rels: ["escape/secret.txt"], token: "t" }), /Not found/);
    await assert.rejects(A.transfers.request(sid, "list", { share: "nope", rel: "" }), /no longer shared/);
  });
  await check("pull copies a folder to this Mac without a prompt on either side, verified", async () => {
    const id = B.shareHost.state.shares[0].id;
    const pullDest = path.join(tmp, "pulled");
    await fsp.mkdir(pullDest);
    let prompts = 0;
    const h = () => prompts++;
    A.transfers.on("incoming", h);
    B.transfers.on("incoming", h);
    const done = waitFor(A.transfers, "transfer", (v) => v.role === "receive" && v.pulled && final(v), 60_000);
    await A.transfers.pull(sid, id, ["Job 42"], pullDest);
    const v = await done;
    A.transfers.off("incoming", h);
    B.transfers.off("incoming", h);
    assert.strictEqual(v.state, "done", v.error);
    assert.strictEqual(prompts, 0);
    assert.strictEqual(await sha(path.join(pullDest, "Job 42", "Footage", "A.mov")), await sha(path.join(shareRoot, "Job 42", "Footage", "A.mov")));
    assert.ok(fs.existsSync(path.join(pullDest, "Job 42", "edit.drp")));
  });
  await check("an unrequested transfer carrying a made-up pull token still asks", async () => {
    const incoming = waitFor(A.transfers, "incoming", () => true);
    const sent = await B.transfers.send(A.identity.deviceId, [path.join(src, "notes.txt")], { pullToken: "guessed" });
    const inc = await incoming;
    assert.strictEqual(inc.sid, sent.sid);
    await A.transfers.respond(inc.sid, { accept: false });
  });
  await check("the owner's log records who opened and pulled what", async () => {
    const log = B.shareHost.snapshot().log;
    assert.ok(log.some((l) => l.action === "pull" && l.userName === "Alice" && l.path === "Job 42"));
    assert.ok(log.some((l) => l.action === "open" && l.path === "Job 42/Footage"));
    const persisted = (await new ShareHost({ dir: path.join(tmp, "idB") }).load()).log;
    assert.ok(persisted.some((l) => l.action === "pull"));
  });
  await check("revoking a person closes their open session and refuses new ones", async () => {
    const closed = waitFor(A.transfers, "transfer", (v) => v.sid === sid && final(v), 10_000).catch(() => null);
    await B.shareHost.revokeUser({ userId: "u-alice", userName: "Alice" });
    const id = B.shareHost.state.shares[0].id;
    await assert.rejects(A.transfers.request(sid, "list", { share: id, rel: "" }));
    await closed;
    await assert.rejects(A.transfers.browse(B.identity.deviceId), /turned off your access/);
    await B.shareHost.restoreUser("u-alice");
    const sid2 = await A.transfers.browse(B.identity.deviceId);
    assert.strictEqual((await A.transfers.request(sid2, "shares")).length, 1);
    A.transfers.closeBrowse(sid2);
  });
  await check("stop sharing takes effect on the next request", async () => {
    const sid3 = await A.transfers.browse(B.identity.deviceId);
    const id = B.shareHost.state.shares[0].id;
    await B.shareHost.removeShare(id);
    await assert.rejects(A.transfers.request(sid3, "list", { share: id, rel: "" }), /no longer shared/);
    A.transfers.closeBrowse(sid3);
  });

  await check("revoking cuts off a copy running over TCP", () => withFastPath(loopback, loopback, async () => {
    const share = await B.shareHost.addShare(tmp, "Scratch");
    const session = await A.transfers.browse(B.identity.deviceId);
    const out = path.join(tmp, "revoked-pull");
    await fsp.mkdir(out);
    const done = waitFor(A.transfers, "transfer", (v) => v.role === "receive" && v.pulled && v.destDir === out && final(v), 60_000);
    let overTcp = false;
    const write = A.transfers.onReceiverData;
    A.transfers.onReceiverData = async function (r, buf) {
      await write.call(this, r, buf);
      if (!overTcp && r.fast) {
        overTcp = true;
        await B.shareHost.revokeUser({ userId: "u-alice", userName: "Alice" });
        B.transfers.closeServeSessions((peer) => peer.user_id === "u-alice");
      }
    };
    try {
      await A.transfers.pull(session, share.id, ["huge.bin"], out);
      const v = await done;
      assert.ok(overTcp);
      assert.notStrictEqual(v.state, "done");
      assert.ok(!fs.existsSync(path.join(out, "huge.bin")));
      assert.ok(B.shareHost.snapshot().log.some((l) => l.action === "pull" && l.path === "huge.bin"));
    } finally {
      A.transfers.onReceiverData = write;
      await B.shareHost.restoreUser("u-alice");
      await B.shareHost.removeShare(share.id);
    }
  }));

  console.log("guards");
  await check("unsafe relative paths are refused", async () => {
    for (const bad of ["../x", "a/../../x", "/etc/passwd", "a//b", "a/./b", "a\\b", "", "x\0y", "a/b.ffpart"]) {
      assert.strictEqual(safeRelSegments(bad), null, JSON.stringify(bad));
    }
    assert.deepStrictEqual(safeRelSegments("Shoot/A001/clip.mov"), ["Shoot", "A001", "clip.mov"]);
    assert.strictEqual(resolveInside("/tmp/dest", "../escape"), null);
    assert.strictEqual(resolveInside("/tmp/dest", "ok/file"), path.resolve("/tmp/dest/ok/file"));
  });
  await check("a manifest with a traversal path is a protocol error, nothing written", async () => {
    const fake = { sid: "t1", role: "receive", state: "connecting", files: [], peer: { user_name: "X" }, dcOpen: false, lastEmit: 0 };
    let incoming = 0;
    const h = () => incoming++;
    B.transfers.on("incoming", h);
    await B.transfers.onReceiverControl(fake, { type: "manifest", files: [{ rel: "../../.ssh/authorized_keys", size: 10 }] }, 100);
    B.transfers.off("incoming", h);
    assert.strictEqual(fake.state, "failed");
    assert.strictEqual(incoming, 0);
  });
  await check("ICE servers: STUN as URLs, TURN only when relay allowed, coturn REST usernames survive", async () => {
    const cfg = [
      { urls: ["stun:turn.example.test:3478"] },
      { urls: ["turn:turn.example.test:3478?transport=udp", "turns:turn.example.test:5349"], username: "1734567890:u-1", credential: "abc/+=" },
    ];
    assert.deepStrictEqual(toNdcIceServers(cfg, { includeRelay: false }), ["stun:turn.example.test:3478"]);
    const withRelay = toNdcIceServers(cfg, { includeRelay: true });
    assert.strictEqual(withRelay.length, 3);
    assert.deepStrictEqual(withRelay[1], { hostname: "turn.example.test", port: 3478, username: "1734567890:u-1", password: "abc/+=", relayType: "TurnUdp" });
    assert.strictEqual(withRelay[2].relayType, "TurnTls");
  });
  await check("route labels", async () => {
    assert.strictEqual(routeFromPair({ local: { type: "host", address: "192.168.1.4" }, remote: { type: "prflx", address: "192.168.1.9" } }), "lan");
    assert.strictEqual(routeFromPair({ local: { type: "host", address: "203.0.113.4" }, remote: { type: "host", address: "198.51.100.9" } }), "internet");
    assert.strictEqual(routeFromPair({ local: { type: "srflx" }, remote: { type: "host" } }), "internet");
    assert.strictEqual(routeFromPair({ local: { type: "host" }, remote: { type: "relay" } }), "relay");
  });

  A.transfers.dispose();
  B.transfers.dispose();
  await A.directory.stop();
  await B.directory.stop();
  await new Promise((r) => setTimeout(r, 800));
  ndc.cleanup();
  await fsp.rm(tmp, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
