/**
 * The crypto core, in the types the app uses.
 *
 * `Uint8Array` in, `Uint8Array` out; the generated bindings speak `ArrayBuffer`
 * and throw their own error type, and both are translated here and nowhere else.
 *
 * SYNCHRONOUS versus ASYNC is decided by cost, not by taste. A single primitive
 * is microseconds in Rust, and a JSI call returns at once, so those are plain
 * functions: no protocol function turns async for them. A prekey batch and
 * Argon2id are not microseconds; they run on a worker thread inside the core and
 * come back as promises, which is what keeps the JS thread free (the incident
 * behind this design: 90 prekeys drawn on Hermes held every RPC reply for ~5 s).
 *
 * Secrets cross the boundary only where the caller already holds them. A prekey
 * batch never returns a private half, only the sealed blob.
 */

import { WIRE_AEAD_OVERHEAD_BYTES } from "../v2/wireSizes.gen";
import { CryptoAuthenticationError, ErasureInputError, mapCoreError } from "./errors";

// The group log's primitives: a seal to one key, blinded tokens, key derivations.
export * from "./glog";
import { nativeCore as core } from "./native";

export {
  CryptoAuthenticationError,
  CryptoCoreError,
  CryptoCoreUnavailableError,
  CryptoPlaintextTooLargeError,
  CryptoProofError,
  CryptoSealMalformedError,
  ErasureInputError,
  PqC1MismatchError,
  PqEkInvalidError,
  PqEkMismatchError,
  RngHealthCheckError,
} from "./errors";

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

async function callAsync<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw mapCoreError(e);
  }
}

// --- entropy --------------------------------------------------

/** Run the boot-time RNG check in the core. Idempotent once it has passed. */
export function rngHealthCheck(): void {
  call(() => core.rngHealthCheck());
}

/** Throws `RngHealthCheckError` unless the core's boot-time check has passed. */
export function rngRequireHealthy(): void {
  call(() => core.rngRequireHealthy());
}

/** Random bytes from the platform CSPRNG, behind the health gate. */
export function randomBytes(length: number): Uint8Array {
  return call(() => u8(core.randomBytes(length)));
}

// --- X25519 ----------------------------------------------------------------

export function x25519PublicKey(secret: Uint8Array): Uint8Array {
  return call(() => u8(core.x25519PublicKey(ab(secret))));
}

/** The RAW result (all zeros for a low-order point), as tweetnacl's `scalarMult`. */
export function x25519SharedSecret(secret: Uint8Array, peerPublic: Uint8Array): Uint8Array {
  return call(() => u8(core.x25519SharedSecret(ab(secret), ab(peerPublic))));
}

export function x25519Generate(): { secret: Uint8Array; public: Uint8Array } {
  const pair = call(() => core.x25519Generate());
  return { secret: u8(pair.secretKey), public: u8(pair.publicKey) };
}

// --- Ed25519 ---------------------------------------------------------------

export function ed25519PublicKey(seed: Uint8Array): Uint8Array {
  return call(() => u8(core.ed25519PublicKey(ab(seed))));
}

export function ed25519Sign(seed: Uint8Array, message: Uint8Array): Uint8Array {
  return call(() => u8(core.ed25519Sign(ab(seed), ab(message))));
}

export function ed25519GenerateSeed(): Uint8Array {
  return call(() => u8(core.ed25519GenerateSeed()));
}

/**
 * An Ed25519 pair in the shape the app's keys travel in: the 32-byte public key and
 * the 64-byte `secretKey` = `seed ‖ public` (tweetnacl's layout). The core derives
 * the public half; the seed is the only secret in it.
 */
export function ed25519KeyPairFromSeed(seed: Uint8Array): {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
} {
  const publicKey = ed25519PublicKey(seed);
  const secretKey = new Uint8Array(64);
  secretKey.set(seed, 0);
  secretKey.set(publicKey, 32);
  return { publicKey, secretKey };
}

/**
 * Sign with a 64-byte `seed ‖ public` secret key. A key whose two halves disagree
 * is refused: it is a corrupted key, and a signature under a public key that is not
 * the one it carries would verify nowhere.
 */
