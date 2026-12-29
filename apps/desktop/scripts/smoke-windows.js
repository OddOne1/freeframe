#!/usr/bin/env node
// Runs the PACKAGED Windows test build: signs it in to a stand-in FreeFrame
// server, then has a second machine (this script, real transfer modules) pull
// files from a folder the app shares. Proves the packaged app loads the native
// module, shows up for colleagues and moves bytes over the fast path.
//
// Run after `npm run build:win:test`: node scripts/smoke-windows.js
const assert = require("node:assert");
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const ndc = require("node-datachannel");
const { loadOrCreateIdentity, deviceIdFor } = require("../src/main/peer-identity");
const { PeerDirectory } = require("../src/main/peer-directory");
const { PeerTransfers } = require("../src/main/peer-transfer");
const { getHasherFactory } = require("../src/main/hashers");

const APP = process.env.FF_APP
  || path.join(__dirname, "..", "dist", "win-unpacked", "FreeFrame Desktop (name TBD).exe");
const OUT = path.join(__dirname, "..", "dist", "smoke");
const CDP_PORT = 9333;
const USERS = {
  app: { id: "u-pc", name: "Test PC", email: "pc@example.test" },
  other: { id: "u-mac", name: "Other", email: "mac@example.test" },
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(what, fn, ms = 60_000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await sleep(300);
  }
  throw new Error(`Timed out: ${what}${last ? ` (${last.message})` : ""}`);
}

// ── stand-in server: sign-in plus /peers ────────────────────────────────────
function startServer() {
  const presence = new Map();
  const inbox = new Map();
  const handle = (user, method, p, qs, body) => {
    if (p === "/health") return { status: "ok" };
    if (p === "/auth/login") return { access_token: "app", refresh_token: "app-r", token_type: "bearer" };
    if (!user) return null;
    if (p === "/auth/me") return user;
    if (p === "/peers/config") return { enabled: true, ice_servers: [], relay_available: false };
    if (p === "/peers/presence") {
      assert.strictEqual(deviceIdFor(Buffer.from(body.public_key, "base64url")), body.device_id);
      presence.set(body.device_id, { user, body });
      return { ok: true };
    }
    if (p === "/peers/presence/withdraw") return presence.delete(body.device_id), { ok: true };
    if (p === "/peers") {
      return [...presence].map(([id, v]) => ({
        device_id: id,
        device_name: v.body.device_name,
        public_key: v.body.public_key,
        shared_folders: v.body.shared_folders,
        user_id: v.user.id,
        user_name: v.user.name,
        user_email: v.user.email,
        is_self_user: v.user.id === user.id,
      }));
    }
    if (p === "/peers/signal") {
      if (!inbox.has(body.to_device)) inbox.set(body.to_device, []);
      inbox.get(body.to_device).push({ from_device: body.from_device, from_user: user.id, payload: body.payload });
      return { ok: true };
    }
    if (p === "/peers/signals") {
      const messages = inbox.get(qs.get("device_id")) || [];
      inbox.set(qs.get("device_id"), []);
      return { messages };
    }
    return null;
  };
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", async () => {
      const url = new URL(req.url, "http://x");
      const user = USERS[(req.headers.authorization || "").replace("Bearer ", "")];
      // An empty inbox answers slowly, as a long poll would.
      if (url.pathname === "/peers/signals" && !(inbox.get(url.searchParams.get("device_id")) || []).length) await sleep(200);
      const out = handle(user, req.method, url.pathname, url.searchParams, raw ? JSON.parse(raw) : undefined);
      res.writeHead(out ? 200 : 404, { "Content-Type": "application/json" });
      res.end(JSON.stringify(out || { detail: "not found" }));
    });
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r(server)));
}

// ── driving the app's window over the DevTools protocol ────────────────────
async function cdp() {
  const page = await until("app window", async () => {
    const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
    return list.find((t) => t.type === "page" && /index\.html/.test(t.url));
  });
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
  let id = 0;
  const waiting = new Map();
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    waiting.get(msg.id)?.(msg);
  };
  const send = (method, params) => new Promise((r) => {
    waiting.set(++id, r);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const { result } = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || "evaluate failed");
    return result.result.value;
  };
  return { send, evaluate, close: () => ws.close() };
}

