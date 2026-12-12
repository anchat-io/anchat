/**
 * anchat-device-key — the device key a gateway session is bound to (Orama
 * device-bound sessions): one non-extractable P-256 key per
 * account, in the Secure Enclave (iOS) or the Android Keystore's StrongBox or
 * TEE. Every failure is thrown with its code; nothing here answers "no key"
 * for "could not ask".
 */

/** The public half of a device key, and where the private half is held. */
export interface DeviceKey {
  /** JWK `x`, base64url of the 32-byte X coordinate. */
  x: string;
  /** JWK `y`, base64url of the 32-byte Y coordinate. */
  y: string;
  /**
   * `unknown_secure`: Android secure hardware that does not say whether it is
   * StrongBox or the TEE (SECURITY_LEVEL_UNKNOWN_SECURE). Software is
   * never answered: such a key is refused and removed.
   */
  holder: "secure_enclave" | "strongbox" | "tee" | "unknown_secure";
}

interface NativeAnchatDeviceKey {
  ensureKey(alias: string): Promise<DeviceKey>;
  findKey(alias: string): Promise<DeviceKey | null>;
  sign(alias: string, message: string): Promise<string>;
  deleteKey(alias: string): Promise<void>;
  listKeys(): Promise<string[]>;
  attestKey(alias: string, binding: string): Promise<string[]>;
  appAttestKey(binding: string): Promise<{ keyId: string; attestation: string }>;
  appAttestAssert(keyId: string, binding: string): Promise<string>;
  createPinKey(alias: string): Promise<PinKeyHolder>;
  pinKeyAgree(alias: string, point: string): Promise<string>;
  pinKeyMac(alias: string, data: string): Promise<string>;
  deletePinKey(alias: string): Promise<void>;
  listPinKeys(): Promise<string[]>;
  historyKeyStore(id: string, key: Uint8Array): Promise<void>;
  historyKeyRead(id: string): Promise<Uint8Array | null>;
  historyKeyProbe(id: string): Promise<boolean | null>;
  deleteUnlockProbeKey(): Promise<void>;
  historyKeyDelete(id: string): Promise<void>;
  historyKeyLevel(id: string): Promise<HistoryKeyHolder>;
  isDeviceLocked(): Promise<boolean>;
  isDeviceSecure(): Promise<boolean>;
  confirmDeviceCredential?(title: string, subtitle: string): Promise<DeviceCredentialOutcome>;
  addListener(event: "deviceLocked" | "deviceUnlocked", listener: () => void): { remove(): void };
}

let nativeModule: NativeAnchatDeviceKey | undefined;

/** The native module, loaded on first use: a build without it says so at the call. */
function native(): NativeAnchatDeviceKey {
  if (!nativeModule) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { requireNativeModule } = require("expo");
    nativeModule = requireNativeModule("AnchatDeviceKey") as NativeAnchatDeviceKey;
  }
  return nativeModule;
}

/** The key under `alias`, created in hardware when there is none. */
export function ensureDeviceKey(alias: string): Promise<DeviceKey> {
  return native().ensureKey(alias);
}

/** The key under `alias`, or null when there is none; never creates one. */
export function findDeviceKey(alias: string): Promise<DeviceKey | null> {
  return native().findKey(alias);
}

/** An ECDSA P-256 / SHA-256 signature over the UTF-8 bytes of `message`: ASN.1 DER, base64url. */
export function signWithDeviceKey(alias: string, message: string): Promise<string> {
  return native().sign(alias, message);
}

/** Every alias a device key is held under on this install. */
export function listDeviceKeys(): Promise<string[]> {
  return native().listKeys();
}

/** Removes the key under `alias`; one that is not there is already removed. */
export function deleteDeviceKey(alias: string): Promise<void> {
  return native().deleteKey(alias);
}

/**
 * Android hardware key attestation: the certificate chain, leaf first, each
 * DER in standard base64, of a new key generated in StrongBox or the TEE with
 * `binding` (32 bytes, base64) as its attestation challenge. The key proves
 * only this one attestation and is removed. Android only.
 */
