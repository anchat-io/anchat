/**
 * Two v2 parties, Alice and Bob, whose every public key is derived from the
 * private half the other side will use — the fixture for tests that run both
 * halves of the v2 stack (direct messages, call signaling).
 *
 * Deterministic from their seeds, so the parties any suite builds are the ones
 * `judge` and `judgeDevice` know.
 */
import nacl from "tweetnacl";

import type { InitiatorVerdict } from "@/core/use-cases/messages/decryptDirectMessage";
import { canonicalDeviceCredential, canonicalSignedPrekey } from "@/data/crypto/v2/canonical";
import type { SignedRoster } from "@/data/crypto/v2/roster";
import { signDeviceCredential, type SignedDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import { verifyDeviceCredential } from "@/data/crypto/v2/prekeyBundle";
import type {
  DevicePrekeySecretRow,
  SignedPrekeyOpening,
  PrekeyPool,
} from "@/data/repositories/DevicePrekeySecretRepository";
import { sealDeviceIdentitySecret, sealPrekeySecret } from "@/data/crypto/v2/secretStore";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import { toBase64 } from "@/data/crypto/utils/encoding";

import { genesis, type TestAccount, type TestDevice } from "./rosterChain";
import { ACCEPTED_SESSION_SUITE_BITS, CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";

export const ALICE = "11111111-1111-4111-8111-111111111111";
export const BOB = "22222222-2222-4222-8222-222222222222";
export const ALICE_DEVICE = "ios-alice";
export const BOB_DEVICE = "android-bob";

export function x25519(seed: number) {
  const secretKey = new Uint8Array(32).fill(seed);
  return { secretKey, publicKey: nacl.scalarMult.base(secretKey) };
}

/**
 * One party's published key material and the private halves behind it.
 *
 * Built together on purpose: the whole class of bug this file exists to catch
 * is a public key that does not match the private half someone else will use,
 * so the fixture derives every public value from the secret rather than
 * stating both.
 */
export function party(userId: string, deviceId: string, seedBase: number) {
  const account = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(seedBase));
  const deviceSigning = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(seedBase + 1));
  const identity = x25519(seedBase + 2);
  const identityMlkemSeed = new Uint8Array(64).fill(seedBase + 3);
  const spk = x25519(seedBase + 4);
  const spkMlkemSeed = new Uint8Array(64).fill(seedBase + 5);
  const opk = x25519(seedBase + 6);
  const opkMlkemSeed = new Uint8Array(64).fill(seedBase + 7);
  // The delivery key: what deposits to this device are sealed to, and
  // what its credential commits to.
  const delivery = deliveryKeyFromSecrets(
    CURRENT_SUITE.id,
    new Uint8Array(32).fill(seedBase + 8),
    new Uint8Array(64).fill(seedBase + 9),
  );

  const credential = {
    suite: CURRENT_SUITE.id,
    userId,
    deviceId,
    ed25519Pub: deviceSigning.publicKey,
    x25519Pub: identity.publicKey,
    mlkemPub: MlKem.keygenFromSeed(identityMlkemSeed).publicKey,
    deliveryKeysHash: delivery.hash,
    createdAt: "2026-09-01T00:00:00.000Z",
    expiresAt: "2026-12-01T00:00:00.000Z",
  };
  // The same keys as the roster chain sees them.
  const chainAccount: TestAccount = {
    userId,
    identity: { publicKey: account.publicKey, secretKey: account.secretKey },
    recovery: nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(seedBase ^ 0xaa)),
  };
  const chainDevice: TestDevice = {
    deviceId,
    credential,
    secretKey: deviceSigning.secretKey,
    ed25519Seed: new Uint8Array(32).fill(seedBase + 1),
    delivery,
  };
  const signedPrekey = {
    suite: CURRENT_SUITE.id,
    // What this build draws into every signed prekey (`prekeyGeneration`): a spec of
    // a mixed pair sets its own (`session-replacement-suite.test.ts`).
    sessionSuites: ACCEPTED_SESSION_SUITE_BITS,
    deviceId,
    spkId: "spk-1",
    spkSeq: 1,
    x25519SpkPub: spk.publicKey,
    mlkemSpkPub: MlKem.keygenFromSeed(spkMlkemSeed).publicKey,
    createdAt: "2026-09-19T00:00:00.000Z",
  };

  return {
    userId,
    deviceId,
    account,
    deviceSigning,
    identity,
    identityMlkemSeed,
    spk,
    spkMlkemSeed,
    opk,
    opkMlkemSeed,
    delivery,
    credential,
    /** What the account signed for this device — carried in its first messages. */
    signedCredential: signDeviceCredential(credential, {
      publicKey: account.publicKey,
      secretKey: account.secretKey,
    }),
    signedPrekey,
    chainAccount,
    chainDevice,
    /** The account's chain as a verifier holds it: this device is its genesis. */
    roster: (): SignedRoster => genesis(chainAccount, chainDevice),
    /** Exactly what `prekeys.fetch` answers with. */
    bundle: (withOpk = true) => ({
      cred_suite: credential.suite,
      spk_suite: signedPrekey.suite,
      ed25519_pub: toBase64(credential.ed25519Pub),
      x25519_pub: toBase64(credential.x25519Pub),
      mlkem_pub: toBase64(credential.mlkemPub),
      delivery_keys_hash: toBase64(delivery.hash),
      delivery_x25519_pub: toBase64(delivery.x25519Pub),
      delivery_mlkem_pub: toBase64(delivery.mlkemPub),
      account_sig: toBase64(
        nacl.sign.detached(canonicalDeviceCredential(credential), account.secretKey),
      ),
      cred_created_at: credential.createdAt,
      expires_at: credential.expiresAt,
      spk_id: signedPrekey.spkId,
      spk_seq: signedPrekey.spkSeq,
      session_suites: signedPrekey.sessionSuites,
      x25519_spk_pub: toBase64(signedPrekey.x25519SpkPub),
      mlkem_spk_pub: toBase64(signedPrekey.mlkemSpkPub),
      device_sig: toBase64(
        nacl.sign.detached(canonicalSignedPrekey(signedPrekey), deviceSigning.secretKey),
      ),
      spk_created_at: signedPrekey.createdAt,
      opk_exhausted: !withOpk,
      ...(withOpk
        ? {
            opk: {
              opk_id: "opk-1",
              x25519_opk_pub: toBase64(opk.publicKey),
              mlkem_opk_pub: toBase64(MlKem.keygenFromSeed(opkMlkemSeed).publicKey),
            },
          }
        : {}),
    }),
  };
}

