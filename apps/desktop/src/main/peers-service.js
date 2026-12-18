/**
 * Electron glue for direct machine-to-machine transfers.
 *
 * Owns the lifecycle (start when signed in and visible, stop on sign-out),
 * the native dialogs, and the IPC surface. The protocol lives in
 * peer-identity / peer-directory / peer-transfer, which have no electron
 * import and are tested under plain node.
 *
 * What the renderer can and cannot do, on purpose:
 *   - it never supplies a filesystem path. "Send" opens a native picker
 *     here, and "Accept" opens a native folder picker here, so a
 *     compromised renderer can't aim a transfer at ~/.ssh;
 *   - it never sees a key or the TURN credential.
 */

const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { app, dialog, ipcMain, safeStorage, Notification, BrowserWindow } = require("electron");

const { loadOrCreateIdentity } = require("./peer-identity");
const { PeerDirectory } = require("./peer-directory");
const { PeerTransfers } = require("./peer-transfer");
const { getHasherFactory } = require("./hashers");

let ndc = null;
function loadNdc() {
  if (ndc) return ndc;
  // Required lazily: a native module that fails to load (wrong arch in a
  // dev checkout, say) must disable this one feature, not the whole app.
  ndc = require("node-datachannel");
  return ndc;
}

function computerName() {
  return new Promise((resolve) => {
    if (process.platform !== "darwin") return resolve(os.hostname().replace(/\.local$/, ""));
    execFile("scutil", ["--get", "ComputerName"], { timeout: 2000 }, (err, stdout) => {
      resolve(!err && stdout.trim() ? stdout.trim() : os.hostname().replace(/\.local$/, ""));
    });
  });
}

