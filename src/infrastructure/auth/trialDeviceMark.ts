/**
 * The mark of THIS PHONE the welcome trial is limited by ("one trial per device").
 *
 * WHY THE APP STATES IT. The gateway's attestation proves a genuine app on a
 * genuine device, but it names the device only by the key made for the ACCOUNT
 * on this install (deviceSessionKey.ts: one key per account, one App Attest
 * key per account), so two accounts on one phone are two unrelated devices to
 * it; and no hardware id is attested for a third-party app on either platform.
 * Nothing the gateway exposes can tie two accounts to one phone. So the app
 * says which phone it is, and the server believes it for one reason: only a
 * session the gateway admits as the genuine, UNMODIFIED app, on a device whose
 * boot is verified, may claim (subscription-trial-claim reads the verdict
 * first). That app states its mark truthfully; a script cannot reach the claim.
 *
 * WHAT THE MARK IS, per platform, and so exactly what "per device" means:
 *   - Android: ANDROID_ID. Scoped to this app's signing key and this Android
 *     user, constant across uninstall and reinstall, new after a factory reset
 *     or on another user profile of the same phone.
 *   - iOS: a random value kept in the Keychain, this-device-only. Constant
 *     across deleting and reinstalling the app (the Keychain outlives it), new
 *     after a factory reset or on another phone. It is the device's, never the
 *     account's: no sign-out, forget or vanish removes it (forgetDeviceKey
 *     deletes the account's keys, not this).
 * Both end with a factory reset. A hardware-bound id that survives one needs
 * Apple's DeviceCheck (a server-side call with a key of ours), which is not
 * built.
 *
 * WHAT LEAVES THE PHONE is a salted SHA-256 of it (namespace, platform, a
 * domain label), so the raw id is never sent and the marks of two namespaces
 * cannot be linked to each other or to anything else.
 */

import { toHex } from "@/data/crypto/utils/encoding";
import * as Application from "expo-application";
import * as SecureStore from "expo-secure-store";
import { secureStoreSetItem } from "@/infrastructure/keychain/secureStoreWrite";
import { Platform } from "react-native";
import { ENV } from "@/config/env";
import { randomBytes } from "@/data/crypto/utils/aesGcm";
import { sha256 } from "@/data/crypto/core";

/** Where this install keeps the iOS value: one per phone, not named by any account. */
export const TRIAL_DEVICE_KEYCHAIN_NAME = "anchat-trial-device-value";

export const TRIAL_DEVICE_KEYCHAIN_OPTS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

/** A damaged or absent platform id: the claim cannot say which phone it is, so it is not made. */
export class TrialDeviceMarkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TrialDeviceMarkError";
  }
}

export interface TrialDeviceMarkDeps {
  platform: string;
  namespace: string;
  /** ANDROID_ID (Android only). */
  androidId: () => string | null;
  /** The iOS value in the Keychain: null when this phone has none yet. */
  readKeychain: () => Promise<string | null>;
  writeKeychain: (value: string) => Promise<void>;
  random: (length: number) => Promise<Uint8Array>;
}

const KEYCHAIN_VALUE = /^[0-9a-f]{64}$/;

/** The mark itself, from the platform's id: 64 lowercase hex, what the server accepts. */
export function markOf(namespace: string, kind: "android_id" | "ios_keychain", id: string): string {
  return toHex(
    sha256(new TextEncoder().encode(`anchat-trial-device\n${namespace}\n${kind}\n${id}`)),
  );
}

/**
 * This phone's mark. Reads the platform's id; on iOS makes the Keychain value
 * the first time (and only then). A value that is there and damaged is an
 * error: replacing it would make this phone a new one.
 */
export async function readTrialDeviceMark(deps: TrialDeviceMarkDeps): Promise<string> {
  if (deps.platform === "android") {
    const id = deps.androidId();
    if (!id) throw new TrialDeviceMarkError("Android gave this app no device id");
    return markOf(deps.namespace, "android_id", id);
  }
  if (deps.platform === "ios") {
    let value = await deps.readKeychain();
    if (value === null) {
      value = toHex(await deps.random(32));
      await deps.writeKeychain(value);
    }
    if (!KEYCHAIN_VALUE.test(value)) {
      throw new TrialDeviceMarkError("the Keychain value that names this phone is damaged");
    }
    return markOf(deps.namespace, "ios_keychain", value);
  }
  throw new TrialDeviceMarkError(`no device mark exists for the platform ${deps.platform}`);
}

/**
 * The same, with the platform's real parts, one at a time: two asks racing a
 * phone's first claim would otherwise make two Keychain values, and the phone
 * would have been two.
 */
let inFlight: Promise<string> | null = null;

export function trialDeviceMark(): Promise<string> {
  if (!inFlight) {
    inFlight = readTrialDeviceMark({
      platform: Platform.OS,
      namespace: ENV.NAMESPACE,
      androidId: () => Application.getAndroidId(),
      readKeychain: () =>
        SecureStore.getItemAsync(TRIAL_DEVICE_KEYCHAIN_NAME, TRIAL_DEVICE_KEYCHAIN_OPTS),
      writeKeychain: value =>
        secureStoreSetItem(TRIAL_DEVICE_KEYCHAIN_NAME, value, TRIAL_DEVICE_KEYCHAIN_OPTS),
      random: randomBytes,
    }).finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}