export function ed25519SignDetached(message: Uint8Array, secretKey: Uint8Array): Uint8Array {
  if (secretKey.length !== 64) throw new Error("bad secret key size");
  const seed = secretKey.subarray(0, 32);
  const publicKey = ed25519PublicKey(seed);
  for (let i = 0; i < 32; i++) {
    if (publicKey[i] !== secretKey[32 + i])
      throw new Error("ed25519 secret key: the public half is not the seed's");
  }
  return ed25519Sign(seed, message);
}

/** Strict RFC 8032. A malformed input is a refusal (`false`), not a throw. */
export function ed25519VerifyStrict(
  signature: Uint8Array,
  message: Uint8Array,
  publicKey: Uint8Array,
): boolean {
  return call(() => core.ed25519VerifyStrict(ab(signature), ab(message), ab(publicKey)));
}

// --- ML-KEM-768 (FIPS 203) -------------------------------------------------

export function mlkem768Keygen(seed: Uint8Array): { publicKey: Uint8Array; secretKey: Uint8Array } {
  const pair = call(() => core.mlkem768Keygen(ab(seed)));
  return { publicKey: u8(pair.publicKey), secretKey: u8(pair.secretKey) };
}

export function mlkem768PublicKeyFromSeed(seed: Uint8Array): Uint8Array {
  return call(() => u8(core.mlkem768PublicKeyFromSeed(ab(seed))));
}

export function mlkem768Encapsulate(publicKey: Uint8Array): {
  cipherText: Uint8Array;
  sharedSecret: Uint8Array;
} {
  const e = call(() => core.mlkem768Encapsulate(ab(publicKey)));
  return { cipherText: u8(e.ciphertext), sharedSecret: u8(e.sharedSecret) };
}

/** Known-answer tests only: the caller supplies the 32 bytes of randomness. */
export function mlkem768EncapsulateDerand(
  publicKey: Uint8Array,
  randomness: Uint8Array,
): { cipherText: Uint8Array; sharedSecret: Uint8Array } {
  const e = call(() => core.mlkem768EncapsulateDerand(ab(publicKey), ab(randomness)));
  return { cipherText: u8(e.ciphertext), sharedSecret: u8(e.sharedSecret) };
}

export function mlkem768Decapsulate(cipherText: Uint8Array, secretKey: Uint8Array): Uint8Array {
  return call(() => u8(core.mlkem768Decapsulate(ab(cipherText), ab(secretKey))));
}

/** Decapsulate with the 64-byte seed the app keeps; the expanded key stays in the core. */
export function mlkem768DecapsulateWithSeed(cipherText: Uint8Array, seed: Uint8Array): Uint8Array {
  return call(() => u8(core.mlkem768DecapsulateWithSeed(ab(cipherText), ab(seed))));
}

// --- suite 2: the braid's incremental ML-KEM-768 -------

/**
 * The key owner's encapsulation key from its 64-byte seed, split as the braid
 * sends it: `header` = `ρ ∥ H(ek)` (64 bytes, H = SHA3-256), `vector` = `t̂` (1152).
 */
export function mlkem768SplitKeyFromSeed(seed: Uint8Array): {
  header: Uint8Array;
  vector: Uint8Array;
} {
  const k = call(() => core.mlkem768SplitKeyFromSeed(ab(seed)));
  return { header: u8(k.header), vector: u8(k.vector) };
}

/**
 * The half that needs only the key's header: the core draws `m` behind the RNG
 * health gate and answers `m` and `c1`. `m` is kept until `c2` is made, then
 * erased; `K` is not given here, only by `mlkem768Encapsulate2`, after the
 * whole key is checked.
 */
export function mlkem768Encapsulate1(header: Uint8Array): { m: Uint8Array; c1: Uint8Array } {
  const h = call(() => core.mlkem768Encapsulate1(ab(header)));
  return { m: u8(h.m), c1: u8(h.c1) };
}

