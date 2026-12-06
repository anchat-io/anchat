/**
 * This device's signing material, loaded for one action and dropped after it:
 * the seed (for `I_acct`, used cold), the wrap key, and this device as a
 * co-signer (its credential and `I_dev`).
 */

import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { authStore } from "@/state/stores/authStore";
import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import {
  getWrapKey,
  keychainDeliveryKeyStore,
  reconcileDeliveryKeys,
} from "@/data/crypto/v2/secretStore";
import type { DeliveryKeyPair } from "@/data/crypto/v2/deliveryKey";
import { readDeviceInstallId } from "@/data/crypto/v2/deviceInstallId";
import {
  loadThisDeviceCosigner,
  type ThisDeviceCosigner,
} from "@/core/use-cases/deviceIdentity/ownRosterChange";

interface ThisDeviceSigning {
  userId: string;
  rootId: string;
  seed: Uint8Array;
  wrapKey: Uint8Array;
  deviceId: string;
  cosigner: ThisDeviceCosigner;
}

export async function loadThisDeviceSigning(): Promise<ThisDeviceSigning> {
  const { userId, rootId } = authStore.getState();
  if (!userId || !rootId) throw new Error("no signed-in account");
  const infra = getLocalFirstInfra();
  const seed = await SeedStorage.loadSeed(rootId);
  if (!seed) throw new Error("this device holds no seed for the account");
  const deviceId = await readDeviceInstallId(infra.devicePrekeySecretRepo);
  if (!deviceId) throw new Error("this device holds no identity yet");
  const wrapKey = await getWrapKey(rootId);
  const cosigner = await loadThisDeviceCosigner(deviceId, {
    prekeySecrets: infra.devicePrekeySecretRepo,
    ownCredential: infra.ownDeviceCredentialRepo,
    wrapKey,
  });
  return { userId, rootId, seed, wrapKey, deviceId, cosigner };
}

/**
 * The delivery key this device's credential commits to, from the account's
 * Keychain: what a join request or a recovery start carries beside the
 * credential. Brought in line with the credential first, as every reader of the
 * stored keys does (`reconcileDeliveryKeys`); a device holding no key its
 * credential commits to throws, by name, rather than ask with none.
 */
export async function loadThisDeviceDeliveryKeys(
  signing: Pick<ThisDeviceSigning, "rootId" | "wrapKey" | "cosigner">,
  nowMs: number,
): Promise<DeliveryKeyPair> {
  const ring = await reconcileDeliveryKeys(
    keychainDeliveryKeyStore(signing.rootId, signing.wrapKey),
    signing.cosigner.credential.deliveryKeysHash,
    nowMs,
  );
  return ring.current;
}
