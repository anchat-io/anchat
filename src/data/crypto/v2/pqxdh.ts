/**
 * PQXDH session-root derivation.
 *
 * This is the byte layout of the handshake, and nothing else: no network, no
 * storage, no session state. Given the six shared secrets an initiator and a
 * responder each compute by their own route, both must arrive at the same
 * 32-byte `RK₀` — or at visibly different ones. That is the whole contract, and
 * it is why this file is pure functions with fixed-length inputs.
 *
 * WHY THE LAYOUT IS SPELLED OUT RATHER THAN CONCATENATED
 *
 * Every field here is already a constant length, so an implementation could
 * concatenate and be unambiguous today. It is length-framed anyway:
 * the layout then describes itself, and a future field of variable length
 * cannot silently create a second reading of the same bytes. The security
 * argument is PQXDH's own — fixed order, framed inputs, one labeled HKDF — and
 * NOT an inherited X-Wing proof, which the design dropped after a red-team review found
 * the combiner did not actually inherit it.
 *
 * ABSENT INPUTS ARE PRESENT AS ZEROS
 *
 * A responder may have no one-time prekey left. The tempting encoding is to
 * drop `DH4` and `SS_opk` from the concatenation — and that is exactly the bug
 * the spec forbids: dropping shortens the layout, so an initiator that had an
 * OPK and a responder that believes it had none derive roots that differ for
 * the wrong reason, which is indistinguishable from tampering. Absent fields
 * are a fixed all-zero 32 bytes, still framed, and the omission is recorded in
 * the transcript instead.
 *
 * THE TRANSCRIPT IS THE DOWNGRADE CONTROL
 *
 * `transcript_hash` binds the real key and ciphertext bytes of everything the
 * handshake used — not their ids — and is folded into the HKDF `info`. An
 * active gateway that strips the PQ leg, swaps one party's prekey, or replays a
 * retired one changes the transcript, so the two sides derive different roots
 * and the handshake fails closed. `keyConfirmation` is what turns that
 * failure from "the first message won't decrypt" into a named, attributable
 * event.
 */

import { MlKem } from "../pqc/MlKem";
import {
  requireSessionSuite,
  requireSessionSuites,
  selectSessionSuite,
  sessionSuiteByte,
  suiteSpec,
} from "./cipherSuite";
import {
  hkdfSha256,
  hmacSha256,
  randomBytes,
  secretboxOpenOrNull,
  secretboxSeal,
  sha256,
  x25519SharedSecret,
} from "@/data/crypto/core";

const enc = new TextEncoder();

/** X25519 public keys, X25519 shared secrets and ML-KEM shared secrets. */
export const X25519_BYTES = 32;
/** ML-KEM-768 encapsulation key (FIPS 203, k=3). */
export const MLKEM_PUBLIC_BYTES = 1184;
/** ML-KEM-768 ciphertext. */
export const MLKEM_CIPHERTEXT_BYTES = 1088;
/** The derived session root, and the transcript hash. */
const ROOT_KEY_BYTES = 32;
const TRANSCRIPT_BYTES = 32;

/**
 * Message handshakes and call handshakes never share a derivation, and they
 * draw one-time prekeys from separate pools. The domain is carried in
 * both the transcript and the HKDF label so the two can never collide.
 */
export type PqxdhDomain = "msg" | "call";

/**
 * v3: the cipher suite is a byte of the
 * transcript, which is folded into the HKDF `info`, so a session root, and
 * every header key, chain key and confirmation derived from it, is a function
 * of the suite the handshake declared.
 */
const DOMAIN_LABEL: Record<PqxdhDomain, string> = {
  msg: "anchat-pqxdh-msg-v3",
  call: "anchat-pqxdh-call-v3",
};

/** The label that turns `RK₀` into the key-confirmation key. */
const KEY_CONFIRMATION_LABEL = "anchat-kc-v2";
/** Separate label: the key that CARRIES the MAC must not be the MAC key. */
const CONFIRMATION_SEAL_LABEL = "anchat-kc-seal-v2";

/**
 * A missing optional input contributes zeros of its own length rather than
 * nothing at all — see the header. Module-private and only ever read: every
 * use below copies them into a fresh buffer, so no caller can reach them.
 * (`Object.freeze` is not available here — it throws on a typed array that has
 * elements.)
 */