export type Party = ReturnType<typeof party>;

/**
 * The responder's judgement of a first message, made as production makes it:
 * the credential against the sender's account key and verified roster
 * (`verifyDeviceCredential`). The parties are deterministic from their seeds,
 * so the ones every suite builds are the ones known here. Judged at a fixed
 * server time inside every party's window, as production judges at
 * `ServerClock.nowMs`: a fixture must not start failing the day its dates pass.
 */
let known: Party[] | null = null;
export const JUDGE_NOW_MS = Date.parse("2026-09-26T00:00:00.000Z");
export async function judge(credential: SignedDeviceCredential): Promise<InitiatorVerdict> {
  known ??= [party(ALICE, ALICE_DEVICE, 0x10), party(BOB, BOB_DEVICE, 0x40)];
  const sender = known.find(p => p.userId === credential.userId);
  if (!sender)
    return { ok: false, verdict: "unverified", reason: "no verified roster for the account" };
  const verdict = verifyDeviceCredential(
    credential,
    sender.account.publicKey,
    sender.roster(),
    JUDGE_NOW_MS,
  );
  if (verdict.ok) return { ok: true };
  // As production: a device newer than the roster held is not yet judged.
  return verdict.reason === "device-not-in-roster"
    ? { ok: false, verdict: "unverified", reason: verdict.reason }
    : { ok: false, verdict: "refused", reason: verdict.reason };
}

