// Turning what someone types into the Server field into an API base URL.
//
// Two problems this exists for:
//
// 1. SECURITY. The field used to be taken verbatim, so `http://` to any
//    host sent the account password and then the bearer tokens in clear
//    text. Plain http is now refused unless the host is this machine or a
//    private-network address (a dev stack, an on-prem box on the LAN),
//    where there is no public path for the traffic to cross.
//
// 2. USABILITY. People type what they see in their browser's address bar:
//    `frame.yon.studio`, or `https://frame.yon.studio`. The API lives at
//    `<origin>/api` behind Traefik (docker-compose.prod.yml strips the
//    prefix), so those used to fail with an unhelpful 404 from the web app.
//    A bare origin is now probed: `<origin>/api/health` first, then
//    `<origin>/health` (a dev API on :8000 has no prefix). An explicit path
//    is taken as-is but still checked, so a typo fails with "couldn't
//    reach a FreeFrame server" instead of a confusing login error.
//
// No `electron` import, so it can be tested under plain node.

const DEFAULT_SERVER = "https://frame.yon.studio/api";
const PROBE_TIMEOUT_MS = 8000;

function isPrivateHost(hostname) {
  const h = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local")) return true;
  if (h === "::1") return true;
  if (/^fe80:/i.test(h) || /^f[cd][0-9a-f]{2}:/i.test(h)) return true;
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)
    || (a === 169 && b === 254);
}

/**
 * Parse and police the typed value. Returns `{ ok, candidates, error }`,
 * where `candidates` are API base URLs to try in order. Pure: no network.
 */
function parseServerInput(input) {
  let raw = String(input == null ? "" : input).trim();
  if (!raw) raw = DEFAULT_SERVER;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`;

  let url;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: "That doesn't look like a server address. Try something like frame.yon.studio." };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { ok: false, error: "The server address has to start with https://." };
  }
  if (url.username || url.password) {
    return { ok: false, error: "Leave the user name and password out of the server address." };
  }
  if (url.protocol === "http:" && !isPrivateHost(url.hostname)) {
    return {
      ok: false,
      error: "This server isn't using https, so your password would be sent unencrypted. "
        + "Use the https:// address instead.",
    };
  }

  const origin = url.origin;
  const pathPart = url.pathname.replace(/\/+$/, "");
  const candidates = pathPart ? [`${origin}${pathPart}`] : [`${origin}/api`, origin];
  return { ok: true, candidates };
}

async function looksLikeFreeFrame(base, fetchImpl) {
  try {
    const res = await fetchImpl(`${base}/health`, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!res.ok) return false;
    const body = await res.json().catch(() => null);
    return Boolean(body && body.status === "ok");
  } catch {
    return false;
  }
}

/**
 * Resolve the typed value to a working API base URL, probing candidates.
 * `fetchImpl` is injectable for tests.
 */
async function resolveServer(input, { fetchImpl = fetch } = {}) {
  const parsed = parseServerInput(input);
  if (!parsed.ok) return parsed;
  for (const base of parsed.candidates) {
    if (await looksLikeFreeFrame(base, fetchImpl)) return { ok: true, baseUrl: base };
  }
  const shown = parsed.candidates[0].replace(/\/api$/, "");
  return {
    ok: false,
    error: `Couldn't reach a FreeFrame server at ${shown}. Check the address and your internet connection.`,
  };
}

module.exports = { DEFAULT_SERVER, parseServerInput, resolveServer, isPrivateHost };