/** `(ρ, H(ek), m) → c1` with `m` supplied. Known-answer tests only. */
export function mlkem768Encapsulate1Derand(header: Uint8Array, m: Uint8Array): Uint8Array {
  return call(() => u8(core.mlkem768Encapsulate1Derand(ab(header), ab(m))));
}

/**
 * `(ρ, H(ek), t̂, m, c1) → (c2, K)`, once the whole key is held, after checking it:
 * `PqEkMismatchError` when `t̂` with `ρ` does not hash to the header's `H(ek)`,
 * `PqEkInvalidError` when FIPS 203's encapsulation-key check refuses the key,
 * `PqC1MismatchError` when `c1` is not the one this header and `m` make. The two
 * halves with one `m` are one FIPS 203 `Encaps_internal(ek, m)`.
 */
export function mlkem768Encapsulate2(
  header: Uint8Array,
  vector: Uint8Array,
  m: Uint8Array,
  c1: Uint8Array,
): { c2: Uint8Array; sharedSecret: Uint8Array } {
  const h = call(() => core.mlkem768Encapsulate2(ab(header), ab(vector), ab(m), ab(c1)));
  return { c2: u8(h.c2), sharedSecret: u8(h.sharedSecret) };
}

/**
 * The key owner's decapsulation of `c1 ∥ c2` with its 64-byte seed (implicit
 * rejection: a wrong ciphertext is another `K`, never an error). The expanded key
 * stays in the core and is wiped there.
 */
export function mlkem768DecapsulateParts(
  c1: Uint8Array,
  c2: Uint8Array,
  seed: Uint8Array,
): Uint8Array {
  return call(() => u8(core.mlkem768DecapsulateParts(ab(c1), ab(c2), ab(seed))));
}

// --- suite 2: the erasure code -----------------------

/** One codeword of a stream: its index (0 … 65535) and its 192 bytes. */
export interface RsCodeword {
  index: number;
  chunk: Uint8Array;
}

const RS_CHUNK_BYTES = 192;
const RS_MAX_DATA_CHUNKS = 7;

/**
 * Held here, before the bindings: they lower a JS number to `u16` / `u32` by a cast
 * that wraps (65536 becomes 0, NaN 0, 1.5 1). An index is an integer in
 * 0 … 65535, `k` an integer in 1 … 7; anything else is refused by name.
 */
function requireIndex(index: unknown, what: string): number {
  if (!Number.isInteger(index) || (index as number) < 0 || (index as number) > 0xffff) {
    throw new ErasureInputError(`${what} must be an integer in 0 … 65535, got ${String(index)}`);
  }
  return index as number;
}

/**
 * Codeword `index` of the stream whose data is `data` (`k × 192` bytes, `k` 1 … 7):
 * systematic Reed-Solomon over GF(2¹⁶); for `index < k` the data chunk itself.
 */
export function rsEncode(data: Uint8Array, index: number): Uint8Array {
  const at = requireIndex(index, "a codeword index");
  if (
    !(data instanceof Uint8Array) ||
    data.length === 0 ||
    data.length % RS_CHUNK_BYTES !== 0 ||
    data.length / RS_CHUNK_BYTES > RS_MAX_DATA_CHUNKS
  ) {
    throw new ErasureInputError(
      `a stream is 1 … ${RS_MAX_DATA_CHUNKS} chunks of ${RS_CHUNK_BYTES} bytes, got ${String(data?.length)}`,
    );
  }
  return call(() => u8(core.rsEncode(ab(data), at)));
}

/**
 * The `k × 192` data bytes of a stream from exactly `k` codewords with distinct
 * indices, in any order. Which codewords to keep is the caller's; a decode
 * says nothing about the content (the header AEAD, `H(ek)` and `mac_e` do).
 */
