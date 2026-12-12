/**
 * In-memory anchat-device-key, with REAL P-256 keys (@noble/curves).
 *
 * The real module holds a non-extractable key in the Secure Enclave or the
 * Android Keystore and cannot load under Node. What a spec needs from it is
 * what the gateway needs: a stable public key per alias, and DER ECDSA
 * signatures over SHA-256 that actually verify against it — so a spec can
 * check that the device signature it hands the gateway is genuinely the
 * device's, not that some string was passed along.
 *
 * `__failDeletes` makes a refused delete reproducible (a locked device), as the
 * expo-secure-store stub does.
 *
 * The App Lock PIN's keys (pinHardware.ts) are a map of their own, as the native
 * module keeps them under their own prefix: a REAL P-256 key per alias whose
 * ECDH is the Secure Enclave's (`pinKeyAgree`: the X coordinate of sk·P), and a
 * random 32-byte key per alias whose HMAC-SHA256 is the Keystore's (`pinKeyMac`).
 * `__pinHolder` sets where the next key is "held" (a native module answers
 * PIN_HARDWARE_UNAVAILABLE instead of "software"; `__failPinCreate` does that),
 * `__pinCalls` records every call.
 */
const { createHmac, randomBytes } = require("node:crypto");
const { p256 } = require("@noble/curves/p256");
const { sha256 } = require("@noble/hashes/sha256");

const keys = new Map(); // alias -> private key bytes
let failDeletes = null;
// Attestation: what each call was handed, and a code to fail the next with.
const attestCalls = [];
let failAttest = null;
// A real chain for attestAndroidKey to hand back, or null for the
// fake one that only names the binding.
let androidChain = null;

const b64url = bytes => Buffer.from(bytes).toString("base64url");

function describe(priv) {
  const point = p256.getPublicKey(priv, false); // 0x04 ‖ X ‖ Y
  return {
    x: b64url(point.slice(1, 33)),
    y: b64url(point.slice(33, 65)),
    holder: "secure_enclave",
  };
}

const pinKeys = new Map(); // alias -> { ec: private key bytes, mac: 32 bytes }
const pinCalls = [];
let pinHolder = "secure_enclave";
let failPinCreate = null;
let failPinDeletes = null;
let failPinList = null;
const coded = (code, message) => Object.assign(new Error(message), { code });

// The history key (historyVault.ts): id -> base64 of 32 bytes, and a lock switch.
// While `__setLocked(true)`, a read or a store refuses HISTORY_LOCKED as the
// native module does; a delete still works (an erase can land locked).
// While `__setUnlockPending(true)` (the device unlocked, the Keystore not counting it
// yet), a read or a store refuses HISTORY_UNLOCK_PENDING as the Android module does.
//
// The screen (Android): `__screen(false)` / `__screen(true)` / `__userPresent()` deliver the
// broadcasts as the module's receiver answers them (`AnchatDeviceKeyModule.kt`): SCREEN_OFF is
// "deviceLocked" at once, SCREEN_ON is "deviceUnlocked" while the keyguard is not locked and
// "deviceLocked" while it is, USER_PRESENT is "deviceUnlocked". `__keyguard(locked)` is the
// keyguard locking at the end of its delay, which sends nothing. While the screen is off a read
// or a probe refuses HISTORY_LOCKED, as the module's `requireScreenOn` (asked before and after the
// Keystore's answer).
const historyKeys = new Map();
let deviceLocked = false;
let screenOff = false;
let readHold = null;
let unlockPending = false;
let probeFailure = null;
// "android" (the default) or "ios": iOS has no lag, so it never answers HISTORY_UNLOCK_PENDING.
let platform = "android";
// Android: the probe key is broken (a Keystore failure that is not the unlock state):
// "once" — made again, it answers; true — it fails even made again.
let probeKeyBroken = false;
const probeKey = { made: false, replaced: 0, deleted: 0 };
const lagging = () => unlockPending && platform === "android";
// Android: the Keystore stays locked on a device the keyguard calls unlocked (a wake inside the
// lock delay): reads, probes and stores refuse HISTORY_KEYSTORE_LOCKED until the credential sheet
// is confirmed and (`credential.opens`) that opens it.
let keystoreLocked = false;
const keystoreStuck = () => keystoreLocked && platform === "android";
const credential = { answer: "confirmed", opens: true, calls: 0, hold: null };
let readFailure = null;
let probeHold = null;
const historyCalls = { reads: 0, probes: 0 };
const lockListeners = { deviceLocked: new Set(), deviceUnlocked: new Set() };