/**
 * The standing of the device an established session belongs to, as production
 * judges it: listed on its account's roster, not revoked.
 */
export async function judgeDevice(userId: string, deviceId: string): Promise<InitiatorVerdict> {
  known ??= [party(ALICE, ALICE_DEVICE, 0x10), party(BOB, BOB_DEVICE, 0x40)];
  const owner = known.find(p => p.userId === userId);
  if (!owner) return { ok: false, verdict: "unverified", reason: "no verified roster" };
  const roster = owner.roster();
  if (roster.revoked.some(r => r.deviceId === deviceId)) {
    return { ok: false, verdict: "refused", reason: "device-revoked" };
  }
  return roster.devices.some(d => d.deviceId === deviceId)
    ? { ok: true }
    : { ok: false, verdict: "unverified", reason: "not in roster" };
}

/** The private halves as this device stores them: sealed, keyed by id. */
export function prekeyStore(p: Party, wrapKey: Uint8Array, opkPool: PrekeyPool = "msg") {
  const identityRow: DevicePrekeySecretRow = {
    device_id: p.deviceId,
    kind: "identity",
    key_id: "identity",
    pool: null,
    sealed_secret: sealDeviceIdentitySecret(
      {
        ed25519Seed: new Uint8Array(32).fill(9),
        x25519Priv: p.identity.secretKey,
        mlkemSeed: p.identityMlkemSeed,
      },
      wrapKey,
    ),
    created_at: p.credential.createdAt,
    retired_at: null,
    session_suites: null,
  };
  const rows = new Map<string, DevicePrekeySecretRow>([
    [
      `spk:${p.signedPrekey.spkId}`,
      {
        device_id: p.deviceId,
        kind: "spk",
        key_id: p.signedPrekey.spkId,
        pool: null,
        sealed_secret: sealPrekeySecret(
          { x25519Priv: p.spk.secretKey, mlkemSeed: p.spkMlkemSeed },
          wrapKey,
        ),
        created_at: p.signedPrekey.createdAt,
        retired_at: null,
        session_suites: p.signedPrekey.sessionSuites,
      },
    ],
    [
      "opk:opk-1",
      {
        device_id: p.deviceId,
        kind: "opk",
        key_id: "opk-1",
        pool: opkPool,
        sealed_secret: sealPrekeySecret(
          { x25519Priv: p.opk.secretKey, mlkemSeed: p.opkMlkemSeed },
          wrapKey,
        ),
        created_at: p.signedPrekey.createdAt,
        retired_at: null,
        session_suites: null,
      },
    ],
  ]);

  return {
    findIdentity: async () => identityRow,
    findOne: async (_deviceId: string, kind: string, keyId: string) =>
      rows.get(`${kind}:${keyId}`) ?? null,
    /** The repository's verdict on a bootstrap's signed prekey, as this fake sees it. */
    openableSignedPrekey: async (
      _deviceId: string,
      spkId: string,
    ): Promise<SignedPrekeyOpening> => {
      const row = rows.get(`spk:${spkId}`);
      return row ? { kind: "open", row } : { kind: "gone" };
    },
    /** What consuming a one-time prekey looks like from here. */
    consume: (keyId: string) => rows.delete(`opk:${keyId}`),
  };
}

export function freshKeys() {
  let n = 0;
  return {
    ratchet: () => {
      n += 1;
      const x25519Secret = nacl.randomBytes(32);
      const mlkemSeed = nacl.randomBytes(64);
      return {
        x25519Secret,
        x25519Public: nacl.scalarMult.base(x25519Secret),
        mlkemSeed,
        mlkemPublic: MlKem.keygenFromSeed(mlkemSeed).publicKey,
      };
    },
    ephemeral: () => {
      const secret = nacl.randomBytes(32);
      return { secret, public: nacl.scalarMult.base(secret) };
    },
    outer: () => {
      const x25519SecretKey = nacl.randomBytes(32);
      return { x25519SecretKey, x25519PublicKey: nacl.scalarMult.base(x25519SecretKey) };
    },
  };
}
