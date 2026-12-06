/**
 * `I_dev` — the three keypairs a device is, and the account-signed
 * credential that binds them.
 *
 * THREE INDEPENDENT KEYPAIRS, NOT ONE REUSED
 *
 * Ed25519 signs, X25519 does Diffie-Hellman, ML-KEM-768 encapsulates. It is
 * mathematically possible to derive an X25519 key from an Ed25519 one — the
 * curves are birationally equivalent — and it is a standard footgun: the same
 * secret scalar then serves both a signing oracle and a key-agreement oracle,
 * and attacks that are harmless against one become live against the other.
 * The protocol forbids it explicitly. Three separate draws, three separate secrets.
 *
 * GENERATED, NOT DERIVED — the opposite of `I_acct`
 *
 * `I_acct` derives from the seed because it is an identity that must survive a
 * restore. Device keys must NOT: they are what makes losing a device
 * lose only that device's sessions rather than the account. A device key
 * re-derivable from the seed would make every device's session material
 * recoverable from a single backup phrase — which is the property the design
 * takes care to avoid for prekeys, for the same reason.
 *
 * Every draw goes through the boot-time RNG gate. A device whose
 * entropy source is broken must not mint an identity it will then publish.
 */

import { requireHealthyRng } from "../rng/healthCheck";
import { canonicalDeviceCredential, type DeviceCredentialFields } from "./canonical";
import { signWithAccountIdentity, type AccountIdentityKeyPair } from "./accountIdentity";
import {
  ed25519KeyPairFromSeed,
  mlkem768Keygen,
  randomBytes,
  x25519PublicKey,
} from "@/data/crypto/core";

const ED25519_SEED_BYTES = 32;
const X25519_SECRET_BYTES = 32;
const MLKEM_SEED_BYTES = 64;

interface DeviceKeyPairs {
  /**
   * `secretKey` is the 64-byte form (seed ‖ public). `seed` is the
   * 32 bytes that produced it — that is what gets sealed, because a 32-byte
   * seed rebuilds the pair exactly and halves what sits at rest.
   */
  ed25519: { publicKey: Uint8Array; secretKey: Uint8Array; seed: Uint8Array };
  x25519: { publicKey: Uint8Array; secretKey: Uint8Array };
  /**
   * The ML-KEM keypair, plus the 64-byte seed it came from. The SEED is what
   * gets persisted: keygen is deterministic in it, so 64 bytes stand in
   * for the 2400-byte secret key and the pair is rebuilt on demand.
   */
  mlkem: { publicKey: Uint8Array; secretKey: Uint8Array; seed: Uint8Array };
}

/**
 * The one CSPRNG path every v2 secret is drawn from: the native core's, behind the
 * RNG gate. Exported so the join nonces and the recovery key/words draw from
 * the same auditable source as the device keys, not from a second one.
 */
export { randomBytes };

/**
 * Draw a fresh device identity. Three independent secrets from three
 * independent draws.
 *
 * The randomness is drawn HERE, from the core, rather than left to a
 * library's own `keyPair()`, so there is one auditable source and the RNG gate
 * provably covers it.
 */
export function generateDeviceKeys(): DeviceKeyPairs {
  requireHealthyRng();

  const edSeed = randomBytes(ED25519_SEED_BYTES);
  const ed = ed25519KeyPairFromSeed(edSeed);
  const x25519Secret = randomBytes(X25519_SECRET_BYTES);
  const x = { publicKey: x25519PublicKey(x25519Secret), secretKey: x25519Secret };
  const mlkemSeed = randomBytes(MLKEM_SEED_BYTES);
  const mk = mlkem768Keygen(mlkemSeed);

  return {
    ed25519: { publicKey: ed.publicKey, secretKey: ed.secretKey, seed: edSeed },
    x25519: { publicKey: x.publicKey, secretKey: x.secretKey },
    mlkem: { publicKey: mk.publicKey, secretKey: mk.secretKey, seed: mlkemSeed },
  };
}

/** Rebuild the Ed25519 signing pair from its stored 32-byte seed. */
export function ed25519FromSeed(seed: Uint8Array): {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
} {
  if (seed.length !== ED25519_SEED_BYTES) {
    throw new Error(
      `ed25519FromSeed: seed must be ${ED25519_SEED_BYTES} bytes, got ${seed.length}`,
    );
  }
  const kp = ed25519KeyPairFromSeed(seed);
  return { publicKey: kp.publicKey, secretKey: kp.secretKey };
}

export interface SignedDeviceCredential extends DeviceCredentialFields {
  /** `I_acct` over the canonical credential. */
  accountSig: Uint8Array;
}

/**
 * Bind a device's three public keys into one account-signed credential.
 *
 * ONE signature over ALL THREE keys plus the device id and the validity
 * window. Separate per-key signatures would allow mix-and-match: take the
 * X25519 from one credential and the ML-KEM from another and present the
 * result as a device. The single signature makes any such splice invalid.
 */
export function signDeviceCredential(
  fields: DeviceCredentialFields,
  accountIdentity: AccountIdentityKeyPair,
): SignedDeviceCredential {
  const message = canonicalDeviceCredential(fields);
  return { ...fields, accountSig: signWithAccountIdentity(message, accountIdentity) };
}
