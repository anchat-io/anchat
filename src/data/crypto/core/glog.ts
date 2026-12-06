/**
 * The group log's primitives in the native crypto core, in the types the app
 * uses: a seal to one key that names nothing (`glog_seal.rs`), Ed25519 key
 * blinding on Tor rend-spec-v3 A.2 for the log's write tokens (`glog_blind.rs`),
 * and the member, owner, index and rejoin key derivations (`glog_keys.rs`).
 * Re-exported by `@/data/crypto/core`; the vectors are
 * `tests/vectors/glog-*.json`.
 */

import { mapCoreError } from "./errors";
import { nativeCore as core } from "./native";

/** A copy-free `ArrayBuffer` for a view that covers its whole buffer; a copy otherwise. */
function ab(bytes: Uint8Array): ArrayBuffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer as ArrayBuffer;
  }
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

const u8 = (b: ArrayBuffer): Uint8Array => new Uint8Array(b);

function call<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    throw mapCoreError(e);
  }
}

const utf8 = new TextEncoder();

// --- the group log: a seal to one key (glog_seal.rs) ---

/** `suite ‖ eph_x25519_pub ‖ mlkem_ct`: what a hybrid seal carries before its box. */
export const SEAL_HEADER_BYTES_HYBRID = 1 + 32 + 1088;
/** `suite ‖ eph_x25519_pub`. */
export const SEAL_HEADER_BYTES_X25519 = 1 + 32;

/** The key a seal is sealed to: hybrid (X25519 + ML-KEM-768) or X25519 alone. */
export type SealRecipient =
  | { form: "hybrid"; x25519Public: Uint8Array; mlkemPublic: Uint8Array }
  | { form: "x25519"; x25519Public: Uint8Array };

/** The key a seal is opened with, in the stored form (the ML-KEM half as its 64-byte seed). */
export type SealOpenKey =
  | { form: "hybrid"; x25519Secret: Uint8Array; mlkemSeed: Uint8Array }
  | { form: "x25519"; x25519Secret: Uint8Array };

/**
 * What an open answers when the bytes are a seal this build reads: the plaintext,
 * or "not mine" (the box does not open under this key: another recipient's, or
 * altered, which a key that cannot open it cannot tell apart). A reader tries many
 * seals; "not mine" is a result, never an error.
 */
export type SealOpening = { mine: true; plaintext: Uint8Array } | { mine: false };

export interface SealToKeyInput {
  label: Uint8Array | string;
  context: Uint8Array;
  recipient: SealRecipient;
  plaintext: Uint8Array;
  /** The whole seal's length: the plaintext is padded inside the box to reach it. */
  classBytes: number;
  /**
   * 32 bytes: the DERANDOMISED form. The same seed, label, context, class and
   * plaintext give the same seal; whoever holds the seed can open it.
   */
  seed?: Uint8Array;
}

const labelBytes = (label: Uint8Array | string): Uint8Array =>
  typeof label === "string" ? utf8.encode(label) : label;

/**
 * Seal `plaintext` to one key: `suite ‖ eph_pub ‖ (mlkem_ct) ‖ secretbox`, exactly
 * `classBytes` long, naming no key, mailbox or kind. Throws
 * `CryptoPlaintextTooLargeError` when it does not fit, `CryptoCoreError`
 * (`InvalidInput`) for a recipient key that is non-canonical, of low order or
 * fails FIPS 203, and `RngHealthCheckError` for the randomised form before the
 * boot check.
 */
export function sealToKey(input: SealToKeyInput): Uint8Array {
  const label = ab(labelBytes(input.label));
  const seed = input.seed ? ab(input.seed) : undefined;
  const { recipient } = input;
  return u8(
    call(() =>
      recipient.form === "hybrid"
        ? core.sealToKeyHybrid(
            label,
            ab(input.context),
            ab(recipient.x25519Public),
            ab(recipient.mlkemPublic),
            ab(input.plaintext),
            input.classBytes,
            seed,
          )
        : core.sealToKeyX25519(
            label,
            ab(input.context),
            ab(recipient.x25519Public),
            ab(input.plaintext),
            input.classBytes,
            seed,
          ),
    ),
  );
}

/**
 * Open a seal with one key. Answers `{ mine: false }` for a seal this key does not
 * open; throws `CryptoSealMalformedError`, `MissingSuiteError` or
 * `UnsupportedSuiteError` for bytes that are not a seal this build reads.
 */
export function openWithKey(input: {
  label: Uint8Array | string;
  context: Uint8Array;
  key: SealOpenKey;
  sealed: Uint8Array;
}): SealOpening {
  const label = ab(labelBytes(input.label));
  const { key } = input;
  let opened;
  try {
    opened =
      key.form === "hybrid"
        ? core.openWithKeyHybrid(
            label,
            ab(input.context),
            ab(key.x25519Secret),
            ab(key.mlkemSeed),
            ab(input.sealed),
          )
        : core.openWithKeyX25519(label, ab(input.context), ab(key.x25519Secret), ab(input.sealed));
  } catch (e) {
    throw mapCoreError(e, "sealed box");
  }
  if (opened.tag === core.SealOpening_Tags.Opened) {
    return { mine: true, plaintext: u8(opened.inner.plaintext) };
  }
  return { mine: false };
}

/** The plaintext bytes a seal of `classBytes` holds in a form. */
export function sealToKeyCapacity(form: "hybrid" | "x25519", classBytes: number): number {
  return call(() => core.sealToKeyCapacity(form === "hybrid", classBytes));
}

