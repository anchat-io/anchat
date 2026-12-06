import wireSizes from "./wireSizes.json";

/**
 * WHICH PRIMITIVES PRODUCED THIS CIPHERTEXT.
 *
 * Every ciphertext AnChat writes names its cipher suite, and a reader that does
 * not know that suite says so by name instead of failing to decrypt.
 *
 * WHY THIS EXISTS, AND WHY IT HAD TO EXIST BEFORE THE FIRST USER
 *
 * A primitive is replaced eventually — ML-KEM-768 is superseded, a curve is
 * broken, the group path moves to MLS. Without a suite on the wire, every such
 * change leaves exactly two options: abandon every stored message, or keep the
 * old code path alive forever beside the new one. The second is how a codebase
 * acquires permanent legacy, and this one carried that scar (v1 crypto stayed
 * beside v2 until it was deleted).
 *
 * With a suite id, an old ciphertext stays readable by a reader that recognises
 * its suite, and a new ciphertext is written under the current one. The archive
 * and the protocol stop being the same decision.
 *
 * IT IS NOT THE PAYLOAD VERSION, AND BOTH ARE KEPT
 *
 * `v` in a payload describes its STRUCTURE — which fields exist and what shape
 * they have. The suite describes the PRIMITIVES that produced the bytes those
 * fields carry. They move independently: a field can be added without touching
 * a single algorithm, and ML-KEM-768 can become ML-KEM-1024 without moving a
 * field. Collapsing them into one number would mean bumping the parser for a
 * cryptographic change and re-auditing crypto for a parser change. TLS and MLS
 * keep them separate for the same reason.
 *
 * DECLARED, NOT NEGOTIATED — AND THE CONDITION ON THAT
 *
 * The sender picks the suite; there is no negotiation, so there is no downgrade
 * dance to attack. Tampering with the id in flight does not weaken anything: the
 * receiver would select different algorithms, and the ciphertext would not
 * authenticate under them. That makes tampering a denial of service, which the
 * transport already permits by dropping the message.
 *
 * THIS STOPS BEING TRUE THE DAY TWO SUITES ARE ACCEPTED AT ONCE. At that point a
 * sender can be steered toward the weaker one, and the choice must be bound into
 * something both parties authenticate — for pairwise sessions that is PQXDH's
 * transcript hash, which already exists and would simply gain this field.
 * Do not add a second acceptable suite without doing that.
 *
 * THAT CONDITION IS NOW MET. Until then no signature,
 * AAD or transcript covered the suite, so it was a label an in-flight edit could
 * strip or swap. Every object names it AND binds it:
 *
 *   - a SIGNED object (roster link, device credential, signed prekey,
 *     group-state link, device-action signatures) carries it as a field of the
 *     canonical signed bytes — a stripped or swapped suite is a different
 *     message under the same signature;
 *   - the PQXDH transcript and the HKDF that makes the session root carry it,
 *     so everything downstream (header keys, chain keys, the bootstrap seal's
 *     key) is a function of it;
 *   - a sender-key or archive CONTEXT carries it in the bytes the message key is
 *     derived through and the signature covers;
 *   - a labelled pairwise plaintext and a message body carry it inside the seal,
 *     and the reader compares it with the copy the transport declares;
 *   - a local sealed blob carries it twice, outside and inside the box.
 *
 * Where a copy travels in the open as well (a payload's `suite`, a blob's first
 * byte), a disagreement with the authenticated copy is `SuiteMismatchError`:
 * tamper, never "unsupported" and never a decrypt failure.
 */

/**
 * WHICH OBJECTS A SUITE MAY NAME.
 *
 * `every-object`: the suite names any object — a credential, a roster link, a
 * signed prekey, a group-state link, a payload, a local blob — and the sessions
 * too. Suite 1 is one.
 *
 * `session`: the suite names only the objects of a PAIRWISE SESSION — the PQXDH
 * transcript and the handshake header, the bootstrap seal of that handshake, the
 * ratchet header, the session state, a labelled plaintext or a message body
 * sealed in that session's envelope, and the suite an envelope declares in the
 * direct payload and the call frame. Suite 2 is one: its primitives are suite 1's
 * plus the ML-KEM braid, and only a session runs the braid. A roster or a
 * credential "under suite 2" would be suite 1's bytes signed under another number,
 * and a build that knows only suite 1 would refuse every one of them.
 *
 * A session suite on an object of any other kind is a fact of its own
 * (`SuiteScopeError`): not unknown (the build knows it), not missing, not a swap
 * (no such object is ever made under it).
 */