export function attestAndroidKey(alias: string, binding: string): Promise<string[]> {
  return native().attestKey(alias, binding);
}

/**
 * iOS App Attest: a new key attested by Apple over `binding` (32 bytes,
 * base64) as the clientDataHash. Its id is kept for the assertions that prove
 * the install again. iOS only.
 */
export function appAttestKey(binding: string): Promise<{ keyId: string; attestation: string }> {
  return native().appAttestKey(binding);
}

/**
 * iOS App Attest: an assertion by `keyId` over `binding` (32 bytes, base64),
 * standard base64. Refused ATTEST_KEY_INVALID when the service no longer has
 * the key (a restore, a reset), ATTEST_UNAVAILABLE when Apple cannot answer now.
 */
export function appAttestAssert(keyId: string, binding: string): Promise<string> {
  return native().appAttestAssert(keyId, binding);
}

// ── The App Lock PIN's key (src/features/auth/appLock/pinHardware.ts) ────────
//
// A second kind of key, held apart from the device key (its own prefix in the
// Keychain / Keystore, so `listDeviceKeys` and the launch sweep never see one).
// One per PIN, made in hardware with no user presence (the PIN is the gate),
// usable only on this device. Refusals carry their code: PIN_HARDWARE_UNAVAILABLE
// (no Secure Enclave, the iOS Simulator, a Keystore that would hold it only in
// software), PIN_KEY_MISSING, PIN_KEY_CREATE_FAILED, PIN_KEY_READ_FAILED,
// PIN_KEY_DELETE_FAILED, PIN_KEY_AGREE_FAILED / PIN_KEY_MAC_FAILED,
// PIN_POINT_INVALID / PIN_DATA_INVALID.

/** Where a PIN key is held. Never software (`unknown_secure`: see `DeviceKey.holder`). */
export type PinKeyHolder = "secure_enclave" | "strongbox" | "tee" | "unknown_secure";

/** A new PIN key under `alias`, replacing any there. */
export function createPinKey(alias: string): Promise<PinKeyHolder> {
  return native().createPinKey(alias);
}

/**
 * iOS only: the Secure Enclave key's ECDH with `point` (standard base64 of a
 * SEC1 uncompressed P-256 point): the shared X coordinate, 32 bytes, standard
 * base64 (`kSecKeyAlgorithmECDHKeyExchangeStandard`).
 */
export function pinKeyAgree(alias: string, point: string): Promise<string> {
  return native().pinKeyAgree(alias, point);
}

/** Android only: HMAC-SHA256 of `data` (standard base64) under the Keystore key, standard base64. */
export function pinKeyMac(alias: string, data: string): Promise<string> {
  return native().pinKeyMac(alias, data);
}

/** Removes the PIN key under `alias`; one that is not there is already removed. */
export function deletePinKey(alias: string): Promise<void> {
  return native().deletePinKey(alias);
}

/** Every alias a PIN key is held under on this install. */
export function listPinKeys(): Promise<string[]> {
  return native().listPinKeys();
}

// ── The history key (`historyVault.ts`) ──────
//
// 32 bytes per account root, readable ONLY WHILE THE DEVICE IS UNLOCKED: iOS a
// keychain item `kSecAttrAccessibleWhenUnlockedThisDeviceOnly` in the app's own
// group; Android the bytes' AES-GCM wrap under a Keystore key with
// `setUnlockedDeviceRequired(true)`, StrongBox, else the TEE, never software.
// Refusals carry their code: HISTORY_LOCKED (the device is locked: wait for the
// unlock), HISTORY_UNLOCK_PENDING (Android: the keyguard is unlocked and the
// Keystore does not count the device unlocked yet: wait, and ask again shortly),
// HISTORY_KEY_EXISTS, HISTORY_KEY_LOST (Android: the wrap is here and its
// Keystore key is not), HISTORY_KEY_INVALID, HISTORY_KEY_UNAVAILABLE (anything
// else, with its cause), HISTORY_KEY_DELETE_FAILED.