(async () => {
  assert.ok(fs.existsSync(APP), `No packaged app at ${APP}`);
  await fsp.mkdir(OUT, { recursive: true });
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "ff-smoke-"));
  const userData = path.join(tmp, "userData");
  const shared = path.join(tmp, "shared", "Job");
  await fsp.mkdir(shared, { recursive: true });
  const payload = crypto.randomBytes(200 * 1024 * 1024);
  await fsp.writeFile(path.join(shared, "big.mov"), payload);
  await fsp.mkdir(path.join(userData, "peers"), { recursive: true });
  await fsp.writeFile(path.join(userData, "peers", "shares.json"), JSON.stringify({
    shares: [{ id: "smoke", path: path.dirname(shared), label: "shared", readOnly: true, createdAt: new Date().toISOString() }],
    revokedUsers: [],
  }));

  const server = await startServer();
  const base = `http://127.0.0.1:${server.address().port}`;
  const app = spawn(APP, [`--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${userData}`], { stdio: "inherit" });
  let page;
  let other;
  try {
    page = await cdp();
    await until("preload", () => page.evaluate("Boolean(window.freeframe && window.FFMachines)"));
    const login = await page.evaluate(`window.freeframe.freeframeLogin(${JSON.stringify(USERS.app.email)}, "x", ${JSON.stringify(base)})`);
    assert.ok(login.ok, `sign-in failed: ${login.error}`);
    const status = await until("Machines enabled", async () => {
      const s = await page.evaluate("window.freeframe.peersStatus()");
      if (s.reason && /aren't available/.test(s.reason)) throw new Error(s.reason);
      return s.enabled && s;
    });
    console.log(`PASS  packaged app is signed in and visible as "${status.deviceName}"`);

    const identity = await loadOrCreateIdentity({ dir: path.join(tmp, "other"), encrypt: null, decrypt: null });
    const directory = new PeerDirectory({
      api: async (method, endpoint, body) => {
        const res = await fetch(base + endpoint, { method, headers: { Authorization: "Bearer other" }, body: body && JSON.stringify(body) });
        const data = await res.json();
        if (!res.ok) throw Object.assign(new Error(data.detail), { status: res.status });
        return data;
      },
      identity,
      userId: () => USERS.other.id,
      deviceName: () => "Other machine",
    });
    directory.on("error", () => {});
    other = new PeerTransfers({ directory, ndc, hasherFactory: () => getHasherFactory("xxhash64"), connectTimeoutMs: 20_000 });
    other.on("warning", (e) => console.log("warning:", e.message));
    await directory.start();
    await until("the app in the machine list", async () => (await directory.refreshPeers(), directory.get(status.deviceId)));

    const sid = await other.browse(status.deviceId);
    const [share] = await other.request(sid, "shares");
    const dest = path.join(tmp, "received");
    await fsp.mkdir(dest);
    let last;
    let sawFast = false;
    other.on("transfer", (t) => {
      last = t;
      sawFast ||= t.fast;
    });
    await other.pull(sid, share.id, ["Job"], dest);
    await until("transfer to finish", () => last && ["done", "failed", "cancelled", "declined"].includes(last.state), 120_000);
    assert.strictEqual(last.state, "done", last.error);
    assert.ok(payload.equals(await fsp.readFile(path.join(dest, "Job", "big.mov"))), "file differs");
    assert.ok(sawFast, "bytes did not take the fast path");
    const secs = (last.finishedAt - last.dataStartedAt) / 1000;
    console.log(`PASS  200 MB arrived intact from the packaged app over TCP (route ${last.route}, ${(200 / secs).toFixed(0)} MB/s on one machine)`);

    await page.evaluate("window.FFMachines.open()");
    await sleep(1500);
    const shot = await page.send("Page.captureScreenshot", { format: "png" });
    await fsp.writeFile(path.join(OUT, "machines-window.png"), Buffer.from(shot.result.data, "base64"));
  } finally {
    other?.dispose();
    page?.close();
    app.kill();
    server.close();
  }
  process.exit(0);
})().catch((e) => {
  console.error("FAIL ", e.message);
  process.exit(1);
});