export type SuiteScope = "every-object" | "session";

/** The primitives a suite names. Documentation that the compiler checks. */
interface CipherSuiteSpec {
  /** Wire identifier. Stable forever once a suite has written a ciphertext. */
  readonly id: number;
  /** Human name, for logs and for an auditor reading a payload. */
  readonly name: string;
  /** Key-encapsulation mechanism (post-quantum leg). */
  readonly kem: string;
  /** Diffie-Hellman group (classical leg). */
  readonly dh: string;
  /** Authenticated encryption for message bodies. */
  readonly aead: string;
  /** Key-derivation function. */
  readonly kdf: string;
  /** Signature scheme for identity and group-message authenticity. */
  readonly signature: string;
  /**
   * The one size of a control-plane plaintext sealed under this suite
   * (`padding.ts`), in bytes: a Padmé fixed point
   * (`padmeLength(n) === n`), so a control is the length of a content message of
   * that bucket. A power of two is one kind of fixed point; 1408 is another.
   *
   * A property of the suite because what has to fit in it is: the largest
   * control payload, a reserve for the sealed-sender certificate extension, and
   * the framing. A suite with larger keys or signatures raises its own size and
   * changes no format. The opener reads it from the suite a plaintext is bound
   * to, never from a constant.
   *
   * SUITE 1: the smallest power of two at least
   *     largest control payload (a sender-key distribution carrying a profile
   *     grant, an archive key share, a key answer to a retry, a profile grant or
   *     want, a session confirmation; pinned by `tests/specs/padding.test.ts` at
   *     their worst-case field sizes)
   *   + CONTROL_EXTENSION_RESERVE_BYTES (the sender certificate, extension type 1)
   *   + the framing of the layer and of the labelled plaintext.
   * which is 1469 bytes of need at the worst case of every field, so 2048. The
   * same test prints the arithmetic. A payload that CHUNKS (the own-device key
   * bundle) is not counted: it is cut to `controlPayloadCapacity`, not the size
   * cut to it.
   *
   * SUITE 2: 1408, so a control deposit that carries its handshake
   * and the certificate is ONE 8192 deposit class like a short message
   * (`deposit-size-class.test.ts`), with the certificate's REAL worst case as its
   * reserve (`controlExtensionsReserveBytes`): the largest control payload needs
   * 1288 bytes with it (`padding.test.ts`). Every DM control label has a declared
   * maximum checked when the event is planned, against the smallest control size
   * a build may seal under (`sealableControlCapacity`).
   */
  readonly controlBytes: number;
  /**
   * What a control plaintext keeps for its extension list (the sealed-sender
   * certificate and `sealed_at`): the bytes of the list's element in the
   * layer, before its own frame. The capacity of a control is the size less this,
   * less the framing (`controlPayloadCapacity`).
   */
  readonly controlExtensionsReserveBytes: number;
  /** Which objects may name this suite (`SuiteScope`). */
  readonly scope: SuiteScope;
  /**
   * The one size of a sealed ratchet header under this suite, and
   * of a sealed handshake front at production's id lengths. Facts of the
   * suite, read from `wireSizes.json` like `controlBytes`, so the functions'
   * limits and the client's are one number (V10, `wire-sizes-suites.test.ts`).
   */
  readonly sealedHeaderBytes: number;
  readonly sealedHandshakeBytes: number;
}

/**
 * Room kept inside every control plaintext for the sealed-sender certificate
 * (extension type 1) so that adding it later
 * moves no size: a certificate of an Ed25519 signature, a key, two ids and a
 * validity window is under this.
 */
export const CONTROL_EXTENSION_RESERVE_BYTES = 512;

/**
 * Suite 1's extension reserve: the generic room above, framed as one extension
 * (`canonical(["1", 512 bytes])`: 4 + 1 + 4 + 512).
 */
const SUITE_1_EXTENSIONS_RESERVE_BYTES = 4 + 1 + 4 + CONTROL_EXTENSION_RESERVE_BYTES;

