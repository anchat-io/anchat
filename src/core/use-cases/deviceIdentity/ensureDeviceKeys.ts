/**
 * Draw this device's key material, once.
 *
 * Three independent keypairs, their private halves sealed under the device
 * wrap key, and the account-signed credential that names them — all written
 * locally, in ONE transaction, BEFORE anything about the device is published.
 * Publishing first would open a window in which a peer could fetch a
 * credential whose private half this device does not hold; the keys are random, so a crash in that window would be unrecoverable.
 *
 * NOTHING IS PUBLISHED HERE. Holding keys is not being a device: the account
 * makes a device by listing it in a verified roster, and this device reaches
 * that roster by one of three paths (genesis, join, recovery). Each
 * path carries the credential recorded here: genesis registers it with version
 * 1, a join request carries it to the approver, a recovery carries it to the
 * server's pending roster.
 *
 * NEVER OVER A GATEWAY KEY ANOTHER IDENTITY COULD HAVE USED. Keys
 * are drawn only once the session-key gate says the session runs on a gateway
 * device key this install made and no AnChat device took: the gateway `did`
 * is born with the identity. The device takes that key (`claim`) after the
 * keys commit, before it names itself to anyone (`ensureDeviceIdentity`).
 */

import type { Tx } from "@/infrastructure/db";
import type {
  DevicePrekeySecretRepository,
  DevicePrekeySecretRow,
} from "@/data/repositories/DevicePrekeySecretRepository";
import type { OwnDeviceCredentialRepository } from "@/data/repositories/OwnDeviceCredentialRepository";
import type { AccountIdentityKeyPair } from "@/data/crypto/v2/accountIdentity";
import type { DeviceCredentialFields } from "@/data/crypto/v2/canonical";
import { generateDeviceKeys, signDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import { sealDeviceIdentitySecret, type DeliveryKeyStore } from "@/data/crypto/v2/secretStore";
import { generateDeliveryKey } from "@/data/crypto/v2/deliveryKey";
import { encodeCredential } from "@/data/crypto/v2/credentialWire";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { formatStrictTime, parseStrictTime } from "@/data/crypto/v2/strictTime";
import {
  describeRefusal,
  type SessionKeyGate,
  type SessionKeyRefusal,
} from "@/infrastructure/auth/sessionKeyGate";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

/** No keys were drawn: the session does not run on a gateway key a new identity may take. */
export class SessionKeyNotReadyError extends Error {
  constructor(readonly refusal: SessionKeyRefusal) {
    super(`session key: ${describeRefusal(refusal)}`);
    this.name = "SessionKeyNotReadyError";
  }
}

interface EnsureDeviceKeysInput {
  userId: string;
  deviceId: string;
  /**
   * When the credential starts: SERVER time, asked only when keys
   * are actually drawn. The link that lists the credential is signed on the
   * server's clock and refuses a window reaching past what it could mint.
   */
  createdAt: () => string;
  /** How long the credential stays valid (`LifetimePolicy.credentialLifetimeMs`). */
  credentialLifetimeMs: number;
  /** Local bookkeeping time for the rows written. */
  recordedAt: string;
  /**
   * Keys a device link drew for this device id before the account was known
   * (`linkedDeviceKeys.ts`): asked only when keys are drawn, after the
   * gateway key's gate, and recorded instead of a fresh draw. Null (or absent):
   * a fresh draw, as every other device.
   */
  predrawn?: () => ReturnType<typeof generateDeviceKeys> | null;
}

interface EnsureDeviceKeysDeps {
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  prekeySecrets: Pick<DevicePrekeySecretRepository, "findOne" | "insertMany">;
  ownCredential: Pick<OwnDeviceCredentialRepository, "find" | "record">;
  accountIdentity: AccountIdentityKeyPair;
  wrapKey: Uint8Array;
  sessionKey: Pick<SessionKeyGate, "forNewIdentity">;
  /** Where the delivery key the credential commits to is kept. */
  deliveryKeys: Pick<DeliveryKeyStore, "write">;
}

/** True when this call drew the keys; false when the device already held them. */
export async function ensureDeviceKeys(
  input: EnsureDeviceKeysInput,
  deps: EnsureDeviceKeysDeps,
): Promise<boolean> {
  const [identity, credential] = await Promise.all([
    deps.prekeySecrets.findOne(input.deviceId, "identity", input.deviceId),
    deps.ownCredential.find(input.deviceId, "fresh"),
  ]);
  if (identity && credential) return false;
  if (identity || credential) {
    // Written in one transaction, so one without the other is not a state this
    // code produces. Guessing which half to trust would mean publishing a
    // credential for keys this device may not hold.
    throw new Error(
      `ensureDeviceKeys: device ${input.deviceId} holds ${identity ? "keys without a credential" : "a credential without keys"}`,
    );
  }

  // A new identity: its gateway key first. Asked before the clock, so a key
  // that must be made again costs nothing signed.
  const sessionKey = await deps.sessionKey.forNewIdentity();
  if (!sessionKey.ok) throw new SessionKeyNotReadyError(sessionKey.refusal);

  const createdAt = input.createdAt();
  // A linked device records the keys its link's code covered; every
  // other device draws them here.
  const keys = input.predrawn?.() ?? generateDeviceKeys();
  // The delivery key: drawn with the identity, kept BEFORE the credential
  // that commits to it is recorded. A crash in between leaves a key nothing
  // names, drawn again on the next pass; the other order would leave a
  // credential naming a key this device never held.
  const delivery = generateDeliveryKey(CURRENT_SUITE.id);
  await deps.deliveryKeys.write("delivery_key_current", {
    pair: delivery,
    atMs: parseStrictTime(createdAt),
  });
  const fields: DeviceCredentialFields = {
    suite: CURRENT_SUITE.id,
    userId: input.userId,
    deviceId: input.deviceId,
    ed25519Pub: keys.ed25519.publicKey,
    x25519Pub: keys.x25519.publicKey,
    mlkemPub: keys.mlkem.publicKey,
    deliveryKeysHash: delivery.hash,
    createdAt,
    expiresAt: formatStrictTime(parseStrictTime(createdAt) + input.credentialLifetimeMs),
  };
  const signed = signDeviceCredential(fields, deps.accountIdentity);

  // `key_id` is the device id: there is exactly one identity per device.
  // ALL THREE private halves: without the Ed25519 one the device could not
  // sign its prekeys nor co-sign a roster.
  const identityRow: DevicePrekeySecretRow = {
    device_id: input.deviceId,
    kind: "identity",
    key_id: input.deviceId,
    pool: null,
    sealed_secret: sealDeviceIdentitySecret(
      {
        ed25519Seed: keys.ed25519.seed,
        x25519Priv: keys.x25519.secretKey,
        mlkemSeed: keys.mlkem.seed,
      },
      deps.wrapKey,
    ),
    created_at: input.recordedAt,
    retired_at: null,
    session_suites: null,
  };

  await deps.db.runInTransaction(async tx => {
    await deps.prekeySecrets.insertMany([identityRow], tx);
    await deps.ownCredential.record(
      {
        device_id: input.deviceId,
        user_id: input.userId,
        credential: toBase64(encodeCredential(signed)),
        recorded_at: input.recordedAt,
      },
      tx,
    );
  });
  return true;
}
