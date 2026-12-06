/**
 * The App Lock PIN's hardware binding: the step of the PIN check that only THIS
 * phone can do.
 *
 * A 4- or 6-digit PIN has 10^4 / 10^6 values, so a record that could be checked
 * anywhere is brute-forced off the device whatever the KDF. So the check's last
 * step is done by a key that never leaves the phone's secure hardware, one per
 * account and per PIN kind, made with no user presence (the PIN is the gate):
 *
 *   k   = Argon2id(PIN, salt)                                  (pinLock.ts)
 *   tag = Android: HMAC-SHA256 under a Keystore key (StrongBox, else TEE)
 *         iOS:     HKDF-SHA256(ECDH(sk_enclave, s·G),
 *                              info = "anchat-pin-tag-v1" ‖ rootId ‖ kind)
 *                  with s = hash_to_field(k) over the P-256 order (core pin.rs)
 *
 * The Secure Enclave has no HMAC; its P-256 ECDH is deterministic, which is all
 * a verifier needs. A copied record (salt, tag) is useless without the key; on
 * the phone, the kill-proof lockout in pinLock.ts bounds the guesses.
 *
 * A key the hardware cannot hold (no Secure Enclave, the iOS Simulator, a
 * Keystore that would keep it in software) is refused by name,
 * `PinHardwareUnavailableError` (`pin.hardware_unavailable`). There is no
 * software key to fall back to: that would be the copied-record attack again.
 *
 * KEYS ARE NAMED BY A GENERATION (`pin.<kind>.<rootId>.<keyId>`): setting a PIN
 * makes a new key under a new id, writes the record that names it, and only
 * then removes the keys it superseded. Replacing the key in place would leave,
 * for a set that was interrupted between the two, a record whose key is gone:
 * every PIN wrong, for good.
 *
 * `PinHardware` is the seam: the native calls behind it are in
 * `modules/anchat-device-key` (and its in-memory fake under Jest).
 */

import {
  createPinKey,
  deletePinKey,
  listPinKeys,
  pinKeyAgree,
  pinKeyMac,
  type PinKeyHolder,
} from "anchat-device-key";
import { Buffer } from "buffer";
import { Platform } from "react-native";
import { hkdfSha256, p256PublicPoint, pinScalar } from "@/data/crypto/core";
import { PinHardwareUnavailableError } from "./appLockErrors";
import { safeRootId } from "./lockKeys";

/** Which PIN a key and a record belong to. */
export type PinKind = "unlock" | "duress";

/** The domain label of the iOS tag's HKDF. Changing it changes every tag. */
export const PIN_TAG_INFO = "anchat-pin-tag-v1";

/** The step of the PIN check done in hardware, per platform. */
export interface PinHardware {
  /** A new key under `alias`, replacing any there. */
  create(alias: string): Promise<PinKeyHolder>;
  /** The 32-byte tag of the PIN key `k` under the key `alias`. */
  tag(alias: string, k: Uint8Array, rootId: string, kind: PinKind): Promise<Uint8Array>;
  remove(alias: string): Promise<void>;
  /** Every alias a PIN key is held under. */
  list(): Promise<string[]>;
}

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
const fromB64 = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "base64"));
const utf8 = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "utf8"));

/** A native refusal with its code turned into the class the app branches on. */
async function named<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === "PIN_HARDWARE_UNAVAILABLE") {
      throw new PinHardwareUnavailableError(String((err as Error).message ?? err));
    }
    throw err;
  }
}

function tagOf(bytes: Uint8Array, what: string): Uint8Array {
  if (bytes.length !== 32) throw new Error(`${what} is ${bytes.length} bytes, not 32`);
  return bytes;
}

/** The iOS tag's HKDF info: label ‖ rootId ‖ kind (UTF-8; both kinds are six bytes). */
export function iosTagInfo(rootId: string, kind: PinKind): Uint8Array {
  const parts = [utf8(PIN_TAG_INFO), utf8(rootId), utf8(kind)];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** iOS: the Secure Enclave's ECDH with the PIN's point, through HKDF. */
export const secureEnclaveBinding: PinHardware = {
  create: alias =>
    named(async () => {
      const holder = await createPinKey(alias);
      if (holder !== "secure_enclave") {
        throw new PinHardwareUnavailableError(
          `the key is held in ${holder}, not the Secure Enclave`,
        );
      }
      return holder;
    }),
  tag: (alias, k, rootId, kind) =>
    named(async () => {
      const point = p256PublicPoint(pinScalar(k));
      const shared = tagOf(fromB64(await pinKeyAgree(alias, b64(point))), "the enclave's ECDH");
      return hkdfSha256(shared, undefined, iosTagInfo(rootId, kind), 32);
    }),
  remove: alias => named(() => deletePinKey(alias)),
  list: () => named(() => listPinKeys()),
};

/**
 * Where the Android Keystore may hold a PIN key: StrongBox, the TEE, or secure
 * hardware that does not say which kind (`unknown_secure`, the Keystore's
 * SECURITY_LEVEL_UNKNOWN_SECURE). The native module refuses a key in
 * software itself; this is the same rule, held again on what it answers.
 */
export const ANDROID_PIN_HOLDERS: readonly PinKeyHolder[] = ["strongbox", "tee", "unknown_secure"];

/** Android: HMAC-SHA256 under the Keystore key (StrongBox, else TEE, else unnamed secure hardware). */
export const keystoreBinding: PinHardware = {
  create: alias =>
    named(async () => {
      const holder = await createPinKey(alias);
      if (!ANDROID_PIN_HOLDERS.includes(holder)) {
        throw new PinHardwareUnavailableError(
          `the key is held in ${holder}, not StrongBox, the TEE or other secure hardware`,
        );
      }
      return holder;
    }),
  tag: (alias, k) =>
    named(async () => tagOf(fromB64(await pinKeyMac(alias, b64(k))), "the Keystore's HMAC")),
  remove: alias => named(() => deletePinKey(alias)),
  list: () => named(() => listPinKeys()),
};

/** This platform's binding. A platform with neither is refused by name. */
export function pinHardware(): PinHardware {
  if (Platform.OS === "ios") return secureEnclaveBinding;
  if (Platform.OS === "android") return keystoreBinding;
  throw new PinHardwareUnavailableError(`no PIN hardware on ${Platform.OS}`);
}

// ── Key names ───────────────────────────────────────────────────────────────

const KEY_ID = /^[0-9a-f]{16}$/;

/** A key id: 8 random bytes, hex. */
export function isPinKeyId(id: unknown): id is string {
  return typeof id === "string" && KEY_ID.test(id);
}

/** The alias of one generation of an account's PIN key. */
export function pinKeyAlias(kind: PinKind, rootId: string, keyId: string): string {
  return `pin.${kind}.${safeRootId(rootId)}.${keyId}`;
}

/**
 * The key ids held for this account and kind among `aliases`. Matched whole:
 * a rootId may contain a dot, so a prefix match could name another account's
 * key.
 */
export function heldKeyIds(aliases: string[], kind: PinKind, rootId: string): string[] {
  const root = safeRootId(rootId);
  const head = `pin.${kind}.`;
  const ids: string[] = [];
  for (const alias of aliases) {
    if (!alias.startsWith(head)) continue;
    const cut = alias.lastIndexOf(".");
    const id = alias.slice(cut + 1);
    if (cut <= head.length || !isPinKeyId(id)) continue;
    if (alias.slice(head.length, cut) === root) ids.push(id);
  }
  return ids;
}