/**
 * Suite 2's extension reserve: the REAL worst case of the list a seal writes,
 * `canonical(["1", ext1, "2", sealed_at])` with every field at its
 * widest — the longest device id, the largest roster version a verifier holds,
 * times past the year 2286:
 *   certificate body ≤ 236 (`certBody`), its Ed25519 signature 64:
 *     ext1 = canonical([body, sig]) = (4 + 236) + (4 + 64)  = 308
 *   sealed_at ≤ 14 digits of milliseconds
 *   list = (4 + 1) + (4 + 308) + (4 + 1) + (4 + 14)        = 340
 * `padding.test.ts` measures it from the real encoders; a field grown past it fails
 * there, and a seal it would push past the control size is refused by name.
 */
export const SUITE_2_EXTENSIONS_RESERVE_BYTES = 340;

/**
 * ZERO IS NOT A SUITE.
 *
 * An absent JSON field, a zeroed column and an uninitialised integer all read as
 * 0, and a registry that gave 0 a meaning would accept every one of them as that
 * meaning. The first suite is 1 so that "no suite" can never be mistaken for a
 * valid one.
 */
export const SUITE_UNSET = 0;

/**
 * Suite 1 — what AnChat writes today.
 *
 * Hybrid by construction: an attacker must break BOTH the elliptic curve and the
 * lattice. Verified against the implementation — `pqxdh.ts` (six
 * secrets, four X25519 legs and two ML-KEM legs), `ratchetRoot.ts` (a fresh
 * encapsulation and a fresh exchange on every turn), `ratchetChain.ts` (HKDF to
 * an AEAD key and nonce), `senderKey.ts` (Ed25519 signature per group message).
 */
const SUITE_X25519_MLKEM768_XSALSA20POLY1305: CipherSuiteSpec = {
  id: 1,
  name: "ANCHAT-1-X25519-MLKEM768-XSALSA20POLY1305-SHA256-ED25519",
  kem: "ML-KEM-768 (FIPS 203)",
  dh: "X25519",
  aead: "XSalsa20-Poly1305",
  kdf: "HKDF-SHA-256",
  signature: "Ed25519",
  // The facts file, once: the functions need the same number (wireSizes.json).
  controlBytes: wireSizes.controlBytes["1"],
  controlExtensionsReserveBytes: SUITE_1_EXTENSIONS_RESERVE_BYTES,
  scope: "every-object",
  sealedHeaderBytes: wireSizes.sealedHeaderBytes["1"],
  sealedHandshakeBytes: wireSizes.sealedHandshakeBytes["1"],
};

/**
 * Suite 2 — the sparse post-quantum ratchet. A SESSION suite.
 *
 * Suite 1's primitives, with the ratchet's per-turn ML-KEM exchange replaced by
 * one exchange per epoch (the ML-KEM Braid): the encapsulation key and the
 * ciphertext travel as erasure-coded 192-byte codewords, one in every header, and
 * an epoch's secret is mixed into the root at the next turn. The sealed
 * header is 366 bytes against suite 1's 2438; the handshake front is suite 1's
 * plus the initiator's accepted set (2 bytes).
 *
 * THE SESSION SUITE EVERY BUILD SELECTS (the cut). Every build accepts and
 * advertises {2} alone (`ACCEPTED_SESSION_SUITES`), so every new pairwise session
 * — a message's, a hand-over's, a call's — is a suite-2 session, selected by
 * `selectSessionSuite` from the sets two devices advertise. `CURRENT_SUITE` stays
 * suite 1: it names every object that is not a session's. A reader of any
 * other object refuses suite 2 as the scope (`requireKnownSuite`); every reader of
 * a session's object reads it (`requireSessionSuite`: the ratchet header and the
 * session state, the handshake, its transcript and its seal, the labelled
 * plaintexts, message bodies, DM events and the call frame, compared with the
 * suite of the session that opened them).
 */