module.exports = {
  __esModule: true,
  historyKeyStore: async (id, key) => {
    if (deviceLocked) throw coded("HISTORY_LOCKED", "stub: the device is locked");
    if (lagging()) throw coded("HISTORY_UNLOCK_PENDING", "stub: the Keystore lags the unlock");
    if (keystoreStuck()) throw coded("HISTORY_KEYSTORE_LOCKED", "stub: the Keystore stays locked");
    if (historyKeys.has(id)) throw coded("HISTORY_KEY_EXISTS", "stub: a history key is stored");
    // Bytes, as the module takes them: never a string of the key.
    if (!(key instanceof Uint8Array)) throw coded("HISTORY_KEY_INVALID", "stub: not bytes");
    if (key.length !== 32) throw coded("HISTORY_KEY_INVALID", "stub: not 32 bytes");
    historyKeys.set(id, Uint8Array.from(key));
  },
  historyKeyRead: async id => {
    historyCalls.reads += 1;
    if (screenOff) throw coded("HISTORY_LOCKED", "stub: the screen is off");
    // Held after the module's checks: the answer lands later, whatever happened meanwhile.
    if (readHold) await readHold;
    // Asked again once the Keystore answered, as the module does: a screen that went off during
    // the read gets nothing.
    if (screenOff) throw coded("HISTORY_LOCKED", "stub: the screen went off during the read");
    if (deviceLocked) throw coded("HISTORY_LOCKED", "stub: the device is locked");
    if (lagging()) throw coded("HISTORY_UNLOCK_PENDING", "stub: the Keystore lags the unlock");
    if (keystoreStuck()) throw coded("HISTORY_KEYSTORE_LOCKED", "stub: the Keystore stays locked");
    if (readFailure) throw coded(readFailure, `stub: ${readFailure}`);
    // A fresh copy each read, as the bridge hands over: the caller zeroes its own.
    return historyKeys.has(id) ? Uint8Array.from(historyKeys.get(id)) : null;
  },
  historyKeyDelete: async id => {
    historyKeys.delete(id);
  },
  historyKeyProbe: async id => {
    historyCalls.probes += 1;
    if (probeHold) await probeHold;
    if (screenOff) throw coded("HISTORY_LOCKED", "stub: the screen is off");
    if (deviceLocked) throw coded("HISTORY_LOCKED", "stub: the device is locked");
    if (lagging()) throw coded("HISTORY_UNLOCK_PENDING", "stub: the Keystore lags the unlock");
    if (keystoreStuck()) throw coded("HISTORY_KEYSTORE_LOCKED", "stub: the Keystore stays locked");
    if (historyKeys.has(id)) {
      if (probeFailure) throw coded(probeFailure, `stub: ${probeFailure}`);
      return true;
    }
    // No key under `id`: the device answers (Android's probe key, iOS's protected data).
    // Never another root's key.
    if (platform === "android") {
      probeKey.made = true;
      if (probeKeyBroken) {
        // As the module: deleted, made again, asked once more.
        probeKey.replaced += 1;
        if (probeKeyBroken === "once") {
          probeKeyBroken = false;
          return true;
        }
        return null;
      }
    }
    return true;
  },
  deleteUnlockProbeKey: async () => {
    if (platform !== "android") return;
    probeKey.made = false;
    probeKey.deleted += 1;
  },
  historyKeyLevel: async () => "strongbox",
  isDeviceLocked: async () => deviceLocked,
  isDeviceSecure: async () => true,
  onDeviceLockChange: (onLocked, onUnlocked) => {
    lockListeners.deviceLocked.add(onLocked);
    lockListeners.deviceUnlocked.add(onUnlocked);
    return () => {
      lockListeners.deviceLocked.delete(onLocked);
      lockListeners.deviceUnlocked.delete(onUnlocked);
    };
  },
  /** Test-only: lock or unlock the "device", firing the listeners as the OS does. */
  __setLocked: locked => {
    deviceLocked = locked;
    for (const cb of lockListeners[locked ? "deviceLocked" : "deviceUnlocked"]) cb();
  },
  /** Test-only: the screen goes off (false) or on (true), its broadcast answered as the module does. */
  __screen: on => {
    screenOff = !on;
    const locked = !on || deviceLocked;
    for (const cb of [...lockListeners[locked ? "deviceLocked" : "deviceUnlocked"]]) cb();
  },
  /** Test-only: the keyguard locks (or not) by itself, at the end of its delay: no broadcast. */
  __keyguard: locked => {
    deviceLocked = locked;
  },
  /** Test-only: the user unlocks the keyguard (USER_PRESENT): "deviceUnlocked". */
  __userPresent: () => {
    deviceLocked = false;
    for (const cb of [...lockListeners.deviceUnlocked]) cb();
  },
  /** Test-only: hold every read (after its checks) until the returned release is called. */
  __holdHistoryReads: () => {
    let release;
    readHold = new Promise(r => (release = r));
    return () => {
      readHold = null;
      release();
    };
  },
  // Android's own credential sheet: answers `credential.answer` (held while `credential.hold`);
  // "confirmed" opens a stuck Keystore when `credential.opens`.
  confirmDeviceCredential: async (_title, _subtitle) => {
    if (platform !== "android") throw coded("CREDENTIAL_UNSUPPORTED", "stub: no sheet on iOS");
    credential.calls += 1;
    if (credential.hold) await credential.hold;
    if (credential.answer === "confirmed" && credential.opens) keystoreLocked = false;
    return credential.answer;
  },
  /** Test-only: the Keystore stays locked on an unlocked device (HISTORY_KEYSTORE_LOCKED), or not. */
  __keystoreLocked: on => {
    keystoreLocked = on;
  },
  /** Test-only: what the credential sheet answers, whether it opens the Keystore, how often asked. */
  __credential: (over = {}) => Object.assign(credential, over),
  /** Test-only: the Keystore lags the unlock (reads refused HISTORY_UNLOCK_PENDING), or caught up. */
  __setUnlockPending: pending => {
    unlockPending = pending;
  },
  /** Test-only: the probe refuses with this code (null: as the key's state says). */
  __failHistoryProbe: code => {
    probeFailure = code;
  },
  /** Test-only: behave as the Android module (default) or the iOS one. */
  __setPlatform: p => {
    platform = p;
  },
  /** Test-only: Android's probe key is broken: "once" (made again it answers) or for good (true). */
  __breakProbeKey: broken => {
    probeKeyBroken = broken;
  },
  /** Test-only: whether the probe key exists, how often it was replaced and deleted. */
  __probeKey: () => ({ ...probeKey }),
  /** Test-only: a read refuses with this code once the lock and the lag let it through. */
  __failHistoryRead: code => {
    readFailure = code;
  },
  /** Test-only: hold every probe until the returned release is called. */
  __holdHistoryProbes: () => {
    let release;
    probeHold = new Promise(r => (release = r));
    return () => {
      probeHold = null;
      release();
    };
  },
  /** Test-only: how many reads and probes reached the "module". */
  __historyCalls: () => ({ ...historyCalls }),
  /** Test-only: the stored history keys, and a reset between specs. */
  __historyKeys: () => historyKeys,
  __resetHistory: () => {
    historyKeys.clear();
    deviceLocked = false;
    screenOff = false;
    readHold = null;
    unlockPending = false;
    keystoreLocked = false;
    Object.assign(credential, { answer: "confirmed", opens: true, calls: 0, hold: null });
    probeFailure = null;
    platform = "android";
    probeKeyBroken = false;
    probeKey.made = false;
    probeKey.replaced = 0;
    probeKey.deleted = 0;
    readFailure = null;
    probeHold = null;
    historyCalls.reads = 0;
    historyCalls.probes = 0;
  },
  createPinKey: async alias => {
    pinCalls.push({ op: "create", alias });
    if (failPinCreate) throw coded(failPinCreate, `stub: ${failPinCreate}`);
    pinKeys.set(alias, { ec: p256.utils.randomPrivateKey(), mac: randomBytes(32) });
    return pinHolder;
  },
  pinKeyAgree: async (alias, point) => {
    pinCalls.push({ op: "agree", alias });
    const key = pinKeys.get(alias);
    if (!key) throw coded("PIN_KEY_MISSING", "no PIN key under this alias");
    const raw = Buffer.from(point, "base64");
    if (raw.length !== 65 || raw[0] !== 4)
      throw coded("PIN_POINT_INVALID", "not SEC1 uncompressed");
    // kSecKeyAlgorithmECDHKeyExchangeStandard: the X coordinate of sk·P.
    return Buffer.from(p256.getSharedSecret(key.ec, raw, true).subarray(1)).toString("base64");
  },
  pinKeyMac: async (alias, data) => {
    pinCalls.push({ op: "mac", alias });
    const key = pinKeys.get(alias);
    if (!key) throw coded("PIN_KEY_MISSING", "no PIN key under this alias");
    return createHmac("sha256", key.mac).update(Buffer.from(data, "base64")).digest("base64");
  },
  deletePinKey: async alias => {
    pinCalls.push({ op: "delete", alias });
    if (failPinDeletes) throw coded("PIN_KEY_DELETE_FAILED", failPinDeletes);
    pinKeys.delete(alias);
  },
  listPinKeys: async () => {
    if (failPinList) throw coded("PIN_KEY_READ_FAILED", failPinList);
    return [...pinKeys.keys()];
  },
  /** Test-only. Where the next PIN key is said to be held. */
  __pinHolder: holder => {
    pinHolder = holder;
  },
  /** Test-only. Pass a code to make every PIN key creation throw it; null to stop. */
  __failPinCreate: code => {
    failPinCreate = code;
  },
  /** Test-only. Pass a message to make every PIN key delete throw; null to stop. */
  __failPinDeletes: message => {
    failPinDeletes = message;
  },
  /** Test-only. Pass a message to make every PIN key listing throw; null to stop. */
  __failPinList: message => {
    failPinList = message;
  },
  __pinKeys: pinKeys,
  __pinCalls: pinCalls,
  ensureDeviceKey: async alias => {
    if (!keys.has(alias)) keys.set(alias, p256.utils.randomPrivateKey());
    return describe(keys.get(alias));
  },
  findDeviceKey: async alias => (keys.has(alias) ? describe(keys.get(alias)) : null),
  signWithDeviceKey: async (alias, message) => {
    if (!keys.has(alias)) {
      const err = new Error("no device key under this alias");
      err.code = "DEVICE_KEY_MISSING";
      throw err;
    }
    const sig = p256.sign(sha256(Buffer.from(message, "utf8")), keys.get(alias));
    return b64url(sig.toDERRawBytes());
  },
  listDeviceKeys: async () => [...keys.keys()],
  deleteDeviceKey: async alias => {
    if (failDeletes) {
      const err = new Error(failDeletes);
      err.code = "DEVICE_KEY_DELETE_FAILED";
      throw err;
    }
    keys.delete(alias);
  },

  // Android key attestation: a "chain" naming the binding, so a spec sees which
  // binding the proof was made over.
  attestAndroidKey: async (alias, binding) => {
    attestCalls.push({ kind: "android", alias, binding });
    if (failAttest === "HANG") return new Promise(() => {});
    if (failAttest) throw Object.assign(new Error(failAttest), { code: failAttest });
    return androidChain ?? [`leaf-over-${binding}`, "intermediate", "root"];
  },
  // iOS App Attest: a key id and an attestation naming the binding.
  appAttestKey: async binding => {
    attestCalls.push({ kind: "ios", binding });
    if (failAttest === "HANG") return new Promise(() => {});
    if (failAttest) throw Object.assign(new Error(failAttest), { code: failAttest });
    return { keyId: `key-${attestCalls.length}`, attestation: `attestation-over-${binding}` };
  },
  // iOS App Attest assertion: names the key and the binding it was made over.
  appAttestAssert: async (keyId, binding) => {
    attestCalls.push({ kind: "ios-assert", keyId, binding });
    if (failAttest === "HANG") return new Promise(() => {});
    if (failAttest) throw Object.assign(new Error(failAttest), { code: failAttest });
    return `assertion-${keyId}-${binding}`;
  },

  /** Test-only. Pass a code to make the next attestations throw it ("HANG": never answer); null to stop. */
  __failAttest: code => {
    failAttest = code;
  },
  __attestCalls: attestCalls,
  /** Test-only. Pass a chain (base64 DER, leaf first) for the next Android attestations to return; null to stop. */
  __androidChain: chain => {
    androidChain = chain;
  },

  /** Test-only. Pass a message to make every delete throw; null to stop. */
  __failDeletes: message => {
    failDeletes = message;
  },
  __keys: keys,
};
