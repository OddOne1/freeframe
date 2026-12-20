/**
 * Plain-language text for an HTTP error the FreeFrame API did not explain.
 *
 * The API's own errors carry a JSON `detail`, and that is shown as sent.
 * Many error answers never come from the API, though: Cloudflare's 52x
 * pages when the tunnel can't reach the server, a proxy's 502 while the
 * container restarts, a 504 from a timeout. Their bodies are HTML, and the
 * old fallback was `response.statusText`, which is blank over HTTP/2 and
 * meaningless otherwise ("530 <none>" in the Mac app). This turns the
 * status into a sentence instead.
 *
 * Keep the wording in step with apps/desktop/src/main/http-errors.js.
 */

export const SERVER_UNREACHABLE =
  "Couldn't reach the FreeFrame server. It may be down or updating. Try again in a few minutes."

export const NETWORK_UNREACHABLE =
  "Couldn't reach the server. Check your internet connection and try again."

export function friendlyHttpError(status: number): string {
  // Gateway and Cloudflare errors: something in front of FreeFrame
  // answered because FreeFrame itself didn't.
  if (status === 502 || status === 503 || status === 504 || (status >= 520 && status <= 530)) {
    return SERVER_UNREACHABLE
  }
  if (status >= 500) {
    return 'The FreeFrame server ran into a problem. Try again in a moment, and tell your admin if it keeps happening.'
  }
  if (status === 429) return 'The server is busy with too many requests. Wait a moment and try again.'
  if (status === 413) return "That's too large for the server to accept."
  if (status === 408) return 'The server took too long to answer. Try again in a moment.'
  if (status === 404) return "That couldn't be found. It may have been moved or deleted."
  if (status === 403) return "You don't have permission to do that."
  if (status === 401) return "You're not signed in, or your session ended. Sign in again to continue."
  if (status >= 400) return `The server turned that request down (error ${status}).`
  return `Unexpected answer from the server (error ${status || 'unknown'}).`
}
