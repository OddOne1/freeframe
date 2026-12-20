#!/usr/bin/env node
// Errors the FreeFrame server didn't explain must still read as sentences.
//
// The case this exists for: Cloudflare answered "530" with an HTML page
// while the tunnel couldn't reach the box, and the sign-in screen showed
// "530 <none>". A FreeFrame JSON `detail` still wins when there is one.
//
// Run: node scripts/test-http-errors.js
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const Module = require("node:module");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ff-http-errors-"));
const fakeElectron = {
  app: { getPath: () => tmp },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(s, "utf8"),
    decryptString: (b) => b.toString("utf8"),
  },
};
const realResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === "electron") return "electron-stub";
  return realResolve.call(this, request, ...rest);
};
require.cache["electron-stub"] = { id: "electron-stub", filename: "electron-stub", loaded: true, exports: fakeElectron };

const { friendlyHttpError, UNREACHABLE } = require(path.join(__dirname, "..", "src", "main", "http-errors.js"));
const freeframe = require(path.join(__dirname, "..", "src", "main", "freeframe.js"));

let fail = 0;
const check = (ok, label, detail = "") => {
  if (!ok) fail++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? "  — " + detail : ""}`);
};
const looksRaw = (msg) => /^\d{3}\b|<none>|fetch failed|\[object/i.test(String(msg));

(async () => {
  console.log("friendlyHttpError");
  for (const s of [502, 503, 504, 520, 521, 522, 523, 524, 530]) {
    check(friendlyHttpError(s) === UNREACHABLE, `${s} reads as "couldn't reach the server"`);
  }
  for (const s of [500, 501, 400, 401, 403, 404, 408, 413, 429, 418, 0, undefined]) {
    const m = friendlyHttpError(s);
    check(typeof m === "string" && m.length > 10 && !looksRaw(m), `${s} has a sentence`, m);
  }

  const base = "https://example.invalid/api";
  const html = (status) => async () =>
    new Response("<html><body>error code: 1033</body></html>", { status, headers: { "Content-Type": "text/html" } });
  const json = (status, body) => async () =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  console.log("\nsign-in");
  freeframe.__setState({ baseUrl: base, accessToken: null, refreshToken: null });
  global.fetch = html(530);
  let r = await freeframe.login({ email: "a@example.com", password: "x" });
  check(!r.ok && r.error === UNREACHABLE, "Cloudflare 530 page → plain sentence", r.error);

  global.fetch = json(401, { detail: "Incorrect email or password" });
  r = await freeframe.login({ email: "a@example.com", password: "x" });
  check(r.error === "Incorrect email or password", "a FreeFrame detail is still shown as sent", r.error);

  global.fetch = async () => { throw new TypeError("fetch failed"); };
  r = await freeframe.login({ email: "a@example.com", password: "x" });
  check(!r.ok && !looksRaw(r.error), "offline → plain sentence", r.error);

  console.log("\nsigned-in requests");
  freeframe.__setState({ baseUrl: base, accessToken: "tok", refreshToken: null });
  global.fetch = html(502);
  let err = await freeframe.apiRequest("GET", "/projects").catch((e) => e);
  check(err.message === UNREACHABLE && err.status === 502, "502 proxy page → sentence, status kept", err.message);

  global.fetch = async () => new Response("Internal Server Error", { status: 500, headers: { "Content-Type": "text/plain" } });
  err = await freeframe.apiRequest("GET", "/projects").catch((e) => e);
  check(!looksRaw(err.message) && err.status === 500, "plain-text 500 → sentence", err.message);

  global.fetch = json(502, { detail: { code: "primary_unreachable", message: "Could not reach the primary" } });
  err = await freeframe.apiRequest("GET", "/sync").catch((e) => e);
  check(err.message === "Could not reach the primary" && err.code === "primary_unreachable", "a FreeFrame 502 keeps its own message and code");

  global.fetch = async () => { throw new TypeError("fetch failed"); };
  err = await freeframe.apiRequest("GET", "/projects").catch((e) => e);
  check(!looksRaw(err.message) && err.status === undefined, "offline → sentence, no status (still retryable)", err.message);
  check(freeframe.isRetryablePartFailure(typeof err.status === "number" ? err.status : null), "uploader still retries it");

  console.log(fail ? `\n${fail} FAILED` : "\nall passed");
  process.exit(fail ? 1 : 0);
})();
