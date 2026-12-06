/**
 * This account's own `I_acct` public half, cached for the read path.
 *
 * A safety number needs BOTH parties' account keys, so every screen and banner
 * that shows one needs this device's own. Deriving it means reading the seed
 * out of the Keychain and running an HKDF — fine once, wasteful on every
 * render of every conversation.
 *
 * ONLY THE PUBLIC HALF IS CACHED, DELIBERATELY. `deriveAccountIdentity` returns
 * a keypair, and holding the secret here would put account-signing material in
 * a long-lived module variable for the sake of a display value. Signing paths
 * derive their own from the seed, use it, and let it go out of scope (`I_acct` is used COLD). Nothing that renders a number should be able to sign
 * with it.
 *
 * Keyed by rootId so switching accounts cannot serve the previous account's
 * key — which would render a safety number for the wrong identity, the exact
 * confusion the number exists to prevent.
 */

import { deriveAccountIdentity, type AccountIdentityKeyPair } from "./accountIdentity";
import { loadAccountPublicKey, withAccountIdentity } from "./accountIdentityStore";
import { signDeviceCredential, type SignedDeviceCredential } from "./deviceIdentity";
import type { DeviceCredentialFields } from "./canonical";
import { runRngHealthCheck } from "../rng/healthCheck";

const publicKeys = new Map<string, Uint8Array>();

export async function getSelfAccountPublicKey(rootId: string): Promise<Uint8Array | null> {
  const hit = publicKeys.get(rootId);
  if (hit) return hit;

  // The kept PUBLIC half, not the seed nor the secret: a screen and a
  // background path alike may ask while the device is locked, and nothing here signs.
  const publicKey = await loadAccountPublicKey(rootId);
  if (!publicKey) return null;

  // The boot entropy check, run here as well as in the v2 bootstrap.
  //
  // `deriveAccountIdentity` asserts the gate, and the gate deliberately does
  // NOT run the check itself. The bootstrap runs it — but only after the full
  // network sync, and a screen that shows a safety number can be opened long
  // before that. Ordering is the wrong thing to depend on: every entry point
  // into v2 key material runs the check, and the check caches its result, so
  // the invariant holds whichever door the app comes through first.
  runRngHealthCheck();

  publicKeys.set(rootId, publicKey);
  return publicKey;
}

/**
 * Sign a renewal of this device's own credential, opening `I_acct`
 * under the history key for this one signature and zeroing it. For the
 * own-roster review, which adopts a renewal the chain carried without its account
 * signature. Throws `AccountIdentityLockedError` while the device is locked: the
 * review waits for the unlock (`bootstrapDeviceIdentity.ts`).
 */
export async function signOwnRenewal(
  rootId: string,
  fields: DeviceCredentialFields,
): Promise<SignedDeviceCredential> {
  runRngHealthCheck();
  return withAccountIdentity(rootId, identity => signDeviceCredential(fields, identity));
}

/**
 * The same, for a caller that already holds the seed: `I_acct` is derived at
 * the one signature and dropped.
 */
export function renewalSignerFromSeed(
  seed: Uint8Array,
): (fields: DeviceCredentialFields) => Promise<SignedDeviceCredential> {
  return async fields => signDeviceCredential(fields, deriveAccountIdentity(seed));
}

/** The same, for a caller that holds `I_acct` itself (the kept identity, `accountIdentityStore.ts`). */
export function renewalSignerFromIdentity(
  identity: AccountIdentityKeyPair,
): (fields: DeviceCredentialFields) => Promise<SignedDeviceCredential> {
  return async fields => signDeviceCredential(fields, identity);
}

/** Drop cached keys. Called by the account teardown path on logout or wipe. */
export function clearSelfAccountIdentityCache(rootId?: string): void {
  if (rootId) publicKeys.delete(rootId);
  else publicKeys.clear();
}