const SUITE_X25519_MLKEM768_BRAID_XSALSA20POLY1305: CipherSuiteSpec = {
  id: 2,
  name: "ANCHAT-2-X25519-MLKEM768BRAID-XSALSA20POLY1305-SHA256-ED25519",
  kem: "ML-KEM-768 (FIPS 203): the handshake's legs, then one sparse exchange per epoch (ML-KEM Braid)",
  dh: "X25519",
  aead: "XSalsa20-Poly1305",
  kdf: "HKDF-SHA-256",
  signature: "Ed25519",
  // The control payloads are the same objects; a labelled control
  // plaintext sealed in a suite-2 session names suite 2. Its size is its own.
  controlBytes: wireSizes.controlBytes["2"],
  controlExtensionsReserveBytes: SUITE_2_EXTENSIONS_RESERVE_BYTES,
  scope: "session",
  sealedHeaderBytes: wireSizes.sealedHeaderBytes["2"],
  sealedHandshakeBytes: wireSizes.sealedHandshakeBytes["2"],
};

/**
 * Every suite this build can read.
 *
 * A suite is added here and NEVER removed while any stored ciphertext might
 * still carry it — removing one is what makes an archive unreadable, which is
 * the whole failure this module prevents.
 */
export const KNOWN_SUITES: readonly CipherSuiteSpec[] = [
  SUITE_X25519_MLKEM768_XSALSA20POLY1305,
  SUITE_X25519_MLKEM768_BRAID_XSALSA20POLY1305,
];

/** The suite every new ciphertext is written under. */
export const CURRENT_SUITE = SUITE_X25519_MLKEM768_XSALSA20POLY1305;

/**
 * "This build cannot read that suite" — a fact about the READER, not about the
 * ciphertext.
 *
 * Its own class because its own answer: a message under an unknown suite is
 * intact, addressed correctly, and will open on a build that knows the suite.
 * Reported as a decryption failure it would read as damage or as a missing key,
 * and the user would be told to do something that cannot help. The honest
 * instruction is to update the app.
 */
export class UnsupportedSuiteError extends Error {
  readonly suite: number;
  constructor(suite: number, what: string) {
    super(`${what} uses cipher suite ${suite}, which this version cannot read`);
    this.name = "UnsupportedSuiteError";
    this.suite = suite;
  }
}

/** A ciphertext that names no suite at all — malformed, not merely unknown. */
export class MissingSuiteError extends Error {
  constructor(what: string) {
    super(`${what} names no cipher suite`);
    this.name = "MissingSuiteError";
  }
}

/**
 * Marker carried in the message of any error that means "unknown suite", so a
 * render path can tell this apart from a decryption failure without catching a
 * class through the several layers of re-wrapping between here and the UI.
 *
 * The same device as `GROUP_SENDER_KEY_AWAITING` (EncryptionService), for the
 * same reason: the error crosses a boundary that only preserves the message.
 */
export const UNSUPPORTED_SUITE = "UNSUPPORTED_CIPHER_SUITE";

/**
 * A suite this build knows, named on an object it may not name: a
 * session suite on a credential, a roster link, a payload, a blob. The fourth
 * suite fact — not `UnsupportedSuiteError` (the build knows the suite), not
 * `MissingSuiteError`, not `SuiteMismatchError` (no object of that kind is ever
 * made under it, so there is no copy it could have been swapped from).
 */
export class SuiteScopeError extends Error {
  readonly suite: number;
  readonly scope: SuiteScope;
  constructor(suite: number, scope: SuiteScope, what: string) {
    super(
      `${what} names cipher suite ${suite}, which names only the objects of a pairwise session [SUITE_SCOPE]`,
    );
    this.name = "SuiteScopeError";
    this.suite = suite;
    this.scope = scope;
  }
}

/** The marker in a `SuiteScopeError`'s message, for a boundary that keeps only the message. */
export const SUITE_SCOPE = "SUITE_SCOPE";

/** Known to this build, of either scope. Which objects may name it is `requireKnownSuite`'s. */
export function isSuiteKnown(suite: number): boolean {
  return KNOWN_SUITES.some(s => s.id === suite);
}

export function suiteSpec(suite: number): CipherSuiteSpec | null {
  return KNOWN_SUITES.find(s => s.id === suite) ?? null;
}

/**
 * A reader of a suite field, chosen by the caller for the kind of object it reads:
 * `requireKnownSuite` for an object that is never a session's, `requireSessionSuite`
 * for one sealed in a session's envelope. A
 * decoder shared by both kinds (a message body: a DM's or a group's) takes it from its
 * caller, never decides it.
 */
