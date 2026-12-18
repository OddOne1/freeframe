// App-wide security and stability guards that don't belong to any one
// feature. Every BrowserWindow already runs sandboxed with a narrow
// preload; this covers what per-window settings can't:
//
//   * where a window may navigate or pop up to,
//   * which URLs are allowed out to the OS's default handler,
//   * which browser permissions a page may get (camera, location, …),
//   * what happens when the main process hits an error nobody caught,
//   * a second copy of the app being launched.

const fs = require("node:fs");
const path = require("node:path");
const { app, shell, session } = require("electron");

// ── External links ───────────────────────────────────────────────────────
//
// shell.openExternal hands a URL to macOS, which opens whatever app has
// claimed its scheme. A page that can choose that URL could otherwise
// launch `file:///Applications/Something.app` or any custom-scheme handler
// installed on the Mac. Only the web and mail are let through.
const EXTERNAL_SCHEMES = new Set(["https:", "http:", "mailto:"]);

function isSafeExternalUrl(url) {
  try {
    return EXTERNAL_SCHEMES.has(new URL(url).protocol);
  } catch {
    return false;
  }
}

function openExternalSafe(url) {
  if (!isSafeExternalUrl(url)) return false;
  shell.openExternal(url).catch(() => {});
  return true;
}

// ── Navigation guards for every webContents ──────────────────────────────
//
// The app's own windows are local files. None of them has any business
// navigating anywhere else (a stray link or a dropped file would replace
// the whole UI, with no back button), opening popups, or hosting a
// <webview>. The embedded FreeFrame view sets its own, looser handlers in
// webview.js AFTER this runs, which replace the defaults installed here.
function installWebContentsGuards() {
  app.on("web-contents-created", (_event, contents) => {
    contents.setWindowOpenHandler(({ url }) => {
      openExternalSafe(url);
      return { action: "deny" };
    });
    contents.on("will-navigate", (event, url) => {
      const current = contents.getURL();
      if (current.startsWith("file://") && !url.startsWith("file://")) {
        event.preventDefault();
        openExternalSafe(url);
      }
    });
    contents.on("will-attach-webview", (event) => event.preventDefault());
  });
}

// ── Permissions ──────────────────────────────────────────────────────────
//
// Electron grants every permission request by default. Nothing in this app
// needs the camera, microphone, location, MIDI or USB, so those are denied.
// The embedded web app copies share links to the clipboard and can show
// notifications, so those two are allowed — for the FreeFrame origin only.
const WEB_ALLOWED = new Set(["clipboard-sanitized-write", "clipboard-read", "notifications", "fullscreen"]);

function installPermissionHandlers(getWebOrigin) {
  const ses = session.defaultSession;
  const allowed = (permission, requestingUrl) => {
    if (!WEB_ALLOWED.has(permission)) return false;
    let origin = null;
    try { origin = new URL(requestingUrl).origin; } catch { return false; }
    return origin === getWebOrigin();
  };
  ses.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(allowed(permission, (details && details.requestingUrl) || contents.getURL()));
  });
  ses.setPermissionCheckHandler((_contents, permission, requestingOrigin) =>
    allowed(permission, requestingOrigin));
}

// ── Crash logging ────────────────────────────────────────────────────────
//
// An error nobody caught in the main process used to pop Electron's raw
// stack-trace dialog and, for an exception, leave the app in whatever state
// it was in. Both now go to <userData>/logs/main-errors.log, which
// "Open logs folder" already reveals. The process keeps running: a copy in
// flight is worth more than a clean crash, and the job journal already
// covers the case where it really does go down.
function installCrashLogging(logDir) {
  const write = (kind, err) => {
    try {
      const dir = logDir();
      fs.mkdirSync(dir, { recursive: true });
      const line = `[${new Date().toISOString()}] ${kind}: ${(err && err.stack) || String(err)}\n`;
      fs.appendFileSync(path.join(dir, "main-errors.log"), line);
    } catch { /* logging must never be the thing that crashes */ }
    console.error(kind, err);
  };
  process.on("uncaughtException", (err) => write("uncaughtException", err));
  process.on("unhandledRejection", (reason) => write("unhandledRejection", reason));
  return write;
}

// ── Single instance ──────────────────────────────────────────────────────
//
// Two copies of the app would run two job queues against one journal, two
// /Volumes watchers and two writers of every settings file. Double-clicking
// the Dock icon or the Desktop alias while the app is already open now
// just brings the existing window forward.
function ensureSingleInstance(onSecondLaunch) {
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return false;
  }
  app.on("second-instance", onSecondLaunch);
  return true;
}

module.exports = {
  isSafeExternalUrl,
  openExternalSafe,
  installWebContentsGuards,
  installPermissionHandlers,
  installCrashLogging,
  ensureSingleInstance,
};