const ZERO_SECRET = new Uint8Array(X25519_BYTES);
const ZERO_X25519_PUB = new Uint8Array(X25519_BYTES);
const ZERO_MLKEM_PUB = new Uint8Array(MLKEM_PUBLIC_BYTES);
const ZERO_MLKEM_CT = new Uint8Array(MLKEM_CIPHERTEXT_BYTES);

/**
 * A handshake offer, or a key it names, of a shape no honest initiator writes: a
 * field of the wrong length, a session-suite set where its suite carries none,
 * a one-time prekey claimed and not supplied. By name, so the responder catches
 * it and nothing else.
 */
export class HandshakeOfferError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HandshakeOfferError";
  }
}

function requireLength(name: string, value: Uint8Array, expected: number): Uint8Array {
  if (!(value instanceof Uint8Array) || value.length !== expected) {
    throw new HandshakeOfferError(
      `pqxdh: ${name} must be ${expected} bytes, got ${value instanceof Uint8Array ? value.length : typeof value}`,
    );
  }
  return value;
}

/** `LP(x) = uint16_len(x) ∥ x`. */
function lengthPrefixed(value: Uint8Array): Uint8Array {
  if (value.length > 0xffff) {
    throw new Error(`pqxdh: field of ${value.length} bytes exceeds the uint16 length prefix`);
  }
  const out = new Uint8Array(2 + value.length);
  out[0] = (value.length >>> 8) & 0xff;
  out[1] = value.length & 0xff;
  out.set(value, 2);
  return out;
}

function concat(parts: ReadonlyArray<Uint8Array>): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/**
 * The public material a handshake consumed, as the transcript records it. `opk` is the one-time prekey pair the responder published — the
 * schema issues its X25519 and ML-KEM halves together, so they are present or
 * absent together.
 */
export interface PqxdhTranscriptInput {
  domain: PqxdhDomain;
  /** The cipher suite of the handshake, bound as one byte right after the domain label. */
  suite: number;
  /**
   * Both advertisements (step 3), bound right after the suite byte as two
   * `u16`s: the initiator's accepted set (carried in the header, `pqxdhWire` 3) and
   * the set in the responder's prekey the handshake names. Present exactly when the
   * suite is a SESSION suite (suite 2); a suite-1 transcript is unchanged,
   * with no sets (`handshakeBindsSuites`).
   */
  suites?: HandshakeSuites;
  /** Initiator's device identity X25519 public key (`IK_i`). */
  initiatorIdentityPub: Uint8Array;
  /** Responder's device identity X25519 public key (`IK_r`). */
  responderIdentityPub: Uint8Array;
  /** Initiator's fresh per-handshake ephemeral X25519 public key (`EK`). */
  ephemeralPub: Uint8Array;
  /** Responder's signed prekey, both halves (`SPK`, `PQSPK`). */
  signedPrekeyPub: Uint8Array;
  signedPrekeyMlkemPub: Uint8Array;
  /** Responder's one-time prekey, both halves — omitted when the pool was empty. */
  oneTimePrekeyPub?: Uint8Array;
  oneTimePrekeyMlkemPub?: Uint8Array;
  /** ML-KEM ciphertext the initiator produced against `PQSPK`. */
  signedPrekeyCiphertext: Uint8Array;
  /** ML-KEM ciphertext against `PQOPK` — omitted with the one-time prekey. */
  oneTimePrekeyCiphertext?: Uint8Array;
}

/**
 * Which optional components were absent, as one byte in the transcript.
 *
 * The spec names `omission_flags` without fixing its encoding, so this is the
 * encoding: bit 0 set means no X25519 one-time prekey, bit 1 means no ML-KEM
 * one-time prekey. They are separate bits although today's schema issues the
 * pair together — a future asymmetry must change the transcript rather than
 * hide inside a shared flag.
 */
function omissionFlags(input: PqxdhTranscriptInput): Uint8Array {
  let flags = 0;
  if (!input.oneTimePrekeyPub) flags |= 0b01;
  if (!input.oneTimePrekeyMlkemPub) flags |= 0b10;
  return new Uint8Array([flags]);
}

/** The two advertisements a suite-2 handshake binds: `u16` bitmaps. */
export interface HandshakeSuites {
  /** The initiator's accepted session suites, carried in the header. */
  initiator: number;
  /** The session suites in the responder's prekey the handshake names. */
  responder: number;
}

