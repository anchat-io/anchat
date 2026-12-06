/**
 * What the native crypto core can fail with, one class per fact.
 *
 * The Rust side keeps its failures apart (`native/crypto-core/src/error.rs`) and
 * so does this: a source that was CHECKED and failed is not a source nobody
 * checked; a tag that did not verify is not a malformed input; a build without
 * the core is not a fault inside it. The log line and the screen say which.
 */

import { declinedSuiteError, MissingSuiteError, SuiteMismatchError } from "../v2/cipherSuite";

/** The build has no crypto core, or not the one this code was written against. */
export class CryptoCoreUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "CryptoCoreUnavailableError";
  }
}

/**
 * The boot-time RNG gate refused: the check ran and the source
 * failed it, or key material was asked for before the check had passed.
 */
export class RngHealthCheckError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`RNG health check failed: ${reason}`);
    this.name = "RngHealthCheckError";
    this.reason = reason;
  }
}

type CoreFaultKind =
  | "RngFailed"
  | "InvalidLength"
  | "InvalidInput"
  | "KdfParams"
  | "Internal"
  | "AnswerMalformed"
  | "SuiteUnsupported";

/** A refusal or fault inside the core that is none of the more specific classes. */
export class CryptoCoreError extends Error {
  readonly kind: CoreFaultKind;
  constructor(kind: CoreFaultKind, message: string) {
    super(message);
    this.name = "CryptoCoreError";
    this.kind = kind;
  }
}

/** An AEAD tag did not verify: the wrong key, or the bytes were altered. */
export class CryptoAuthenticationError extends Error {
  constructor() {
    super("authentication failed");
    this.name = "CryptoAuthenticationError";
  }
}

/**
 * A VOPRF answer decoded, and its DLEQ proof does not verify under the pinned
 * public key: the server evaluated under another key, or the answer was
 * altered. Not `CryptoCoreError` `AnswerMalformed`, an answer that does not
 * decode: a server that misbehaved is not one that misspoke.
 */
export class CryptoProofError extends Error {
  constructor() {
    super("the VOPRF proof does not verify under the pinned public key");
    this.name = "CryptoProofError";
  }
}

/**
 * A plaintext that does not fit the class a `sealToKey` was asked for: the
 * caller chose a class too small for what it seals. Not a malformed input and not a
 * fault, so its own class, with both numbers.
 */
export class CryptoPlaintextTooLargeError extends Error {
  readonly length: number;
  readonly capacity: number;
  constructor(length: number, capacity: number) {
    super(`a plaintext of ${length} bytes does not fit its class, which holds ${capacity}`);
    this.name = "CryptoPlaintextTooLargeError";
    this.length = length;
    this.capacity = capacity;
  }
}

/**
 * Sealed bytes no sealer of this build makes (`openWithKey`): too short, a
 * non-canonical or degenerate ephemeral key, or a pad inside an authenticated box
 * that is not the one encoding of its data. Never "not mine", which `openWithKey`
 * answers as a result, not as an error.
 */
export class CryptoSealMalformedError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`sealed bytes are malformed: ${reason}`);
    this.name = "CryptoSealMalformedError";
    this.reason = reason;
  }
}

/**
 * Suite 2's braid (`pq-ek-mismatch`): the encapsulation key's
 * vector `t̂`, hashed with `ρ`, is not the `H(ek)` its header announced. The key
 * that arrived is not the key that was named; no `c2` is made to it.
 */
export class PqEkMismatchError extends Error {
  readonly reason = "pq-ek-mismatch";
  constructor() {
    super("the ML-KEM key vector does not hash to the header's H(ek) [pq-ek-mismatch]");
    this.name = "PqEkMismatchError";
  }
}

/**
 * Suite 2's braid (`pq-ek-invalid`): the whole encapsulation key fails FIPS
 * 203's encapsulation-key check. Apart from `PqEkMismatchError`: a key announced
 * honestly that no key generation makes.
 */
export class PqEkInvalidError extends Error {
  readonly reason = "pq-ek-invalid";
  constructor() {
    super("the ML-KEM encapsulation key fails the FIPS 203 check [pq-ek-invalid]");
    this.name = "PqEkInvalidError";
  }
}

/**
 * Suite 2's braid: the `c1` already sent is not the one this
 * header and `m` make, so a `c2` would complete another exchange than the one in
 * flight. No `c2` and no `K` are given.
 */
export class PqC1MismatchError extends Error {
  readonly reason = "pq-c1-mismatch";
  constructor() {
    super("the c1 sent is not the one this ML-KEM key header and m make [pq-c1-mismatch]");
    this.name = "PqC1MismatchError";
  }
}

