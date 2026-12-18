#!/usr/bin/env node
// The Server field on the sign-in screen (src/main/server-url.js).
//
// Two failures this pins: a password sent over plain http to a public
// host, and a user typing the address they see in their browser
// (frame.yon.studio) and getting a 404 because the API lives at /api.
//
// Run: node scripts/test-server-url.js
const path = require("node:path");
const { parseServerInput, resolveServer, isPrivateHost } = require(path.join(__dirname, "..", "src", "main", "server-url.js"));

let fail = 0;
const check = (ok, label, detail = "") => {
  if (!ok) fail++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? "  — " + detail : ""}`);
};

console.log("1. Parsing");
let r = parseServerInput("frame.yon.studio");
check(r.ok && r.candidates[0] === "https://frame.yon.studio/api" && r.candidates[1] === "https://frame.yon.studio",
  "a bare host gets https:// and tries /api first", JSON.stringify(r.candidates));
r = parseServerInput("https://frame.yon.studio/api/");
check(r.ok && r.candidates.length === 1 && r.candidates[0] === "https://frame.yon.studio/api",
  "an explicit path is kept, trailing slash dropped");
r = parseServerInput("");
check(r.ok && r.candidates[0] === "https://frame.yon.studio/api", "empty means the default server");
r = parseServerInput("http://frame.example.com");
check(!r.ok && /unencrypted/.test(r.error), "plain http to a public host is refused");
for (const h of ["http://localhost:8000", "http://127.0.0.1:8000", "http://192.168.1.20", "http://10.0.0.5/api", "http://nas.local", "http://172.20.0.3"]) {
  check(parseServerInput(h).ok, `plain http to a local/private host is allowed: ${h}`);
}
check(!parseServerInput("http://172.32.0.1").ok, "172.32.x is public, not private");
check(!parseServerInput("ftp://frame.yon.studio").ok, "a non-web scheme is refused");
check(!parseServerInput("javascript:alert(1)").ok, "javascript: is refused");
check(!parseServerInput("https://user:pw@frame.yon.studio").ok, "credentials in the URL are refused");
check(isPrivateHost("[::1]") && !isPrivateHost("8.8.8.8"), "IPv6 loopback private, public IP not");

console.log("2. Probing");
const fakeFetch = (live) => async (url) => {
  if (live.includes(url)) return { ok: true, json: async () => ({ status: "ok" }) };
  return { ok: false, status: 404, json: async () => ({}) };
};
(async () => {
  let res = await resolveServer("frame.yon.studio", { fetchImpl: fakeFetch(["https://frame.yon.studio/api/health"]) });
  check(res.ok && res.baseUrl === "https://frame.yon.studio/api", "the prod layout resolves to <origin>/api");
  res = await resolveServer("http://localhost:8000", { fetchImpl: fakeFetch(["http://localhost:8000/health"]) });
  check(res.ok && res.baseUrl === "http://localhost:8000", "a dev API without the prefix resolves to the origin");
  res = await resolveServer("frame.yon.studoi", { fetchImpl: fakeFetch([]) });
  check(!res.ok && /Couldn't reach a FreeFrame server/.test(res.error), "a typo says so before any password is sent");
  res = await resolveServer("example.com", {
    fetchImpl: async () => ({ ok: true, json: async () => { throw new Error("html"); } }),
  });
  check(!res.ok, "a site that answers but isn't FreeFrame is not accepted");
  res = await resolveServer("frame.yon.studio", { fetchImpl: async () => { throw new TypeError("fetch failed"); } });
  check(!res.ok, "offline gives an error, not a throw");

  console.log(fail === 0 ? "\nAll checks passed." : `\n${fail} check(s) FAILED.`);
  process.exit(fail === 0 ? 0 : 1);
})();