export type SuiteReader = (value: unknown, what: string) => number;

/** Absent or nonsense, unknown, or a known suite's spec: the facts every reader shares. */
function readSuite(value: unknown, what: string): CipherSuiteSpec {
  if (value === undefined || value === null) throw new MissingSuiteError(what);
  if (!Number.isInteger(value) || (value as number) <= SUITE_UNSET) {
    throw new MissingSuiteError(`${what} has an invalid cipher suite ${String(value)}`);
  }
  const spec = suiteSpec(value as number);
  if (!spec) throw unsupported(value as number, what);
  return spec;
}

function unsupported(suite: number, what: string): UnsupportedSuiteError {
  const err = new UnsupportedSuiteError(suite, what);
  err.message = `${err.message} [${UNSUPPORTED_SUITE}]`;
  return err;
}

/**
 * Read a suite off an object that is NOT a pairwise session's, strictly.
 *
 * Four outcomes, four different answers — never one: the field is absent or
 * nonsense (malformed), the field names a suite this build does not have
 * (update), it names a session suite on an object a session suite never names
 * (`SuiteScopeError`), or it names one we can read (proceed).
 *
 * The default reader on purpose: every object keeps suite 1 unless it is
 * one of a session's, and those say so by calling `requireSessionSuite`.
 */
export function requireKnownSuite(value: unknown, what: string): number {
  const spec = readSuite(value, what);
  if (spec.scope !== "every-object") throw new SuiteScopeError(spec.id, spec.scope, what);
  return spec.id;
}

/**
 * Read a suite off an object OF A PAIRWISE SESSION: any suite this build
 * knows, of either scope. Absent and unknown are refused as `requireKnownSuite`
 * refuses them. A session object's reader that calls this must parse every suite
 * it accepts: a suite it accepted and then read with another suite's parser would
 * be the downgrade the suite id exists to prevent; and a reader of an object sealed
 * in a session compares the suite with that session's.
 * `tests/specs/session-suite-readers.test.ts` holds its callers to a frozen list.
 */
export function requireSessionSuite(value: unknown, what: string): number {
  return readSuite(value, what).id;
}

/**
 * The suite fact for a suite another reader declined — the native core, which
 * reads only the suites it implements, says "not one of mine" and the registry
 * says which fact that is: a suite this build does not know is
 * `UnsupportedSuiteError`; a session suite is `SuiteScopeError`, since what the
 * core reads by suite (a local blob, a file, a deposit, a seal) is never a
 * session's object. `null` for a suite of every object: the caller's own fact
 * (a mismatch) answers it.
 */
export function declinedSuiteError(suite: number, what: string): Error | null {
  const spec = suiteSpec(suite);
  if (!spec) return unsupported(suite, what);
  if (spec.scope !== "every-object") return new SuiteScopeError(spec.id, spec.scope, what);
  return null;
}

/**
 * The suite goes on the wire as ONE byte wherever a binary format carries it
 * (a credential, a sealed local blob, a handshake header, a ratchet header).
 *
 * A WRITER's call: it refuses a suite this build cannot read — an object is
 * never written under one — and zero, which is not a suite, so the byte can
 * never be written as "unset". Registered suites fit the byte by construction.
 * It reads as `requireKnownSuite` does: no object is written under a session
 * suite until that object's suite-2 writer exists.
 */
export function suiteByte(suite: number): number {
  return requireKnownSuite(suite, "an object being written");
}

/**
 * Two copies of the suite that must be one disagreed: the transport's
 * (unauthenticated) and the sealed, signed or derived-through one.
 *
 * A fact of its own. It is not `UnsupportedSuiteError` (both suites may be
 * known), not a decrypt failure (the box opened), and not a missing suite. It
 * is what an edit in flight looks like, and it is named so the log says so.
 */
export class SuiteMismatchError extends Error {
  readonly declared: number;
  readonly bound: number;
  constructor(what: string, declared: number, bound: number) {
    super(`${what} declares cipher suite ${declared} but is bound to ${bound} [SUITE_MISMATCH]`);
    this.name = "SuiteMismatchError";
    this.declared = declared;
    this.bound = bound;
  }
}

/** Throw `SuiteMismatchError` unless the declared copy is the bound one. */
export function requireSameSuite(what: string, declared: number, bound: number): void {
  if (declared !== bound) throw new SuiteMismatchError(what, declared, bound);
}