// --- the group log: blinded tokens (glog_blind.rs, Tor rend-spec-v3 A.2) ---

/** A `set_gen` as the core takes it: a u64. A number must be a safe non-negative integer. */
function u64(value: number | bigint, what: string): bigint {
  if (typeof value === "bigint") {
    if (value < 0n || value > 0xffffffffffffffffn) throw new Error(`${what} is not a u64`);
    return value;
  }
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${what} is not a u64`);
  return BigInt(value);
}

/** A.2: `h·A` for a 32-byte parameter (clamped in the core). A strict key only. */
export function ed25519BlindPublicKey(publicKey: Uint8Array, param: Uint8Array): Uint8Array {
  return u8(call(() => core.ed25519BlindPublicKey(ab(publicKey), ab(param))));
}

/** A.2: sign with the blinding by `param` of a seed's key; verifies strictly under the blinded key. */
export function ed25519BlindSign(
  seed: Uint8Array,
  param: Uint8Array,
  message: Uint8Array,
): Uint8Array {
  return u8(call(() => core.ed25519BlindSign(ab(seed), ab(param), ab(message))));
}

/** `SHA-512("anchat-glog-token-blind-v1" ‖ log_id ‖ u64be(set_gen) ‖ T ‖ r_m)[..32]`, unclamped. */
export function glogTokenBlindParam(
  logId: Uint8Array,
  setGen: number | bigint,
  tokenBasePublic: Uint8Array,
  rM: Uint8Array,
): Uint8Array {
  const gen = u64(setGen, "set_gen");
  return u8(call(() => core.glogTokenBlindParam(ab(logId), gen, ab(tokenBasePublic), ab(rM))));
}

/** A member's token for a set, `h·T`: what the rekeyer writes, holding no secret of the member. */
export function glogTokenPublic(
  tokenBasePublic: Uint8Array,
  logId: Uint8Array,
  setGen: number | bigint,
  rM: Uint8Array,
): Uint8Array {
  const gen = u64(setGen, "set_gen");
  return u8(call(() => core.glogTokenPublic(ab(tokenBasePublic), ab(logId), gen, ab(rM))));
}

/**
 * Sign with a member's token for a set. `tokenBaseSeed` is the seed of the token
 * base (`glogMemberKeys(ms).tokenBase.seed`, or an invite base); the blinded secret
 * exists only inside the core.
 */
export function glogTokenSign(
  tokenBaseSeed: Uint8Array,
  logId: Uint8Array,
  setGen: number | bigint,
  rM: Uint8Array,
  message: Uint8Array,
): Uint8Array {
  const gen = u64(setGen, "set_gen");
  return u8(call(() => core.glogTokenSign(ab(tokenBaseSeed), ab(logId), gen, ab(rM), ab(message))));
}

// --- the group log: key derivations (glog_keys.rs) -----------

export interface GlogHybridKey {
  x25519Secret: Uint8Array;
  x25519Public: Uint8Array;
  /** The 64-byte FIPS 203 seed `d ‖ z`. */
  mlkemSeed: Uint8Array;
  mlkemPublic: Uint8Array;
}

export interface GlogSigningKey {
  seed: Uint8Array;
  public: Uint8Array;
}

function hybridKey(k: {
  x25519Secret: ArrayBuffer;
  x25519Public: ArrayBuffer;
  mlkemSeed: ArrayBuffer;
  mlkemPublic: ArrayBuffer;
}): GlogHybridKey {
  return {
    x25519Secret: u8(k.x25519Secret),
    x25519Public: u8(k.x25519Public),
    mlkemSeed: u8(k.mlkemSeed),
    mlkemPublic: u8(k.mlkemPublic),
  };
}

const signingKey = (k: { seed: ArrayBuffer; public: ArrayBuffer }): GlogSigningKey => ({
  seed: u8(k.seed),
  public: u8(k.public),
});

/** From a 32-byte member secret: `wrap_kem`, `box_x` and the token base. */
export function glogMemberKeys(memberSecret: Uint8Array): {
  wrapKem: GlogHybridKey;
  boxX: { secret: Uint8Array; public: Uint8Array };
  tokenBase: GlogSigningKey;
} {
  const k = call(() => core.glogMemberKeys(ab(memberSecret)));
  return {
    wrapKem: hybridKey(k.wrapKem),
    boxX: { secret: u8(k.boxX.secret), public: u8(k.boxX.public) },
    tokenBase: signingKey(k.tokenBase),
  };
}

/** From `R_seed` and a 32-byte `log_id`: `owner_sign` and `owner_kem`. */
export function glogOwnerKeys(
  recoverySeed: Uint8Array,
  logId: Uint8Array,
): { ownerSign: GlogSigningKey; ownerKem: GlogHybridKey } {
  const k = call(() => core.glogOwnerKeys(ab(recoverySeed), ab(logId)));
  return { ownerSign: signingKey(k.ownerSign), ownerKem: hybridKey(k.ownerKem) };
}

/** From `R_seed`: `index_kem`, `index_sign` and `rejoin_kem`. */
export function glogRecoveryKeys(recoverySeed: Uint8Array): {
  indexKem: GlogHybridKey;
  indexSign: GlogSigningKey;
  rejoinKem: GlogHybridKey;
} {
  const k = call(() => core.glogRecoveryKeys(ab(recoverySeed)));
  return {
    indexKem: hybridKey(k.indexKem),
    indexSign: signingKey(k.indexSign),
    rejoinKem: hybridKey(k.rejoinKem),
  };
}