/** Where the history key is guarded. Never software. */
export type HistoryKeyHolder = "keychain_when_unlocked" | "strongbox" | "tee" | "unknown_secure";

/**
 * Stores `key` (32 bytes) under `id`; refused HISTORY_KEY_EXISTS when one is there. Bytes, never a
 * string of the key: a JS string cannot be zeroed and stays in the heap until it is collected.
 */
export function historyKeyStore(id: string, key: Uint8Array): Promise<void> {
  return native().historyKeyStore(id, key);
}

/**
 * The key under `id` (32 bytes, the caller's to zero), or null when none is stored. Locked:
 * HISTORY_LOCKED; in the moment the Keystore lags the keyguard's unlock: HISTORY_UNLOCK_PENDING;
 * a Keystore that stays locked on a device the keyguard called unlocked before and after the
 * read (Android): HISTORY_KEYSTORE_LOCKED.
 */
export function historyKeyRead(id: string): Promise<Uint8Array | null> {
  return native().historyKeyRead(id);
}

/**
 * Whether the key under `id` is readable now, its bytes kept in the module: true, or a refusal
 * as `historyKeyRead`. With none under `id`, the device answers for it: Android asks a key kept
 * only for this question (usable only while the device is unlocked), iOS whether protected data
 * is available. A probe key broken for another reason is made again once. Null (Android): that
 * question could not be asked even then.
 */
export function historyKeyProbe(id: string): Promise<boolean | null> {
  return native().historyKeyProbe(id);
}

/**
 * Removes the key `historyKeyProbe` asks for a root with no key (Android; nothing on iOS): an
 * account's erase leaves no key of the app's behind. The next probe makes it again.
 */
export function deleteUnlockProbeKey(): Promise<void> {
  return native().deleteUnlockProbeKey();
}

/** Removes the key under `id`; works while locked; one that is not there is already removed. */
export function historyKeyDelete(id: string): Promise<void> {
  return native().historyKeyDelete(id);
}

/** Where the key under `id` is guarded. */
export function historyKeyLevel(id: string): Promise<HistoryKeyHolder> {
  return native().historyKeyLevel(id);
}

/** Whether the device is locked now. A trigger's question, never the history key's: that is its read. */
export function isDeviceLocked(): Promise<boolean> {
  return native().isDeviceLocked();
}

/** Whether the device has a passcode / secure lock screen at all. */
export function isDeviceSecure(): Promise<boolean> {
  return native().isDeviceSecure();
}

/** What Android's own credential sheet answered (`confirmDeviceCredential`). */
export type DeviceCredentialOutcome = "confirmed" | "cancelled" | "locked_out";

/**
 * Android's own sheet for the phone's PIN, pattern or password (no fingerprint): typing it tells
 * the Keystore the device is unlocked again, which a wake inside the lock delay did not
 * (HISTORY_KEYSTORE_LOCKED). The credential never reaches JS. iOS has no such state:
 * CREDENTIAL_UNSUPPORTED.
 */
export function confirmDeviceCredential(
  title: string,
  subtitle: string,
): Promise<DeviceCredentialOutcome> {
  const confirm = native().confirmDeviceCredential;
  if (!confirm) {
    return Promise.reject(
      Object.assign(new Error("no device credential sheet on this platform"), {
        code: "CREDENTIAL_UNSUPPORTED",
      }),
    );
  }
  return confirm(title, subtitle);
}

/** Calls `onLocked` / `onUnlocked` as the device locks and unlocks; returns the unsubscribe. */
export function onDeviceLockChange(onLocked: () => void, onUnlocked: () => void): () => void {
  const locked = native().addListener("deviceLocked", onLocked);
  const unlocked = native().addListener("deviceUnlocked", onUnlocked);
  return () => {
    locked.remove();
    unlocked.remove();
  };
}