export function rsDecode(k: number, codewords: readonly RsCodeword[]): Uint8Array {
  if (!Number.isInteger(k) || k < 1 || k > RS_MAX_DATA_CHUNKS) {
    throw new ErasureInputError(
      `k must be an integer in 1 … ${RS_MAX_DATA_CHUNKS}, got ${String(k)}`,
    );
  }
  const lowered = codewords.map(c => {
    const index = requireIndex(c.index, "a codeword index");
    if (!(c.chunk instanceof Uint8Array) || c.chunk.length !== RS_CHUNK_BYTES) {
      throw new ErasureInputError(`a codeword is ${RS_CHUNK_BYTES} bytes`);
    }
    return { index, chunk: ab(c.chunk) };
  });
  return call(() => u8(core.rsDecode(k, lowered)));
}

// --- authenticated encryption ----------------------------------------------

/** `nacl.secretbox`: `tag || ciphertext`. */
export function secretboxSeal(key: Uint8Array, nonce: Uint8Array, message: Uint8Array): Uint8Array {
  return call(() => u8(core.secretboxSeal(ab(key), ab(nonce), ab(message))));
}

/** Throws `CryptoAuthenticationError` when the tag does not verify. */
export function secretboxOpen(key: Uint8Array, nonce: Uint8Array, box: Uint8Array): Uint8Array {
  return call(() => u8(core.secretboxOpen(ab(key), ab(nonce), ab(box))));
}

/**
 * `nacl.secretbox.open`'s contract, for the call sites that were written to it: the
 * plaintext, or `null` when the box does not open (a failed tag, or a box too short
 * to hold one). A key or nonce of the wrong length THROWS, as tweetnacl threw, and so
 * does anything that is not an authentication failure: "does not open" is the only
 * fact turned into `null`.
 */
export function secretboxOpenOrNull(
  key: Uint8Array,
  nonce: Uint8Array,
  box: Uint8Array,
): Uint8Array | null {
  if (key.length !== 32) throw new Error("bad key size");
  if (nonce.length !== 24) throw new Error("bad nonce size");
  if (box.length < WIRE_AEAD_OVERHEAD_BYTES) return null;
  try {
    return secretboxOpen(key, nonce, box);
  } catch (e) {
    if (e instanceof CryptoAuthenticationError) return null;
    throw e;
  }
}

// --- the local sealed blob --------------------------------------

/**
 * Seal `data` in secretStore's one local format: `suite ‖ nonce ‖ secretbox(suite
 * ‖ data)`, a fresh nonce from the core's CSPRNG. RAW bytes; the caller encodes.
 * `suite` is the registry's (`suiteByte`); the core knows only that zero is none.
 */
export function localBlobSeal(wrapKey: Uint8Array, suite: number, data: Uint8Array): Uint8Array {
  return call(() => u8(core.localBlobSeal(ab(wrapKey), suite, ab(data))));
}

/** Known-answer tests only: the nonce is supplied. */
export function localBlobSealDerand(
  wrapKey: Uint8Array,
  suite: number,
  nonce: Uint8Array,
  data: Uint8Array,
): Uint8Array {
  return call(() => u8(core.localBlobSealDerand(ab(wrapKey), suite, ab(nonce), ab(data))));
}

/**
 * Open a local blob. A caller asks the registry whether the OUTER suite is
 * readable first (`requireKnownSuite`): that is the app's fact and is answered
 * before the box is touched. Throws `MissingSuiteError`, `CryptoAuthenticationError`
 * or `SuiteMismatchError` by name.
 */
export function localBlobOpen(
  wrapKey: Uint8Array,
  blob: Uint8Array,
  what = "sealed blob",
): { suite: number; data: Uint8Array } {
  let opened;
  try {
    opened = core.localBlobOpen(ab(wrapKey), ab(blob));
  } catch (e) {
    // `what` names the object in the suite errors ("sealed secret", "sealed session").
    throw mapCoreError(e, what);
  }
  return { suite: opened.suite, data: u8(opened.data) };
}

// --- hashes, MACs, key derivation ------------------------------------------

export function sha256(data: Uint8Array): Uint8Array {
  return u8(call(() => core.sha256(ab(data))));
}

export function sha512(data: Uint8Array): Uint8Array {
  return u8(call(() => core.sha512(ab(data))));
}

