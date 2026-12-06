/**
 * The device keys a link drew before the account was known.
 *
 * A linked phone tells the existing one, in its HELLO, the device id and the
 * three identity keys it will be listed under — and the code the owner types
 * covers them. But the one place device keys are recorded (`ensureDeviceKeys`)
 * needs the account: its id, its `I_acct` to sign the credential, its database
 * and wrap key, a session's fresh gateway key. None exists at the HELLO. So the
 * link draws the pairs then (`generateDeviceKeys`, the same draw) and holds
 * them HERE, in memory, keyed by the account's root id once the grant names
 * it; the first bootstrap of that account takes them when it draws its keys,
 * exactly once, instead of drawing new ones. Nothing else reads them.
 *
 * MEMORY ONLY. An app killed between the grant and that bootstrap loses them:
 * the bootstrap then draws fresh keys, the request no longer matches what the
 * code covered, and the existing phone leaves it to the ordinary card
 * (`link-request-mismatch`) — the seed-holding phone of today, by name. Taken or
 * dropped, the secrets are zeroed.
 */

import type { generateDeviceKeys } from "./deviceIdentity";

export type DrawnDeviceKeys = ReturnType<typeof generateDeviceKeys>;

export interface LinkedDeviceKeys {
  deviceId: string;
  keys: DrawnDeviceKeys;
}

const held = new Map<string, LinkedDeviceKeys>();

/** Zero a drawn key set's private halves. */
export function zeroDrawnDeviceKeys(keys: DrawnDeviceKeys): void {
  keys.ed25519.secretKey.fill(0);
  keys.ed25519.seed.fill(0);
  keys.x25519.secretKey.fill(0);
  keys.mlkem.secretKey.fill(0);
  keys.mlkem.seed.fill(0);
}

/**
 * Hold a link's keys for the account `rootId`. A set held before for it is
 * dropped — unless it is this very set: an import tried again after an outage
 * hands the same keys again, and zeroing them would leave the request unable to
 * match what the code covered.
 */
export function holdLinkedDeviceKeys(rootId: string, linked: LinkedDeviceKeys): void {
  if (held.get(rootId) === linked) return;
  dropLinkedDeviceKeys(rootId);
  held.set(rootId, linked);
}

/** The device id a link drew for `rootId`, or null: what the bootstrap provisions under. */
export function linkedDeviceIdFor(rootId: string): string | null {
  return held.get(rootId)?.deviceId ?? null;
}

/**
 * Take the keys for `rootId` and `deviceId`, once: the bootstrap that draws this
 * device's keys records these instead. Null when none are held for that pair.
 */
export function takeLinkedDeviceKeys(rootId: string, deviceId: string): DrawnDeviceKeys | null {
  const linked = held.get(rootId);
  if (!linked || linked.deviceId !== deviceId) return null;
  held.delete(rootId);
  return linked.keys;
}

/** Drop (and zero) what is held for `rootId`: the link failed, or the account was erased. */
export function dropLinkedDeviceKeys(rootId: string): void {
  const linked = held.get(rootId);
  if (!linked) return;
  held.delete(rootId);
  zeroDrawnDeviceKeys(linked.keys);
}