/**
 * Whether a handshake under `suite` binds both advertisements (step 3): a
 * SESSION suite does (suite 2: `pqxdhWire` version 3, the sets in the transcript);
 * suite 1 does not (version 2, transcript unchanged). The one rule the transcript, the
 * header and the responder's checks read.
 */
export function handshakeBindsSuites(suite: number): boolean {
  const spec = suiteSpec(requireSessionSuite(suite, "handshake"));
  return spec !== null && spec.scope === "session";
}

function u16be(n: number): Uint8Array {
  return new Uint8Array([(n >>> 8) & 0xff, n & 0xff]);
}

/**
 * The suite byte and, under a session suite, both sets: the bytes right after the
 * domain label. A set present under suite 1, or absent under suite 2, is a caller's
 * fault and throws: the two layouts must never be read as each other.
 */
function suitePart(input: PqxdhTranscriptInput): Uint8Array {
  const suite = sessionSuiteByte(input.suite);
  if (!handshakeBindsSuites(suite)) {
    if (input.suites !== undefined) {
      throw new Error(`pqxdh: a suite-${suite} transcript binds no session suites`);
    }
    return new Uint8Array([suite]);
  }
  if (input.suites === undefined) {
    throw new Error(`pqxdh: a suite-${suite} transcript binds both sets of session suites`);
  }
  return concat([
    new Uint8Array([suite]),
    u16be(requireSessionSuites(input.suites.initiator, "the initiator's session suites")),
    u16be(requireSessionSuites(input.suites.responder, "the responder's session suites")),
  ]);
}

/**
 * `transcript_hash` — SHA-256 over the actual key and ciphertext bytes
 * of the handshake, in fixed order, with absent components as zeros of their
 * own length and an explicit omission byte. Under a session suite (suite 2) both
 * advertisements follow the suite byte: editing either set, or the suite,
 * makes another root.
 */
export function transcriptHash(input: PqxdhTranscriptInput): Uint8Array {
  const opkPub = input.oneTimePrekeyPub ?? ZERO_X25519_PUB;
  const opkMlkemPub = input.oneTimePrekeyMlkemPub ?? ZERO_MLKEM_PUB;
  const opkCiphertext = input.oneTimePrekeyCiphertext ?? ZERO_MLKEM_CT;

  return sha256(
    concat([
      enc.encode(DOMAIN_LABEL[input.domain]),
      suitePart(input),
      requireLength("IK_i", input.initiatorIdentityPub, X25519_BYTES),
      requireLength("IK_r", input.responderIdentityPub, X25519_BYTES),
      requireLength("EK", input.ephemeralPub, X25519_BYTES),
      requireLength("SPK", input.signedPrekeyPub, X25519_BYTES),
      requireLength("PQSPK", input.signedPrekeyMlkemPub, MLKEM_PUBLIC_BYTES),
      requireLength("OPK", opkPub, X25519_BYTES),
      requireLength("PQOPK", opkMlkemPub, MLKEM_PUBLIC_BYTES),
      requireLength("CT_spk", input.signedPrekeyCiphertext, MLKEM_CIPHERTEXT_BYTES),
      requireLength("CT_opk", opkCiphertext, MLKEM_CIPHERTEXT_BYTES),
      omissionFlags(input),
    ]),
  );
}

/**
 * The six shared secrets of PQXDH. Each side computes them by its own route —
 * the initiator by X25519 against published keys plus ML-KEM encapsulation,
 * the responder by X25519 against its own private keys plus decapsulation —
 * and this module only cares that the bytes agree.
 */
export interface PqxdhSecrets {
  /** `X25519(EK, SPK)`. */
  dh1: Uint8Array;
  /** `X25519(IK_i, SPK)` — initiator identity ↔ responder signed prekey. */
  dh2: Uint8Array;
  /** `X25519(EK, IK_r)` — ephemeral ↔ responder identity. */
  dh3: Uint8Array;
  /** `X25519(EK, OPK)` — absent when no one-time prekey was served. */
  dh4?: Uint8Array;
  /** ML-KEM shared secret against the signed prekey. */
  ssSpk: Uint8Array;
  /** ML-KEM shared secret against the one-time prekey — absent with `dh4`. */
  ssOpk?: Uint8Array;
}

/**
 * `RK₀`: one labeled HKDF-SHA256 over the length-framed secrets, with
 * the transcript hash in the `info` so the root is bound to exactly the key
 * material the handshake used.
 *
 * Throws on any input of the wrong length. A handshake that cannot be framed
 * exactly is not one to guess at.
 */