export function hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array {
  return u8(call(() => core.hmacSha256(ab(key), ab(data))));
}

export function hmacSha512(key: Uint8Array, data: Uint8Array): Uint8Array {
  return u8(call(() => core.hmacSha512(ab(key), ab(data))));
}

const utf8 = new TextEncoder();

/**
 * HKDF-SHA256 (RFC 5869). An absent or empty `salt` is the RFC's "no salt"
 * (HashLen zeros); a string `info` is its UTF-8 bytes.
 */
export function hkdfSha256(
  ikm: Uint8Array,
  salt: Uint8Array | string | undefined,
  info: Uint8Array | string | undefined,
  length: number,
): Uint8Array {
  const saltBytes = typeof salt === "string" ? utf8.encode(salt) : (salt ?? new Uint8Array(0));
  const infoBytes = typeof info === "string" ? utf8.encode(info) : (info ?? new Uint8Array(0));
  return u8(call(() => core.hkdfSha256(ab(ikm), ab(saltBytes), ab(infoBytes), length)));
}

// --- P-256 (the device keys' signatures: verification only) -------------------

/** `r ‖ s` over a DIGEST, against a SEC1 public key. Malformed input is `false`. */
export function p256VerifyRaw(
  signature: Uint8Array,
  hash: Uint8Array,
  publicKey: Uint8Array,
): boolean {
  return call(() => core.p256VerifyRaw(ab(signature), ab(hash), ab(publicKey)));
}

/** An ASN.1 DER signature over a DIGEST. Malformed input is `false`. */
export function p256VerifyDer(
  signature: Uint8Array,
  hash: Uint8Array,
  publicKey: Uint8Array,
): boolean {
  return call(() => core.p256VerifyDer(ab(signature), ab(hash), ab(publicKey)));
}

/** A DER signature spelt as `r ‖ s`. Throws `CryptoCoreError` if it is not one. */
export function p256SignatureDerToRaw(signature: Uint8Array): Uint8Array {
  return u8(call(() => core.p256SignatureDerToRaw(ab(signature))));
}

// --- the App Lock PIN's point for the Secure Enclave (pin.rs) ------------------

/**
 * The PIN's P-256 scalar (32 bytes) from its 32-byte Argon2id key: RFC 9380
 * hash_to_field over the group order, DST `anchat-pin-scalar-v1`. Throws
 * `CryptoCoreError` (`InvalidInput`) for a zero scalar.
 */
export function pinScalar(pinKey: Uint8Array): Uint8Array {
  return u8(call(() => core.pinScalar(ab(pinKey))));
}

/**
 * `scalar·G`, SEC1 uncompressed (65 bytes). Throws `CryptoCoreError`
 * (`InvalidInput`) for zero or a value not below the group order.
 */
export function p256PublicPoint(scalar: Uint8Array): Uint8Array {
  return u8(call(() => core.p256PublicPoint(ab(scalar))));
}

// --- RFC 9497 VOPRF (the directory) and the token inputs, ristretto255-SHA512 (voprf.rs) --- // gitleaks:allow

/** One element's client state between the request and the answer (VOPRF or POPRF). The blind never leaves the device. */
export interface VoprfBlind {
  blind: Uint8Array;
  blindedElement: Uint8Array;
}

/** The intro token's input: `"anchat-intro-token-v1" ‖ u32be(keyEpoch) ‖ nonce` (57 bytes). */
export function introTokenInput(keyEpoch: number, nonce: Uint8Array): Uint8Array {
  return u8(call(() => core.introTokenInput(keyEpoch, ab(nonce))));
}

/** `"anchat-lookup-token-v1" ‖ u32be(keyEpoch) ‖ nonce` (58 bytes). */
export function lookupTokenInput(keyEpoch: number, nonce: Uint8Array): Uint8Array {
  return u8(call(() => core.lookupTokenInput(keyEpoch, ab(nonce))));
}

