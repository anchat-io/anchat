/**
 * The identifier for this device's v2 KEY SET — not for this phone.
 *
 * WHY NOT THE HARDWARE ID
 *
 * v2 first reused `getStableDeviceId()`, which returns `ios-<identifierForVendor>`
 * or `android-<androidId>`. That is the right identifier for push, where the
 * gateway must find the same row when an account signs back in on the same
 * handset. It is the wrong one here, and the credential store holds the rule
 * that says why:
 *
 *   A DEVICE'S KEYS ARE IMMUTABLE. A NEW KEY SET NEEDS A NEW device_id.
 *
 * A sign-out with Forget deletes this account's local database, and the sealed
 * identity with it. Importing the recovery phrase again mints three fresh
 * keypairs. By that rule the result is a NEW device that happens to run on the
 * same hardware — but the hardware id made it claim to be the old one.
 *
 * Revocation is what made this visible rather than merely wrong. A revoked
 * device id stays in the roster's revoked set forever, on purpose, so a device
 * that reused it could never rejoin the account: Forget, re-import, and the app
 * still refused itself, with no way back except a new phone. The refusal was
 * correct — the identifier was lying.
 *
 * WHAT IT IS INSTEAD
 *
 * Minted once, when the device provisions, and stored as the identity row's own
 * `device_id`. So it is stable for as long as the key material it names is —
 * across restarts, sign-outs that keep the data, and app updates — and gone
 * exactly when that key material is. There is no separate record to fall out of
 * step with the keys, because the keys ARE the record.
 *
 * The platform prefix is kept. It carries no identity (the random half does
 * that) and it lets a device list draw the right icon for a row whose owner has
 * not named it.
 */

import { Platform } from "react-native";

import type { DevicePrekeySecretRepository } from "@/data/repositories/DevicePrekeySecretRepository";
import { toHex } from "@/data/crypto/utils/encoding";

/** 16 bytes: a UUID's worth of entropy, with no version bits pretending to mean something. */
const ID_BYTES = 16;

/**
 * The id this device already provisioned under, or null if it has not.
 *
 * Read-only on purpose. Minting from a display path would hand back an id for
 * a device that does not exist, and every screen asking "which one am I?" would
 * get a different answer.
 */
export async function readDeviceInstallId(
  prekeySecrets: Pick<DevicePrekeySecretRepository, "findIdentity">,
): Promise<string | null> {
  const row = await prekeySecrets.findIdentity();
  return row?.device_id ?? null;
}

/**
 * What a history read sends as `device_id`.
 *
 * The server serves a direct conversation or a private group from the moment
 * this device registered, because nothing sealed before then can be opened
 * here. An install that has not provisioned yet sends "" — not a guess, the
 * protocol's name for "no device yet" — and is served nothing of that history,
 * which is exactly what it could open.
 */
export async function historyDeviceId(
  prekeySecrets: Pick<DevicePrekeySecretRepository, "findIdentity">,
): Promise<string> {
  return (await readDeviceInstallId(prekeySecrets)) ?? "";
}

/**
 * A fresh id for a device that is about to provision.
 *
 * Only ever called on the path that immediately writes an identity row, so the
 * id and the keys it names commit together. A mint whose provisioning fails is
 * discarded with the transaction and the next attempt draws another — nothing
 * is left half-claimed under an id that never published anything.
 */
export function mintDeviceInstallId(): string {
  const c = globalThis.crypto;
  if (!c || typeof c.getRandomValues !== "function") {
    throw new Error("deviceInstallId: crypto.getRandomValues is unavailable");
  }
  const bytes = new Uint8Array(ID_BYTES);
  c.getRandomValues(bytes);
  const platform = Platform.OS === "ios" || Platform.OS === "android" ? Platform.OS : "device";
  return `${platform}-${toHex(bytes)}`;
}
