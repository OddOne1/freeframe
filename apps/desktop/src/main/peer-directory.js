/**
 * Presence + signaling client for direct machine transfers.
 *
 * Talks to the FreeFrame server's /peers endpoints: announces this machine
 * every HEARTBEAT_MS, keeps the list of colleagues' online machines fresh,
 * and long-polls this device's signaling inbox. It never carries file bytes
 * — see peer-transfer.js for the channel itself.
 *
 * Every outgoing signal is signed by the device key (peer-identity.js), and
 * every incoming one is checked twice before anything acts on it:
 *   1. the server-stamped sender (`from_device`) must equal the device the
 *      payload claims to be from, and must be addressed to us;
 *   2. the signature must verify against that device's public key, whose
 *      hash IS its device id — so the key can't be swapped under the id.
 * Stale (> MAX_SKEW_MS) messages are dropped, which bounds replay.
 *
 * No `electron` import: `api` is injected (freeframe.apiRequest in the app,
 * an in-memory fake in tests).
 */

const { EventEmitter } = require("node:events");
const { verifySignal, deviceIdFor } = require("./peer-identity");

const HEARTBEAT_MS = 20_000;
const PEERS_REFRESH_MS = 15_000;
const POLL_WAIT_S = 25;
const MAX_SKEW_MS = 5 * 60_000;
const BACKOFF_MAX_MS = 60_000;

class PeerDirectory extends EventEmitter {
  /**
   * @param {object} o
   * @param {(method: string, endpoint: string, body?: any) => Promise<any>} o.api
   * @param {object} o.identity     from loadOrCreateIdentity
   * @param {() => string} o.userId
   * @param {() => string} o.deviceName
   * @param {string} [o.appVersion]
   * @param {() => boolean} [o.relayCapable]
   */
  constructor({ api, identity, userId, deviceName, appVersion = "", relayCapable = () => false, sharedFolders = () => 0 }) {
    super();
    this.api = api;
    this.identity = identity;
    this.userId = userId;
    this.deviceName = deviceName;
    this.appVersion = appVersion;
    this.relayCapable = relayCapable;
    this.sharedFolders = sharedFolders;
    this.peers = new Map();
    this.running = false;
    this.config = null;
    this.timers = [];
    this.lastError = null;
  }

  async start() {
    if (this.running) return;
    this.config = await this.api("GET", "/peers/config");
    if (!this.config || !this.config.enabled) {
      this.emit("status", { enabled: false, reason: "Machine transfers are turned off on this server." });
      return;
    }
    this.running = true;
    await this.announce().catch((e) => this.fail(e));
    await this.refreshPeers().catch((e) => this.fail(e));
    this.timers.push(setInterval(() => this.announce().catch((e) => this.fail(e)), HEARTBEAT_MS));
    this.timers.push(setInterval(() => this.refreshPeers().catch((e) => this.fail(e)), PEERS_REFRESH_MS));
    this.pollLoop();
    this.emit("status", { enabled: true, relayAvailable: Boolean(this.config.relay_available) });
  }

  async stop({ withdraw = true } = {}) {
    const wasRunning = this.running;
    this.running = false;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.peers.clear();
    this.emit("peers", []);
    if (wasRunning && withdraw) {
      await this.api("POST", "/peers/presence/withdraw", { device_id: this.identity.deviceId }).catch(() => {});
    }
  }

  fail(err) {
    this.lastError = err && err.message ? err.message : String(err);
    this.emit("error", err);
  }

  async iceConfig() {
    // Re-fetched per connection: TURN credentials are minted per request.
    return this.api("GET", "/peers/config");
  }

  async announce() {
    if (!this.running) return;
    const ts = Math.floor(Date.now() / 1000);
    await this.api("POST", "/peers/presence", {
      device_id: this.identity.deviceId,
      public_key: this.identity.publicKey,
      device_name: this.deviceName(),
      app_version: this.appVersion,
      relay_capable: Boolean(this.relayCapable()),
      shared_folders: Math.max(0, Math.min(1000, Number(this.sharedFolders()) || 0)),
      ts,
      signature: this.identity.signPresence(this.userId(), ts),
    });
  }

  async refreshPeers() {
    if (!this.running) return;
    const list = await this.api("GET", "/peers");
    const next = new Map();
    for (const p of list || []) {
      if (p.device_id === this.identity.deviceId) continue;
      // Don't take the server's word that id and key belong together.
      if (deviceIdFor(Buffer.from(p.public_key, "base64url")) !== p.device_id) continue;
      next.set(p.device_id, {
        ...p,
        verified: this.identity.trust.isVerified(p.device_id, p.public_key),
        safetyCode: this.identity.safetyCodeWith(p.public_key),
      });
    }
    this.peers = next;
    this.emit("peers", this.list());
  }

  list() {
    return Array.from(this.peers.values());
  }

  get(deviceId) {
    return this.peers.get(deviceId) || null;
  }

  async pollLoop() {
    let backoff = 1000;
    while (this.running) {
      try {
        const res = await this.api(
          "GET",
          `/peers/signals?device_id=${encodeURIComponent(this.identity.deviceId)}&wait=${POLL_WAIT_S}`,
        );
        backoff = 1000;
        for (const env of (res && res.messages) || []) this.handleEnvelope(env);
      } catch (e) {
        if (!this.running) break;
        // 404 = our presence lapsed (sleep, network blip). Re-announce, then
        // resume, rather than hammering the inbox.
        if (e && e.status === 404) await this.announce().catch(() => {});
        this.fail(e);
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
      }
    }
  }

  /** Public for tests. */
  handleEnvelope(env) {
    const msg = env && env.payload;
    if (!msg || typeof msg !== "object") return;
    if (msg.from !== env.from_device || msg.to !== this.identity.deviceId) return;
    if (typeof msg.ts !== "number" || Math.abs(Date.now() - msg.ts) > MAX_SKEW_MS) return;
    const peer = this.peers.get(env.from_device);
    const publicKey = (peer && peer.public_key) || msg.pk;
    if (!publicKey || deviceIdFor(Buffer.from(publicKey, "base64url")) !== env.from_device) return;
    if (!verifySignal(msg, publicKey)) return;
    this.emit("signal", msg, { deviceId: env.from_device, userId: env.from_user, publicKey });
  }

  async send(toDevice, fields) {
    const msg = this.identity.signSignal({
      v: 1,
      from: this.identity.deviceId,
      to: toDevice,
      ts: Date.now(),
      // Carried so a receiver that hasn't refreshed its list yet can still
      // verify; it is only accepted when it hashes to the stamped sender id.
      pk: this.identity.publicKey,
      ...fields,
    });
    await this.api("POST", "/peers/signal", {
      from_device: this.identity.deviceId,
      to_device: toDevice,
      payload: msg,
    });
  }
}

module.exports = { PeerDirectory, HEARTBEAT_MS, MAX_SKEW_MS };