/** RFC 9497 Blind, the blind from the core's gated CSPRNG (`RngHealthCheckError` before the boot check). */
export function voprfBlind(input: Uint8Array): VoprfBlind {
  const b = call(() => core.voprfBlind(ab(input)));
  return { blind: u8(b.blind), blindedElement: u8(b.blindedElement) };
}

/** Known-answer tests only: the blind is supplied. */
export function voprfBlindDerand(input: Uint8Array, blind: Uint8Array): VoprfBlind {
  const b = call(() => core.voprfBlindDerand(ab(input), ab(blind)));
  return { blind: u8(b.blind), blindedElement: u8(b.blindedElement) };
}

/**
 * RFC 9497 Finalize for a batch: the DLEQ proof is checked against `publicKey`
 * before any output exists. Throws `CryptoProofError` for a proof that does not
 * verify, `CryptoCoreError` `AnswerMalformed` for an answer that does not decode,
 * and `CryptoCoreError` `InvalidInput` for the caller's own state.
 */
export function voprfFinalizeBatch(
  publicKey: Uint8Array,
  inputs: Uint8Array[],
  blinds: Uint8Array[],
  blinded: Uint8Array[],
  evaluated: Uint8Array[],
  proof: Uint8Array,
): Uint8Array[] {
  const outputs = call(() =>
    core.voprfFinalizeBatch(
      ab(publicKey),
      inputs.map(ab),
      blinds.map(ab),
      blinded.map(ab),
      evaluated.map(ab),
      ab(proof),
    ),
  );
  return outputs.map(u8);
}

// --- the blind tokens: RFC 9497 POPRF, ristretto255-SHA512 (poprf.rs) -----

/**
 * RFC 9497 §3.3.3 Blind under the pinned root `publicKey` for the `info` the
 * caller chose (the epoch's), the blind from the core's gated CSPRNG. Refuses
 * (`CryptoCoreError` `InvalidInput`) an input outside 1..65535 bytes, a key that
 * is not a canonical non-identity element, and an info that tweaks it to the
 * identity.
 */
export function poprfBlind(input: Uint8Array, info: Uint8Array, publicKey: Uint8Array): VoprfBlind {
  const b = call(() => core.poprfBlind(ab(input), ab(info), ab(publicKey)));
  return { blind: u8(b.blind), blindedElement: u8(b.blindedElement) };
}

/** Known-answer tests only: the blind is supplied. */
export function poprfBlindDerand(
  input: Uint8Array,
  info: Uint8Array,
  publicKey: Uint8Array,
  blind: Uint8Array,
): VoprfBlind {
  const b = call(() => core.poprfBlindDerand(ab(input), ab(info), ab(publicKey), ab(blind)));
  return { blind: u8(b.blind), blindedElement: u8(b.blindedElement) };
}

/** `tweakedKey = publicKey + HashToScalar(framed info)·G`: what a proof for `info` is verified against. */
export function poprfTweakedKey(publicKey: Uint8Array, info: Uint8Array): Uint8Array {
  return u8(call(() => core.poprfTweakedKey(ab(publicKey), ab(info))));
}

/**
 * RFC 9497 §3.3.3 Finalize for a batch: the DLEQ proof is checked against the
 * tweaked key of the pinned root `publicKey` under `info` before any output
 * exists. Throws `CryptoProofError` for a proof that does not verify (another
 * root, another info, an altered answer), `CryptoCoreError` `AnswerMalformed` for
 * an answer that does not decode, and `CryptoCoreError` `InvalidInput` for the
 * caller's own state.
 */
export function poprfFinalizeBatch(
  publicKey: Uint8Array,
  info: Uint8Array,
  inputs: Uint8Array[],
  blinds: Uint8Array[],
  blinded: Uint8Array[],
  evaluated: Uint8Array[],
  proof: Uint8Array,
): Uint8Array[] {
  const outputs = call(() =>
    core.poprfFinalizeBatch(
      ab(publicKey),
      ab(info),
      inputs.map(ab),
      blinds.map(ab),
      blinded.map(ab),
      evaluated.map(ab),
      ab(proof),
    ),
  );
  return outputs.map(u8);
}