/**
 * Every refusal this registry throws, by its own name: the one place a reader turns a
 * suite throw into a verdict.
 *
 * A reader that caught two of the classes by hand let the third through as a throw
 * the day suite 2 became a known session suite: an archive payload naming it stopped
 * a public group's sync. A caller switches on `kind` exhaustively (`assertNever` in
 * its default), so a fifth class added here is a type error at every reader, never a
 * silent rethrow at one of them.
 */
export type SuiteRefusal =
  | { kind: "unsupported"; suite: number; error: UnsupportedSuiteError }
  | { kind: "missing"; error: MissingSuiteError }
  | { kind: "wrong-scope"; suite: number; error: SuiteScopeError }
  | { kind: "mismatch"; error: SuiteMismatchError };

/** The registry's refusal `err` is, or `null` for anything else (which the caller rethrows). */
export function suiteRefusalVerdict(err: unknown): SuiteRefusal | null {
  if (err instanceof UnsupportedSuiteError)
    return { kind: "unsupported", suite: err.suite, error: err };
  if (err instanceof MissingSuiteError) return { kind: "missing", error: err };
  if (err instanceof SuiteScopeError) return { kind: "wrong-scope", suite: err.suite, error: err };
  if (err instanceof SuiteMismatchError) return { kind: "mismatch", error: err };
  return null;
}

/** The exhaustiveness check of a `switch` over `SuiteRefusal["kind"]`. */
export function unhandledSuiteRefusal(refusal: never): never {
  throw new Error(`unhandled suite refusal ${String((refusal as { kind?: unknown }).kind)}`);
}

/**
 * A session suite as the ONE byte a session object carries on the wire (the
 * handshake header, its seal, the transcript): `suiteByte`'s twin for the objects
 * of a pairwise session, which may name a session suite. A suite this
 * build does not know and zero are refused as `suiteByte` refuses them.
 */
export function sessionSuiteByte(suite: number): number {
  return requireSessionSuite(suite, "a session object being written");
}

// ---------------------------------------------------------------------------
// THE SESSION SUITES A DEVICE ACCEPTS
//
// A device advertises, inside the signed prekey it publishes, the set of session
// suites it accepts: a `u16` bitmap, bit `n − 1` for suite `n`. An initiator runs
// its handshake under the highest suite both sets hold; the suite-2 transcript
// binds both sets, so a set edited in flight makes another root, and a responder
// refuses a handshake under a suite it does not accept now, under one that is not
// the highest the two sets share, or below the floor it holds for that device.
// ---------------------------------------------------------------------------

/**
 * The session suites THIS BUILD accepts, and so advertises in every signed prekey
 * it draws (`anchat-prekey-v5`). A build whose set differs from the one its served
 * prekey carries rotates at once (`signedPrekeyPlan`, `suites-changed`).
 *
 * `[2]` (the cut): before mainnet, with the devnet reset, so no build that accepts
 * {1} and no suite-1 session survives it, and no mixed pair exists on a phone.
 * Suite 1 stays in the registry, KNOWN and still a session suite, as the second
 * suite the move's specs run against (a mixed registry); no production path selects it, for no build advertises it.
 */
export const ACCEPTED_SESSION_SUITES: readonly number[] = [2];

/** The widest bitmap the wire holds: one `u16`. */
const SESSION_SUITES_MAX = 0xffff;

/**
 * A set of session suites that names none: absent, zero, or not a `u16` at all.
 * Every prekey of an older shape (`anchat-prekey-v4` and before, a row the server
 * stored before it had the column) reads this way — refused by name, never read as
 * "suite 1" and never as the current set.
 */
export class MissingSessionSuitesError extends Error {
  constructor(what: string, value: unknown) {
    super(
      `${what} names no session suites (${String(value)}): a prekey of an older shape [NO_SESSION_SUITES]`,
    );
    this.name = "MissingSessionSuitesError";
  }
}

/** The marker in a `MissingSessionSuitesError`'s message. */
export const NO_SESSION_SUITES = "NO_SESSION_SUITES";

/**
 * A set of session suites that names NO suite this build knows: a fact about the
 * READER (a build of a later generation alone), nothing it can select.
 */