function createPeersService({ freeframe, settings, broadcast, getMainWindow }) {
  let identity = null;
  let directory = null;
  let transfers = null;
  let deviceName = os.hostname();
  let current = { enabled: false, reason: "Sign in to FreeFrame to see your colleagues' machines." };
  let settingsCache = null;
  let syncing = Promise.resolve();

  async function ensureIdentity() {
    if (identity) return identity;
    const canEncrypt = (() => {
      try {
        return safeStorage.isEncryptionAvailable();
      } catch {
        return false;
      }
    })();
    identity = await loadOrCreateIdentity({
      dir: path.join(app.getPath("userData"), "peers"),
      encrypt: canEncrypt ? (s) => safeStorage.encryptString(s) : null,
      decrypt: canEncrypt ? (b) => Buffer.from(safeStorage.decryptString(b)) : null,
    });
    return identity;
  }

  function snapshot() {
    return {
      ...current,
      deviceId: identity ? identity.deviceId : null,
      deviceName,
      allowRelay: Boolean(settingsCache && settingsCache.peerAllowRelay),
      peers: directory ? directory.list() : [],
      transfers: transfers ? transfers.list() : [],
    };
  }

  function push() {
    broadcast("peers:changed", snapshot());
  }

  async function stop(reason) {
    if (transfers) {
      transfers.dispose();
      transfers.removeAllListeners();
      transfers = null;
    }
    if (directory) {
      const d = directory;
      directory = null;
      d.removeAllListeners();
      await d.stop().catch(() => {});
    }
    current = { enabled: false, reason };
    push();
  }

  async function start() {
    const st = freeframe.status();
    await ensureIdentity();
    deviceName = await computerName();
    try {
      loadNdc();
    } catch (e) {
      current = { enabled: false, reason: `Direct transfers aren't available in this build (${e.message}).` };
      return push();
    }
    const d = new PeerDirectory({
      api: (m, ep, body) => freeframe.apiRequest(m, ep, body),
      identity,
      userId: () => (freeframe.status().user || {}).id,
      deviceName: () => deviceName,
      appVersion: app.getVersion(),
      relayCapable: () => Boolean(settingsCache && settingsCache.peerAllowRelay),
    });
    d.on("peers", push);
    d.on("status", (s) => {
      current = s.enabled
        ? { enabled: true, relayAvailable: s.relayAvailable, user: st.user ? st.user.email : null }
        : { enabled: false, reason: s.reason };
      push();
    });
    d.on("error", () => {});
    const t = new PeerTransfers({
      directory: d,
      ndc: loadNdc(),
      hasherFactory: () => getHasherFactory("xxhash64"),
      allowRelay: () => Boolean(settingsCache && settingsCache.peerAllowRelay),
    });
    t.on("transfer", push);
    t.on("warning", () => {});
    t.on("incoming", (view) => {
      push();
      broadcast("peers:incoming", view);
      const win = getMainWindow();
      if (Notification.isSupported() && (!win || !win.isFocused())) {
        const n = new Notification({
          title: `${view.peer.userName} wants to send you files`,
          body: `${view.fileCount} file${view.fileCount === 1 ? "" : "s"} from ${view.peer.deviceName}`,
        });
        n.on("click", () => {
          if (win && !win.isDestroyed()) {
            win.show();
            win.focus();
          }
        });
        n.show();
      }
      if (process.platform === "darwin" && app.dock) app.dock.bounce("informational");
    });
    directory = d;
    transfers = t;
    try {
      await d.start();
    } catch (e) {
      current = { enabled: false, reason: e.status === 404 ? "This FreeFrame server doesn't support machine transfers yet." : `Couldn't reach FreeFrame: ${e.message}` };
      await stop(current.reason);
    }
    push();
  }

  /** Bring the running state in line with sign-in + the visibility switch. */
  function sync() {
    syncing = syncing.then(async () => {
      settingsCache = await settings.readSettings();
      const st = freeframe.status();
      const want = st.loggedIn && st.user && settingsCache.peerVisible !== false;
      if (!want) {
        const reason = !st.loggedIn
          ? "Sign in to FreeFrame to see your colleagues' machines."
          : "This Mac is hidden from colleagues. Turn on \"Visible to colleagues\" in Settings.";
        if (directory || current.enabled || current.reason !== reason) await stop(reason);
        return;
      }
      if (!directory) await start();
      else push();
    }).catch(() => {});
    return syncing;
  }

  function senderWindow(e) {
    return BrowserWindow.fromWebContents(e.sender) || getMainWindow() || undefined;
  }

  ipcMain.handle("peers:status", async () => snapshot());

  ipcMain.handle("peers:send", async (e, { deviceId } = {}) => {
    if (!transfers || typeof deviceId !== "string") return { ok: false, error: "Machine transfers aren't running." };
    const peer = directory.get(deviceId);
    if (!peer) return { ok: false, error: "That machine is no longer online." };
    const res = await dialog.showOpenDialog(senderWindow(e), {
      title: `Send to ${peer.user_name} — ${peer.device_name}`,
      buttonLabel: "Send",
      properties: ["openFile", "openDirectory", "multiSelections"],
    });
    if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
    try {
      return { ok: true, transfer: await transfers.send(deviceId, res.filePaths) };
    } catch (err) {
      return { ok: false, error: String(err.message || err) };
    }
  });

  ipcMain.handle("peers:respond", async (e, { sid, accept } = {}) => {
    if (!transfers || typeof sid !== "string") return { ok: false, error: "Machine transfers aren't running." };
    try {
      if (!accept) return { ok: true, transfer: await transfers.respond(sid, { accept: false }) };
      const res = await dialog.showOpenDialog(senderWindow(e), {
        title: "Choose where to save the incoming files",
        buttonLabel: "Receive here",
        defaultPath: (settingsCache && settingsCache.peerReceiveDir) || app.getPath("downloads"),
        properties: ["openDirectory", "createDirectory"],
      });
      if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
      const destDir = res.filePaths[0];
      await settings.writeSettings({ peerReceiveDir: destDir });
      settingsCache = await settings.readSettings();
      return { ok: true, transfer: await transfers.respond(sid, { accept: true, destDir }) };
    } catch (err) {
      return { ok: false, error: String(err.message || err) };
    }
  });

  ipcMain.handle("peers:cancel", async (_e, { sid } = {}) => {
    if (transfers && typeof sid === "string") transfers.cancel(sid);
    return { ok: true };
  });

  ipcMain.handle("peers:verify", async (_e, { deviceId, verified } = {}) => {
    if (!directory || typeof deviceId !== "string") return { ok: false };
    const peer = directory.get(deviceId);
    if (verified) {
      if (!peer) return { ok: false, error: "That machine is no longer online." };
      await identity.trust.verify(deviceId, {
        publicKey: peer.public_key,
        deviceName: peer.device_name,
        userName: peer.user_name,
        userEmail: peer.user_email,
      });
    } else {
      await identity.trust.forget(deviceId);
    }
    await directory.refreshPeers().catch(() => {});
    push();
    return { ok: true };
  });

  ipcMain.handle("peers:reveal", async (_e, { sid } = {}) => {
    const t = transfers && transfers.list().find((x) => x.sid === sid);
    if (t && t.destDir) require("electron").shell.openPath(t.destDir);
    return { ok: true };
  });

  return {
    sync,
    snapshot,
    async shutdown() {
      await stop("Quitting.");
    },
    hasActiveTransfers() {
      return Boolean(transfers && transfers.list().some((t) => t.state === "transferring"));
    },
  };
}

module.exports = { createPeersService };