/** `poprfFinalizeBatch` of one element. */
export function poprfFinalize(
  publicKey: Uint8Array,
  info: Uint8Array,
  input: Uint8Array,
  blind: Uint8Array,
  blinded: Uint8Array,
  evaluated: Uint8Array,
  proof: Uint8Array,
): Uint8Array {
  return u8(
    call(() =>
      core.poprfFinalize(
        ab(publicKey),
        ab(info),
        ab(input),
        ab(blind),
        ab(blinded),
        ab(evaluated),
        ab(proof),
      ),
    ),
  );
}

export interface Argon2idParams {
  /** Memory, KiB. */
  memoryKib: number;
  /** Passes. */
  passes: number;
  /** Lanes. */
  lanes: number;
  /** Argon2 version (0x13 = 1.3). */
  version: number;
  /** Output length, bytes. */
  tagLength: number;
}

export interface ScryptParams {
  /** N itself, a power of two (the SDK's default is 2 ** 18). */
  n: number;
  r: number;
  p: number;
  /** The derived key's length in bytes. */
  length: number;
}

/**
 * scrypt (RFC 7914) on a worker thread inside the core; the JS thread only awaits.
 * Refused by name (`CryptoCoreError` of kind `KdfParams`, which says the bound) past
 * N 2^20, r 32, p 16, 1 GiB of memory or a 1024-byte output.
 */
export async function scrypt(
  password: Uint8Array,
  salt: Uint8Array,
  params: ScryptParams,
): Promise<Uint8Array> {
  const key = await callAsync(() =>
    core.scrypt(ab(password), ab(salt), BigInt(params.n), params.r, params.p, params.length),
  );
  return u8(key);
}

/**
 * PBKDF2-HMAC-SHA512 (RFC 8018) on a worker thread inside the core; the JS thread
 * only awaits (the BIP-39 seed, `MnemonicManager.mnemonicToSeed`).
 * Refused by name (`KdfParams`) past 1_000_000 iterations or a 1024-byte output.
 */
export async function pbkdf2HmacSha512(
  password: Uint8Array,
  salt: Uint8Array,
  iterations: number,
  length: number,
): Promise<Uint8Array> {
  const key = await callAsync(() =>
    core.pbkdf2HmacSha512(ab(password), ab(salt), iterations, length),
  );
  return u8(key);
}

/** Argon2id on a worker thread inside the core; the JS thread only awaits. */
export async function argon2id(
  password: Uint8Array,
  salt: Uint8Array,
  params: Argon2idParams,
): Promise<Uint8Array> {
  const tag = await callAsync(() =>
    core.argon2id(
      ab(password),
      ab(salt),
      params.memoryKib,
      params.passes,
      params.lanes,
      params.version,
      params.tagLength,
    ),
  );
  return u8(tag);
}

// --- prekeys --------------------------------------------------------

export interface SealedPrekeyDraw {
  keyId: string;
  x25519Public: Uint8Array;
  mlkemPublic: Uint8Array;
  /**
   * A local blob, `suite ‖ nonce ‖ secretbox(suite ‖ x25519_priv ‖ mlkem_seed)`:
   * what `secretStore` base64-encodes into `device_prekey_secrets.sealed_secret`.
   * The private halves exist only inside the core and are zeroized there.
   */
  sealedSecret: Uint8Array;
}

/**
 * Draw `keyIds.length` prekeys on a worker thread, sealing each one's private
 * halves under `wrapKey` as a local blob of `suite`. Throws `RngHealthCheckError`
 * if the boot-time check has not passed.
 */
export async function generateSealedPrekeys(
  wrapKey: Uint8Array,
  keyIds: string[],
  suite: number,
): Promise<SealedPrekeyDraw[]> {
  const drawn = await callAsync(() => core.generateSealedPrekeys(ab(wrapKey), keyIds, suite));
  return drawn.map(p => ({
    keyId: p.keyId,
    x25519Public: u8(p.x25519Public),
    mlkemPublic: u8(p.mlkemPublic),
    sealedSecret: u8(p.sealedSecret),
  }));
}