/**
 * An argument of the erasure code that is not one: an index outside
 * 0 … 65535 or not an integer, a `k` outside 1 … 7, a chunk that is not 192 bytes, a
 * stream that is not whole chunks. Refused in the facade before the bindings, which
 * would wrap the number silently.
 */
export class ErasureInputError extends Error {
  constructor(message: string) {
    super(`erasure code: ${message}`);
    this.name = "ErasureInputError";
  }
}

/** The shape of a `CoreError` as the generated bindings throw it. */
interface UniffiCoreError {
  tag: string;
  inner?: Record<string, unknown>;
}

const CORE_ERROR_TAGS = new Set([
  "RngUnhealthy",
  "RngNotChecked",
  "RngFailed",
  "InvalidLength",
  "InvalidInput",
  "AuthenticationFailed",
  "MissingSuite",
  "SuiteMismatch",
  "KdfParams",
  "Internal",
  "ProofInvalid",
  "AnswerMalformed",
  "PlaintextTooLarge",
  "SealMalformed",
  "SuiteUnsupported",
  "PqEkMismatch",
  "PqEkInvalid",
  "PqC1Mismatch",
]);

/** The generated errors name their enum here; `FileCryptoError` shares tags with this one. */
const TYPE_NAME = Symbol.for("typeName");

function isCoreError(e: unknown): e is UniffiCoreError {
  return (
    typeof e === "object" &&
    e !== null &&
    (e as Record<symbol, unknown>)[TYPE_NAME] !== "FileCryptoError" &&
    typeof (e as { tag?: unknown }).tag === "string" &&
    CORE_ERROR_TAGS.has((e as { tag: string }).tag)
  );
}

/**
 * Translate a `CoreError` thrown by the bindings. Anything else (a panic the
 * runtime reports as its own error, a TypeError from an argument that could not
 * be lowered) is a bug in the caller or in the bindings and passes through
 * unchanged: nothing is swallowed and nothing is relabelled as a crypto fault.
 */
export function mapCoreError(e: unknown, what = "sealed blob"): unknown {
  if (!isCoreError(e)) return e;
  const inner = e.inner ?? {};
  const reason = typeof inner.reason === "string" ? inner.reason : "";
  switch (e.tag) {
    case "RngUnhealthy":
      return new RngHealthCheckError(reason);
    case "RngNotChecked":
      return new RngHealthCheckError("keygen attempted before the boot-time check passed");
    case "AuthenticationFailed":
      return new CryptoAuthenticationError();
    case "ProofInvalid":
      return new CryptoProofError();
    // The suite facts keep the app's own classes (cipherSuite.ts): a blob that
    // names no suite, and one whose two copies of it disagree, are named so.
    case "MissingSuite":
      return new MissingSuiteError(what);
    case "SuiteMismatch":
      return new SuiteMismatchError(what, Number(inner.declared), Number(inner.bound));
    // The core reads only the suites it implements; the registry says which fact
    // a declined one is: unknown to this build, or a session suite on an object
    // that is never a session's (`SuiteScopeError`). A suite
    // this build reads on every object, declined, is the core and the registry
    // disagreeing: a fault, named as one.
    case "SuiteUnsupported":
      return (
        declinedSuiteError(Number(inner.suite), what) ??
        new CryptoCoreError(
          "SuiteUnsupported",
          `the core declined cipher suite ${String(inner.suite)}, which this build reads on every object`,
        )
      );
    case "PqEkMismatch":
      return new PqEkMismatchError();
    case "PqEkInvalid":
      return new PqEkInvalidError();
    case "PqC1Mismatch":
      return new PqC1MismatchError();
    case "PlaintextTooLarge":
      return new CryptoPlaintextTooLargeError(Number(inner.length), Number(inner.capacity));
    case "SealMalformed":
      return new CryptoSealMalformedError(reason);
    case "InvalidLength":
      return new CryptoCoreError(
        "InvalidLength",
        `${String(inner.what)} must be ${String(inner.expected)} bytes, got ${String(inner.got)}`,
      );
    // `AnswerMalformed` (a server's VOPRF answer that does not decode) keeps its
    // own kind, never `InvalidInput`, which is the caller's own argument.
    case "RngFailed":
    case "InvalidInput":
    case "KdfParams":
    case "Internal":
    case "AnswerMalformed":
      return new CryptoCoreError(e.tag, reason);
    default:
      return e;
  }
}