export class UnsupportedSessionSuitesError extends Error {
  readonly bits: number;
  constructor(what: string, bits: number) {
    super(
      `${what} names session suites 0x${bits.toString(16)}, none of which this version can read [UNSUPPORTED_SESSION_SUITES]`,
    );
    this.name = "UnsupportedSessionSuitesError";
    this.bits = bits;
  }
}

/** The marker in an `UnsupportedSessionSuitesError`'s message. */
export const UNSUPPORTED_SESSION_SUITES = "UNSUPPORTED_SESSION_SUITES";

/** Bit `n − 1` for every suite this build knows. */
const KNOWN_SESSION_SUITE_BITS = KNOWN_SUITES.reduce((bits, s) => bits | (1 << (s.id - 1)), 0);

/**
 * Read a set of session suites: a `u16` bitmap that names at least one suite this
 * build knows. Absent, zero or not a `u16` is `MissingSessionSuitesError`; a set
 * naming no suite this build knows is `UnsupportedSessionSuitesError`.
 *
 * A BIT THIS BUILD DOES NOT KNOW IS KEPT, NEVER REFUSED. It is how a
 * later build introduces a suite: its prekey and its handshake advertise `{2, 3}`, and
 * a build that knows `{2}` must still talk to it. Ignoring the bit is safe: a
 * selection is `max(own ∩ served)` and an unknown suite is never in `own`; and the
 * value is returned RAW, so what was signed, verified and bound into the transcript is
 * exactly what was served — an edit in flight still makes another root. Refusing it
 * made a mixed pair of the next generation unable to talk at all.
 * MUTATION: an unknown bit refused — a `{2, 3}` prekey is unreadable to every `{2}` build.
 */
export function requireSessionSuites(value: unknown, what: string): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value <= 0 ||
    value > SESSION_SUITES_MAX
  ) {
    throw new MissingSessionSuitesError(what, value);
  }
  if ((value & KNOWN_SESSION_SUITE_BITS) === 0) {
    throw new UnsupportedSessionSuitesError(what, value);
  }
  return value;
}

/** The bitmap of a list of suites: a writer's call, so every suite must be one this build knows. */
export function sessionSuitesBitmap(suites: readonly number[]): number {
  let bits = 0;
  for (const s of suites) bits |= 1 << (requireSessionSuite(s, "an accepted session suite") - 1);
  return requireSessionSuites(bits, "an accepted set of session suites");
}

/** The suites of a bitmap, ascending. */
export function sessionSuitesOf(bits: number): number[] {
  const suites: number[] = [];
  for (let n = 1; n <= 16; n++) if (bits & (1 << (n - 1))) suites.push(n);
  return suites;
}

/** `ACCEPTED_SESSION_SUITES` as the bitmap a prekey carries and a handshake binds. */
export const ACCEPTED_SESSION_SUITE_BITS = sessionSuitesBitmap(ACCEPTED_SESSION_SUITES);

/** The highest suite a bitmap holds, or null for none. */
function highestSuite(bits: number): number | null {
  for (let n = 16; n >= 1; n--) if (bits & (1 << (n - 1))) return n;
  return null;
}

/**
 * What an initiator may run a handshake under (step 2): the highest suite
 * its own accepted set and the peer device's served set share — or why none:
 *  - `no-common-suite`: the two sets share nothing;
 *  - `suite-below-floor`: the highest they share is below the floor this device
 *    holds for that peer device — a stale or withheld prekey; nothing is sent to
 *    it until a fetch serves a current one.
 */
export type SessionSuiteSelection =
  | { ok: true; suite: number }
  | { ok: false; reason: "no-common-suite" }
  | { ok: false; reason: "suite-below-floor"; suite: number; floor: number };

export function selectSessionSuite(
  own: number,
  served: number,
  floor: number,
): SessionSuiteSelection {
  const common =
    requireSessionSuites(own, "this device's accepted session suites") &
    requireSessionSuites(served, "the served prekey's session suites");
  const suite = highestSuite(common);
  if (suite === null) return { ok: false, reason: "no-common-suite" };
  const atLeast = requireSessionSuite(floor, "the suite floor");
  if (suite < atLeast) return { ok: false, reason: "suite-below-floor", suite, floor: atLeast };
  return { ok: true, suite };
}