export function deriveSessionRoot(
  secrets: PqxdhSecrets,
  transcript: Uint8Array,
  domain: PqxdhDomain,
): Uint8Array {
  requireLength("transcript_hash", transcript, TRANSCRIPT_BYTES);

  const ikm = concat([
    lengthPrefixed(requireLength("DH1", secrets.dh1, X25519_BYTES)),
    lengthPrefixed(requireLength("DH2", secrets.dh2, X25519_BYTES)),
    lengthPrefixed(requireLength("DH3", secrets.dh3, X25519_BYTES)),
    lengthPrefixed(requireLength("DH4", secrets.dh4 ?? ZERO_SECRET, X25519_BYTES)),
    lengthPrefixed(requireLength("SS_spk", secrets.ssSpk, X25519_BYTES)),
    lengthPrefixed(requireLength("SS_opk", secrets.ssOpk ?? ZERO_SECRET, X25519_BYTES)),
  ]);

  const info = concat([enc.encode(DOMAIN_LABEL[domain]), transcript]);
  // Salt is 32 zero bytes — the entropy is in the IKM, and a fixed
  // salt keeps the derivation reproducible from the transcript alone.
  return hkdfSha256(ikm, new Uint8Array(32), info, ROOT_KEY_BYTES);
}

/**
 * The key-confirmation MAC the responder's first message carries.
 *
 * Without it, a tampered ML-KEM ciphertext shows up only as a message that
 * will not decrypt — which looks exactly like a peer that lost its state, and
 * is trivially griefable into silent dropped-message DoS. A mismatch here is
 * attributable and triggers a defined re-handshake, never a fallback.
 */
export function keyConfirmation(rootKey: Uint8Array, transcript: Uint8Array): Uint8Array {
  requireLength("RK0", rootKey, ROOT_KEY_BYTES);
  requireLength("transcript_hash", transcript, TRANSCRIPT_BYTES);
  const macKey = hkdfSha256(rootKey, undefined, enc.encode(KEY_CONFIRMATION_LABEL), 32);
  return hmacSha256(macKey, transcript);
}

/**
 * The key the confirmation MAC travels under.
 *
 * The MAC cannot ride in the clear. It is a constant per session — derived
 * from `RK₀` and the transcript, neither of which changes — so a cleartext
 * copy would be a stable per-session tag on the wire, and linking envelopes to
 * each other is precisely what sealed sender denies the network. Sealed under this key
 * with a fresh nonce, the bytes differ every time.
 *
 * It is also what makes the check ATTRIBUTABLE, which is the whole point. The
 * initiator opens the confirmation with the key its OWN `RK₀` produced: if the
 * responder reached a different root, this fails on its own terms and the
 * failure is named, instead of surfacing as a ratchet header that nothing
 * recognises — which is indistinguishable from a peer that lost its state.
 */
export function confirmationSealKey(rootKey: Uint8Array): Uint8Array {
  requireLength("RK0", rootKey, ROOT_KEY_BYTES);
  return hkdfSha256(rootKey, undefined, enc.encode(CONFIRMATION_SEAL_LABEL), 32);
}

const CONFIRMATION_NONCE_BYTES = 24;

/** Seal the MAC for the wire under `confirmationSealKey`, fresh nonce each time. */
export function sealConfirmation(mac: Uint8Array, sealKey: Uint8Array): Uint8Array {
  const nonce = randomBytes(CONFIRMATION_NONCE_BYTES);
  const box = secretboxSeal(sealKey, nonce, mac);
  const out = new Uint8Array(nonce.length + box.length);
  out.set(nonce, 0);
  out.set(box, nonce.length);
  return out;
}

/**
 * Open a sealed confirmation, or null if it was not sealed under this key.
 *
 * Null IS the answer here, not an error: "sealed under a different root" is
 * the outcome key confirmation exists to detect, and the caller turns it into a named
 * refusal plus a re-handshake. Throwing would make the expected case look
 * like a bug.
 */
export function openConfirmation(sealed: Uint8Array, sealKey: Uint8Array): Uint8Array | null {
  if (sealed.length <= CONFIRMATION_NONCE_BYTES) return null;
  return secretboxOpenOrNull(
    sealKey,
    sealed.slice(0, CONFIRMATION_NONCE_BYTES),
    sealed.slice(CONFIRMATION_NONCE_BYTES),
  );
}

