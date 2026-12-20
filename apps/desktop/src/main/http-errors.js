// Plain-language text for an HTTP error the FreeFrame server did not explain.
//
// When the API answers an error it sends JSON with a `detail`, and that
// message is shown as it is. But plenty of error answers never come from
// the API: Cloudflare's 52x pages when the tunnel can't reach the box, a
// Traefik 502 while the container restarts, an nginx 504. Those bodies are
// HTML, so the old fallback showed `${status} ${statusText}`, which is how
// people saw "530 <none>" on the sign-in screen. This turns the status into
// a sentence instead.
//
// No `electron` import, so it can be tested under plain node.
// Keep the wording in step with apps/web/lib/http-errors.ts.

const UNREACHABLE =
  "Couldn't reach the FreeFrame server. It may be down or updating. Try again in a few minutes.";

function friendlyHttpError(status) {
  const n = Number(status);
  // Gateway and Cloudflare errors: something in front of FreeFrame
  // answered because FreeFrame itself didn't.
  if (n === 502 || n === 503 || n === 504 || (n >= 520 && n <= 530)) return UNREACHABLE;
  if (n >= 500) {
    return "The FreeFrame server ran into a problem. Try again in a moment, and tell your admin if it keeps happening.";
  }
  if (n === 429) return "The server is busy with too many requests. Wait a moment and try again.";
  if (n === 413) return "That's too large for the server to accept.";
  if (n === 408) return "The server took too long to answer. Try again in a moment.";
  if (n === 404) return "The server couldn't find that. Check the server address, or it may have been moved or deleted.";
  if (n === 403) return "You don't have permission to do that.";
  if (n === 401) return "You're not signed in, or your session ended. Sign in again to continue.";
  if (n >= 400) return `The server turned that request down (error ${n}).`;
  return `Unexpected answer from the server (error ${n || "unknown"}).`;
}

module.exports = { friendlyHttpError, UNREACHABLE };
