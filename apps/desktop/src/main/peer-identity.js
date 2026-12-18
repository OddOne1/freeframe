/**
 * This machine's identity for direct machine-to-machine transfers.
 *
 * Every install gets an Ed25519 key pair. The private key never leaves this
 * file except encrypted by the OS keychain (`safeStorage`, injected so this
 * module has no `electron` import and runs under plain node in tests). If
 * encryption is unavailable the key is kept in memory only: a fresh identity
 * per launch is a nuisance (colleagues re-verify), plaintext key on disk is
 * a vulnerability, and this app already makes that same call for the
 * FreeFrame session token.
 *
 * Why it matters: the FreeFrame server introduces two machines and carries
 * their WebRTC handshake. Every handshake message is signed with this key,
 * and the handshake carries the DTLS certificate fingerprint that the data
 * channel is then pinned to — so a compromised server can drop messages, but
 * it cannot insert itself into the encrypted channel without also forging
 * this signature.
 *
 * The device id is derived from the key (`base64url(sha256(pub))[:22]`), the
 * same rule the server enforces, so an id can never be claimed without the
 * key behind it. What a malicious server COULD still do is introduce its own
 * device under a colleague's name — the safety code exists for exactly that,
 * and verifying it once pins that colleague's device id in `trust.json`.
 */

const crypto = require("node:crypto");
const fsp = require("node:fs/promises");
const path = require("node:path");

const SIGNAL_DOMAIN = "ff-signal-v1";
const PRESENCE_DOMAIN = "ff-presence-v1";

function b64u(buf) {
  return Buffer.from(buf).toString("base64url");
}

function deviceIdFor(rawPublicKey) {
  return b64u(crypto.createHash("sha256").update(rawPublicKey).digest()).slice(0, 22);
}

// Ed25519 raw <-> KeyObject. Node has no "raw" import for Ed25519, so wrap
// the 32 bytes in the fixed SPKI/PKCS8 prefixes.
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function publicKeyFromRaw(raw) {
  return crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: "der", type: "spki" });
}

function rawFromPublicKey(keyObj) {
  return keyObj.export({ format: "der", type: "spki" }).subarray(SPKI_PREFIX.length);
}

function privateKeyFromSeed(seed) {
  return crypto.createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: "der", type: "pkcs8" });
}

function seedFromPrivateKey(keyObj) {
  return keyObj.export({ format: "der", type: "pkcs8" }).subarray(PKCS8_PREFIX.length);
}

/** Canonical JSON: sorted keys, no whitespace. Signer and verifier must
 * produce byte-identical input or every signature fails. */
function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
}

function signalBytes(msg) {
  const { sig, ...rest } = msg;
  return Buffer.from(`${SIGNAL_DOMAIN}\n${canonical(rest)}`);
}

function verifySignal(msg, publicKeyB64u) {
  if (!msg || typeof msg.sig !== "string") return false;
  try {
    const raw = Buffer.from(publicKeyB64u, "base64url");
    if (raw.length !== 32) return false;
    return crypto.verify(null, signalBytes(msg), publicKeyFromRaw(raw), Buffer.from(msg.sig, "base64url"));
  } catch {
    return false;
  }
}

/**
 * The code two people read to each other to rule out a server-in-the-middle.
 *
 * 20 digits (≈66 bits) in four groups. Shorter is friendlier, but both
 * public keys are published in advance, so an attacker who controls the
 * server can grind keys offline until the codes collide — at 6 digits that
 * is seconds of work, at 20 it is out of reach. Order-independent, so both
 * machines show the same code.
 */
function safetyCode(pubA, pubB) {
  const [a, b] = [Buffer.from(pubA, "base64url"), Buffer.from(pubB, "base64url")].sort(Buffer.compare);
  const h = crypto.createHash("sha256").update("ff-safety-v1").update(a).update(b).digest();
  let n = h.readBigUInt64BE(0) % 10n ** 10n;
  let m = h.readBigUInt64BE(8) % 10n ** 10n;
  const digits = n.toString().padStart(10, "0") + m.toString().padStart(10, "0");
  return digits.match(/.{5}/g).join(" ");
}

class TrustStore {
  constructor(file) {
    this.file = file;
    this.entries = {};
  }

  async load() {
    try {
      const parsed = JSON.parse(await fsp.readFile(this.file, "utf8"));
      if (parsed && typeof parsed === "object") this.entries = parsed;
    } catch {
      this.entries = {};
    }
    return this;
  }

  async save() {
    await fsp.mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(this.entries, null, 2), { mode: 0o600 });
    await fsp.rename(tmp, this.file);
  }

  isVerified(deviceId, publicKey) {
    const e = this.entries[deviceId];
    return Boolean(e && e.publicKey === publicKey && deviceIdFor(Buffer.from(publicKey, "base64url")) === deviceId);
  }

  async verify(deviceId, { publicKey, deviceName, userName, userEmail }) {
    if (deviceIdFor(Buffer.from(publicKey, "base64url")) !== deviceId) {
      throw new Error("Device id does not match its key");
    }
    this.entries[deviceId] = { publicKey, deviceName, userName, userEmail, verifiedAt: new Date().toISOString() };
    await this.save();
  }

  async forget(deviceId) {
    delete this.entries[deviceId];
    await this.save();
  }
}

/**
 * @param {object} opts
 * @param {string} opts.dir           where identity.bin / trust.json live
 * @param {(buf: Buffer) => Buffer} [opts.encrypt]  safeStorage.encryptString-alike
 * @param {(buf: Buffer) => Buffer} [opts.decrypt]
 */
async function loadOrCreateIdentity({ dir, encrypt, decrypt }) {
  const file = path.join(dir, "identity.bin");
  let seed = null;
  let persisted = false;
  if (encrypt && decrypt) {
    try {
      const blob = await fsp.readFile(file);
      const decoded = Buffer.from(decrypt(blob).toString(), "base64");
      if (decoded.length === 32) {
        seed = decoded;
        persisted = true;
      }
    } catch {
      seed = null;
    }
  }
  if (!seed) {
    const { privateKey } = crypto.generateKeyPairSync("ed25519");
    seed = seedFromPrivateKey(privateKey);
    if (encrypt) {
      try {
        await fsp.mkdir(dir, { recursive: true });
        await fsp.writeFile(file, encrypt(seed.toString("base64")), { mode: 0o600 });
        persisted = true;
      } catch {
        persisted = false;
      }
    }
  }
  const privateKey = privateKeyFromSeed(seed);
  const publicRaw = rawFromPublicKey(crypto.createPublicKey(privateKey));
  const publicKey = b64u(publicRaw);
  const deviceId = deviceIdFor(publicRaw);
  const trust = await new TrustStore(path.join(dir, "trust.json")).load();

  return {
    deviceId,
    publicKey,
    persisted,
    trust,
    sign(bytes) {
      return b64u(crypto.sign(null, Buffer.from(bytes), privateKey));
    },
    signPresence(userId, ts) {
      return this.sign(`${PRESENCE_DOMAIN}\n${userId}\n${deviceId}\n${ts}`);
    },
    signSignal(msg) {
      return { ...msg, sig: this.sign(signalBytes(msg)) };
    },
    safetyCodeWith(otherPublicKey) {
      return safetyCode(publicKey, otherPublicKey);
    },
  };
}

module.exports = {
  loadOrCreateIdentity,
  deviceIdFor,
  verifySignal,
  safetyCode,
  canonical,
  TrustStore,
};