/**
 * Constant-time comparison for the confirmation MAC. A byte-by-byte `===`
 * leaks where the first difference is, which is how a MAC check becomes an
 * oracle.
 */
export function keyConfirmationMatches(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// ---------------------------------------------------------------------------
// Running the handshake
//
// The two sides reach the same six secrets by different routes: the initiator
// encapsulates to the responder's published KEM keys and does four X25519
// exchanges against published X25519 keys; the responder decapsulates with its
// own KEM secrets and mirrors each exchange with its own private halves. Below
// is both routes, so neither is re-derived at a call site and drifts.
//
// SMALL-ORDER KEYS ARE REFUSED, NOT COMPUTED WITH. X25519 against a low-order
// point yields an all-zero shared secret (RFC 7748 §6.1 notes the check is
// optional). It is not optional here: the peer's keys are signature-verified
// but the SIGNER chooses them, so a malicious account could publish a
// low-order prekey and silently null one DH leg. A zero leg is refused by
// name instead. This is a control the design brief does not state.
// ---------------------------------------------------------------------------

/** The responder's published material, AFTER `verifyPrekeyBundle` accepted it. */
export interface ResponderBundleKeys {
  /**
   * The session suites the responder's signed prekey advertises, which its device
   * signed (`canonicalSignedPrekey`, v5). The handshake runs under the suite the
   * initiator SELECTED from it (`HandshakeSelection`), never under the prekey's own
   * suite; a suite-2 transcript binds this set.
   */
  sessionSuites: number;
  /** `IK_r` — the device credential's X25519 key. */
  identityPub: Uint8Array;
  spkId: string;
  signedPrekeyPub: Uint8Array;
  signedPrekeyMlkemPub: Uint8Array;
  oneTimePrekey?: {
    opkId: string;
    x25519Pub: Uint8Array;
    mlkemPub: Uint8Array;
  };
}

/** The initiator's own keys for one handshake. `EK` is fresh per handshake. */
export interface InitiatorKeys {
  identitySecret: Uint8Array;
  identityPub: Uint8Array;
  ephemeralSecret: Uint8Array;
  ephemeralPub: Uint8Array;
}

/**
 * What the initiator runs the handshake under (step 2): the suite it
 * selected (`selectSessionSuite` against the bundle's `sessionSuites`), and its own
 * accepted set, which a suite-2 header carries and its transcript binds.
 */
export interface HandshakeSelection {
  suite: number;
  initiatorSuites: number;
}

/**
 * The handshake header as data: what the responder needs to reach the same root.
 * Serializing it is the wire format's business, not this module's.
 */
export interface HandshakeOffer {
  /** Declared in the header AND bound into the transcript: an edit makes another root. */
  suite: number;
  /**
   * The initiator's accepted session suites: present exactly under a
   * session suite (`handshakeBindsSuites`), carried by `pqxdhWire` version 3 and
   * bound by the transcript.
   */
  initiatorSuites?: number;
  initiatorIdentityPub: Uint8Array;
  ephemeralPub: Uint8Array;
  spkId: string;
  signedPrekeyCiphertext: Uint8Array;
  opkId?: string;
  oneTimePrekeyCiphertext?: Uint8Array;
}

interface InitiatedHandshake {
  rootKey: Uint8Array;
  transcript: Uint8Array;
  offer: HandshakeOffer;
  /** What the responder's key-confirmation MAC must equal. */
  expectedConfirmation: Uint8Array;
}

/** The responder's own secrets for the prekeys the offer names. */
export interface ResponderKeys {
  identitySecret: Uint8Array;
  identityPub: Uint8Array;
  signedPrekeySecret: Uint8Array;
  signedPrekeyPub: Uint8Array;
  signedPrekeyMlkemSecret: Uint8Array;
  signedPrekeyMlkemPub: Uint8Array;
  oneTimePrekey?: {
    x25519Secret: Uint8Array;
    x25519Pub: Uint8Array;
    mlkemSecret: Uint8Array;
    mlkemPub: Uint8Array;
  };
}

interface RespondedHandshake {
  rootKey: Uint8Array;
  transcript: Uint8Array;
  /** Sent with the responder's first message; the initiator checks it. */
  confirmation: Uint8Array;
}

/**
 * An X25519 exchange whose result is all zeros: the peer's public key is of small
 * order. A class of its own so that a caller judging a
 * PEER's key — the ratchet's turn — answers it by name instead of letting a plain
 * `Error` through. One class for both suites' ratchets (suite 2's turn
 * answers it by name too).
 */
export class DegenerateAgreementError extends Error {
  constructor(name: string) {
    super(`pqxdh: ${name} produced an all-zero shared secret (small-order public key)`);
    this.name = "DegenerateAgreementError";
  }
}

/**
 * X25519 that refuses a degenerate result — see the section header.
 *
 * Exported because the ratchet's root turns need exactly the same
 * refusal: a peer that publishes a low-order ratchet key would otherwise null
 * the classical leg of every turn, and a second copy of this check is a second
 * place for it to be forgotten.
 */
export function agree(name: string, secret: Uint8Array, publicKey: Uint8Array): Uint8Array {
  requireLength(`${name} secret`, secret, X25519_BYTES);
  requireLength(`${name} public`, publicKey, X25519_BYTES);
  const shared = x25519SharedSecret(secret, publicKey);
  let bits = 0;
  for (const b of shared) bits |= b;
  if (bits === 0) {
    throw new DegenerateAgreementError(name);
  }
  return shared;
}

/**
 * A fixed X25519 scalar a peer's public key is probed with. Its result is thrown
 * away: only whether the exchange is degenerate is asked. After clamping every
 * scalar is a multiple of 8 and not a multiple of the group order, so ANY such
 * scalar yields all zeros exactly for a key of small order — the probe answers
 * what `agree` would answer for every secret this device could hold.
 */
const X25519_PROBE_SECRET = new Uint8Array(X25519_BYTES).fill(0x5a);

/**
 * Is this an X25519 public key an exchange can be made with — the right length,
 * and not of small order? A verdict, never a throw, for
 * a key a PEER published: judged where its bundle is judged, so a degenerate key
 * is a named refusal of that one device instead of a throw out of
 * `initiateHandshake` that stops a whole fan-out. The check is `agree`'s own,
 * asked once with a probe: a second copy of the all-zero test would be a second
 * place for it to drift.
 */
export function x25519PublicKeyUsable(publicKey: Uint8Array): boolean {
  if (!(publicKey instanceof Uint8Array) || publicKey.length !== X25519_BYTES) return false;
  try {
    agree("probe", X25519_PROBE_SECRET, publicKey);
    return true;
  } catch (err) {
    if (err instanceof DegenerateAgreementError) return false;
    throw err;
  }
}

/**
 * Initiator side: encapsulate, exchange, derive.
 *
 * `bundle` must be one `verifyPrekeyBundle` returned ok for. Passing an
 * unverified bundle here derives a perfectly good root against keys of the
 * gateway's choosing, which is the whole attack.
 *
 * `selection.suite` must be the highest suite `selection.initiatorSuites` and the
 * bundle's `sessionSuites` share — what `selectSessionSuite` answered; any other
 * is a caller's fault and throws (a handshake under a lower suite than both sides
 * accept is the downgrade the advertisement exists to prevent).
 */
export function initiateHandshake(
  bundle: ResponderBundleKeys,
  self: InitiatorKeys,
  domain: PqxdhDomain,
  selection: HandshakeSelection,
): InitiatedHandshake {
  const suite = requireSessionSuite(selection.suite, "handshake selection");
  const highest = selectSessionSuite(selection.initiatorSuites, bundle.sessionSuites, suite);
  if (!highest.ok || highest.suite !== suite) {
    throw new Error(
      `pqxdh: suite ${suite} is not the highest suite of 0x${selection.initiatorSuites.toString(16)} and 0x${bundle.sessionSuites.toString(16)}`,
    );
  }
  const suites = handshakeBindsSuites(suite)
    ? { initiator: selection.initiatorSuites, responder: bundle.sessionSuites }
    : undefined;

  const spkEncaps = MlKem.encapsulate(
    requireLength("PQSPK", bundle.signedPrekeyMlkemPub, MLKEM_PUBLIC_BYTES),
  );
  const opkEncaps = bundle.oneTimePrekey
    ? MlKem.encapsulate(requireLength("PQOPK", bundle.oneTimePrekey.mlkemPub, MLKEM_PUBLIC_BYTES))
    : null;

  const transcript = transcriptHash({
    domain,
    suite,
    suites,
    initiatorIdentityPub: self.identityPub,
    responderIdentityPub: bundle.identityPub,
    ephemeralPub: self.ephemeralPub,
    signedPrekeyPub: bundle.signedPrekeyPub,
    signedPrekeyMlkemPub: bundle.signedPrekeyMlkemPub,
    oneTimePrekeyPub: bundle.oneTimePrekey?.x25519Pub,
    oneTimePrekeyMlkemPub: bundle.oneTimePrekey?.mlkemPub,
    signedPrekeyCiphertext: spkEncaps.cipherText,
    oneTimePrekeyCiphertext: opkEncaps?.cipherText,
  });

  const rootKey = deriveSessionRoot(
    {
      dh1: agree("DH1", self.ephemeralSecret, bundle.signedPrekeyPub),
      dh2: agree("DH2", self.identitySecret, bundle.signedPrekeyPub),
      dh3: agree("DH3", self.ephemeralSecret, bundle.identityPub),
      dh4: bundle.oneTimePrekey
        ? agree("DH4", self.ephemeralSecret, bundle.oneTimePrekey.x25519Pub)
        : undefined,
      ssSpk: spkEncaps.sharedSecret,
      ssOpk: opkEncaps?.sharedSecret,
    },
    transcript,
    domain,
  );

  return {
    rootKey,
    transcript,
    offer: {
      suite,
      ...(suites ? { initiatorSuites: suites.initiator } : {}),
      initiatorIdentityPub: self.identityPub,
      ephemeralPub: self.ephemeralPub,
      spkId: bundle.spkId,
      signedPrekeyCiphertext: spkEncaps.cipherText,
      opkId: bundle.oneTimePrekey?.opkId,
      oneTimePrekeyCiphertext: opkEncaps?.cipherText,
    },
    expectedConfirmation: keyConfirmation(rootKey, transcript),
  };
}

/**
 * Why a responder refuses the suite of a handshake (step 3), in the order
 * it asks:
 *  - `suite-not-accepted`: the suite is not in the responder's CURRENT accepted
 *    set (not the set of the prekey, which may be older);
 *  - `suite-not-highest`: under a session suite, it is not the highest suite the
 *    initiator's set and the named prekey's set share — a selection steered down;
 *  - `suite-below-floor`: it is below the floor the responder holds for the
 *    initiator's device (a pair that reached suite 2 never goes back).
 */
export type HandshakeSuiteRefusal =
  | "suite-not-accepted"
  | "suite-not-highest"
  | "suite-below-floor";

export type HandshakeSuiteVerdict =
  | { ok: true }
  | { ok: false; reason: HandshakeSuiteRefusal; detail: string };

/** What the responder judges a handshake's suite against. */
export interface HandshakeAdmission {
  /** The session suites this build accepts NOW (`ACCEPTED_SESSION_SUITE_BITS`). */
  accepted: number;
  /**
   * The suite floor held for the initiator's device: the lowest suite a session
   * with it may run under. Suite 1 when none has been raised.
   */
  floor: number;
  /**
   * The session suites in this device's prekey the offer names (`spk_id`): what the
   * initiator was served and a suite-2 transcript binds.
   */
  responderSuites: number;
}

/**
 * The responder's three checks of a handshake's suite (step 3), pure. A
 * suite-1 handshake (no sets) is accepted only if 1 is accepted and the floor is 1;
 * a suite-2 handshake also only if 2 is the highest suite both sets share.
 */
export function judgeHandshakeSuite(
  offer: Pick<HandshakeOffer, "suite" | "initiatorSuites">,
  admission: HandshakeAdmission,
): HandshakeSuiteVerdict {
  const suite = requireSessionSuite(offer.suite, "handshake offer");
  const accepted = requireSessionSuites(
    admission.accepted,
    "this device's accepted session suites",
  );
  const floor = requireSessionSuite(admission.floor, "the suite floor");
  // A suite past bit 15 is in no `u16` set: never accepted.
  if (suite > 16 || (accepted & (1 << (suite - 1))) === 0) {
    return {
      ok: false,
      reason: "suite-not-accepted",
      detail: `suite ${suite} is not in this device's accepted set 0x${accepted.toString(16)}`,
    };
  }
  if (handshakeBindsSuites(suite)) {
    const initiator = requireSessionSuites(offer.initiatorSuites, "the initiator's session suites");
    const responder = requireSessionSuites(
      admission.responderSuites,
      "the named prekey's session suites",
    );
    const highest = selectSessionSuite(initiator, responder, 1);
    if (!highest.ok || highest.suite !== suite) {
      return {
        ok: false,
        reason: "suite-not-highest",
        detail: `suite ${suite} is not the highest suite of 0x${initiator.toString(16)} and 0x${responder.toString(16)}`,
      };
    }
  }
  if (suite < floor) {
    return {
      ok: false,
      reason: "suite-below-floor",
      detail: `suite ${suite} is below the floor ${floor} held for the initiator's device`,
    };
  }
  return { ok: true };
}

/** `respondToHandshake`'s refusal of the suite, by its verdict's name. */
export class HandshakeSuiteRefusedError extends Error {
  readonly reason: HandshakeSuiteRefusal;
  constructor(verdict: Extract<HandshakeSuiteVerdict, { ok: false }>) {
    super(`pqxdh: handshake refused, ${verdict.reason}: ${verdict.detail}`);
    this.name = "HandshakeSuiteRefusedError";
    this.reason = verdict.reason;
  }
}

/**
 * Responder side: decapsulate, mirror, derive.
 *
 * `self.oneTimePrekey` is the pair whose id the offer names — looking it up is
 * storage's job. An offer that used a one-time prekey while this side has none
 * to hand is refused rather than derived without: continuing would produce a
 * root the initiator cannot match, which is a silent failure where key confirmation wants
 * a named one.
 *
 * The suite is judged first (`judgeHandshakeSuite`), before anything is derived: a
 * refusal is `HandshakeSuiteRefusedError`, by name.
 */
export function respondToHandshake(
  offer: HandshakeOffer,
  self: ResponderKeys,
  domain: PqxdhDomain,
  admission: HandshakeAdmission,
): RespondedHandshake {
  const verdict = judgeHandshakeSuite(offer, admission);
  if (!verdict.ok) throw new HandshakeSuiteRefusedError(verdict);
  const suite = requireSessionSuite(offer.suite, "handshake offer");
  const suites = handshakeBindsSuites(suite)
    ? { initiator: offer.initiatorSuites as number, responder: admission.responderSuites }
    : undefined;
  if (!suites && offer.initiatorSuites !== undefined) {
    throw new HandshakeOfferError(`pqxdh: a suite-${suite} offer carries no session suites`);
  }

  const offerUsedOpk = Boolean(offer.oneTimePrekeyCiphertext);
  if (offerUsedOpk !== Boolean(self.oneTimePrekey)) {
    throw new HandshakeOfferError(
      offerUsedOpk
        ? "pqxdh: the offer used a one-time prekey this device did not supply"
        : "pqxdh: a one-time prekey was supplied for an offer that used none",
    );
  }

  const transcript = transcriptHash({
    domain,
    suite,
    suites,
    initiatorIdentityPub: offer.initiatorIdentityPub,
    responderIdentityPub: self.identityPub,
    ephemeralPub: offer.ephemeralPub,
    signedPrekeyPub: self.signedPrekeyPub,
    signedPrekeyMlkemPub: self.signedPrekeyMlkemPub,
    oneTimePrekeyPub: self.oneTimePrekey?.x25519Pub,
    oneTimePrekeyMlkemPub: self.oneTimePrekey?.mlkemPub,
    signedPrekeyCiphertext: offer.signedPrekeyCiphertext,
    oneTimePrekeyCiphertext: offer.oneTimePrekeyCiphertext,
  });

  const rootKey = deriveSessionRoot(
    {
      dh1: agree("DH1", self.signedPrekeySecret, offer.ephemeralPub),
      dh2: agree("DH2", self.signedPrekeySecret, offer.initiatorIdentityPub),
      dh3: agree("DH3", self.identitySecret, offer.ephemeralPub),
      dh4: self.oneTimePrekey
        ? agree("DH4", self.oneTimePrekey.x25519Secret, offer.ephemeralPub)
        : undefined,
      ssSpk: MlKem.decapsulate(offer.signedPrekeyCiphertext, self.signedPrekeyMlkemSecret),
      ssOpk:
        self.oneTimePrekey && offer.oneTimePrekeyCiphertext
          ? MlKem.decapsulate(offer.oneTimePrekeyCiphertext, self.oneTimePrekey.mlkemSecret)
          : undefined,
    },
    transcript,
    domain,
  );

  return { rootKey, transcript, confirmation: keyConfirmation(rootKey, transcript) };
}
