/**
 * Verifying a prekey bundle before a handshake uses it.
 *
 * WHY THIS EXISTS AT ALL
 *
 * `prekeys-publish` deliberately does not check `device_sig`, and it says so:
 * the gateway is untrusted by construction, so a check it performs proves
 * nothing to anyone. The guarantee has to be produced where it is consumed —
 * here, on the device about to encrypt to these keys. Until this ran, a
 * namespace operator could hand out a bundle of its own keys and read
 * everything sent to that contact.
 *
 * WHAT A BUNDLE MUST SURVIVE
 *
 * 1. The device credential is signed by the peer's ACCOUNT key. One
 *    signature covers all three device keys at once, so a gateway cannot take
 *    the X25519 from one credential and the ML-KEM from another.
 * 2. The credential names the KEYS the peer's signed roster lists for that
 *    device — matched by the keys hash the roster commits to, not by device id.
 *    A credential that verifies but is not in the roster is a device the
 *    account never admitted; one whose keys differ from the roster's is a
 *    substitution. A credential with the same keys and another window is the
 *    same device, before or after a renewal.
 * 3. The device has not lapsed — by the window the ROSTER lists for it, never
 *    the presented copy's: a renewal moves only the window, and a copy from
 *    before it would otherwise make a live device look lapsed, or one from after it a lapsed device look live.
 * 4. The signed prekey carries ONE device signature over its own canonical
 *    tuple, verified under the credential's Ed25519 key — which step
 *    1 has just tied to the account.
 * 5. Every key is the length its algorithm says it is.
 * 6. The signed prekey advertises the session suites the device accepts, inside the bytes it signed: a set this build reads — not zero (a
 *    prekey of an older shape), and naming at least one suite it knows (a bit
 *    for a suite it does not know is kept).
 * 7. Every key can be USED: no X25519 key of small
 *    order, no ML-KEM key that fails FIPS 203's input check. A signature proves
 *    who chose a key, not that a handshake can be made with it, and an unusable
 *    one threw out of `initiateHandshake` and stopped the whole fan-out.
 *
 * The one-time prekey is deliberately NOT signed and cannot be: it is
 * drawn from a pool the gateway serves. Substituting it is caught elsewhere —
 * the transcript binds its real bytes, so a swapped OPK produces a
 * different session root on the two sides rather than a readable session.
 *
 * FAIL-CLOSED, AND NAMED. Every failure returns a verdict with a reason rather
 * than a boolean. The caller must refuse the handshake on any of them; the
 * reason exists so "the gateway served a credential the roster does not list"
 * is distinguishable in a log from "this contact's credential expired", which
 * are the same non-answer to the user and very different answers to us.
 */

import { verifyEd25519Strict } from "./ed25519Strict";

import {
  canonicalDeviceCredential,
  canonicalSignedPrekey,
  DELIVERY_KEYS_HASH_BYTES,
  type DeviceCredentialFields,
} from "./canonical";
import { DeliveryKeyMismatchError, requireDeliveryKeysMatch } from "./deliveryKey";
import { verifyAccountIdentitySignature } from "./accountIdentity";
import {
  MissingSessionSuitesError,
  requireKnownSuite,
  requireSessionSuites,
  suiteRefusalVerdict,
  unhandledSuiteRefusal,
  UnsupportedSessionSuitesError,
} from "./cipherSuite";
import { entryHoldsKeys, entryValidAt, type SignedRoster } from "./roster";
import { MLKEM_PUBLIC_BYTES, X25519_BYTES, x25519PublicKeyUsable } from "./pqxdh";
import { MlKem } from "../pqc/MlKem";

const ED25519_PUBLIC_BYTES = 32;
const ED25519_SIGNATURE_BYTES = 64;

/** The device credential half of a fetched bundle. */
interface BundleCredential {
  /** As the server stored it; the account signed it inside the credential's bytes. */
  suite: number;
  userId: string;
  deviceId: string;
  ed25519Pub: Uint8Array;
  x25519Pub: Uint8Array;
  mlkemPub: Uint8Array;
  /** The delivery-key commitment the account signed inside the credential. */
  deliveryKeysHash: Uint8Array;
  accountSig: Uint8Array;
  createdAt: string;
  expiresAt: string;
}

/** The signed prekey half: one device signature over the whole tuple. */
interface BundleSignedPrekey {
  /** As the server stored it; the device signed it inside the prekey's bytes. */
  suite: number;
  /**
   * The session suites the device accepts, a `u16` bitmap signed inside
   * the prekey's bytes: what an initiator selects against and a suite-2 handshake
   * binds. 0 when the server served none (a v4 prekey, an older row).
   */
  sessionSuites: number;
  spkId: string;
  /** The device's rotation number, inside the bytes it signed. */
  spkSeq: number;
  x25519SpkPub: Uint8Array;
  mlkemSpkPub: Uint8Array;
  deviceSig: Uint8Array;
  createdAt: string;
}

/** The one-time prekey, when the pool was not exhausted. Unsigned by design. */
interface BundleOneTimePrekey {
  opkId: string;
  x25519OpkPub: Uint8Array;
  mlkemOpkPub: Uint8Array;
}

/**
 * The device's delivery key, served beside its credential: what a deposit
 * to it is sealed to. Checked against the credential's commitment before use.
 */
interface BundleDeliveryKeys {
  x25519Pub: Uint8Array;
  mlkemPub: Uint8Array;
}

export interface PrekeyBundle {
  credential: BundleCredential;
  deliveryKeys: BundleDeliveryKeys;
  signedPrekey: BundleSignedPrekey;
  oneTimePrekey?: BundleOneTimePrekey;
}

export type BundleVerdict =
  | { ok: true }
  /**
   * The credential or the signed prekey names a cipher suite this build does not
   * know. A fact about the READER (update the app), apart from every verdict
   * about the keys: the bundle may be perfectly genuine.
   */
  | { ok: false; reason: "unsupported-suite"; detail: string }
  /** The credential or the signed prekey names no suite: an object of an older shape. */
  | { ok: false; reason: "no-suite"; detail: string }
  /**
   * The credential or the signed prekey names a SESSION suite:
   * known to this build, and never the suite of either object. No build makes one;
   * the same answer on the next fetch.
   */
  | { ok: false; reason: "wrong-scope"; detail: string }
  /**
   * The signed prekey names no session suites (absent or 0): an object of an older
   * shape — `anchat-prekey-v4` and before — refused by name.
   */
  | { ok: false; reason: "no-session-suites"; detail: string }
  /**
   * The signed prekey's session suites hold a bit for a suite this build does not
   * know: a fact about the READER, as `unsupported-suite` is.
   */
  | { ok: false; reason: "unsupported-session-suites"; detail: string }
  /** A key or signature is not the length its algorithm defines. */
  | { ok: false; reason: "malformed"; detail: string }
  /** The account did not sign this credential. */
  | { ok: false; reason: "bad-credential-signature" }
  /** The roster does not list this device at all — the account never admitted it. */
  | { ok: false; reason: "device-not-in-roster" }
  /** The roster lists the device with a DIFFERENT credential — substitution. */
  | { ok: false; reason: "credential-mismatch" }
  /** The roster revoked this device. */
  | { ok: false; reason: "device-revoked" }
  /** The credential's validity window has passed. */
  | { ok: false; reason: "credential-expired" }
  /** The device did not sign this signed prekey. */
  | { ok: false; reason: "bad-prekey-signature" }
  /**
   * The delivery keys served beside the credential are not the ones it commits
   * to (`delivery_keys_mismatch`): the credential is the account's, the keys
   * next to it are not, and nothing may be sealed to them.
   */
  | { ok: false; reason: "delivery-keys-mismatch" }
  /**
   * A key of the bundle no handshake or seal can be made with: an X25519 key of small order (the exchange is all zeros), or an ML-KEM
   * key that fails FIPS 203's input check. The device published it (or, for the
   * unsigned one-time prekey, the server served it): `detail` names which key.
   * A finding about the keys, so the device is refused for this send and the
   * next, and the fan-out goes on to the others.
   */
  | { ok: false; reason: "prekey-key-invalid"; detail: string };

function wrongLength(name: string, value: Uint8Array, expected: number): string | null {
  if (!(value instanceof Uint8Array) || value.length !== expected) {
    const got = value instanceof Uint8Array ? `${value.length}` : typeof value;
    return `${name}: expected ${expected} bytes, got ${got}`;
  }
  return null;
}

function credentialFields(c: BundleCredential): DeviceCredentialFields {
  return {
    suite: c.suite,
    userId: c.userId,
    deviceId: c.deviceId,
    ed25519Pub: c.ed25519Pub,
    x25519Pub: c.x25519Pub,
    mlkemPub: c.mlkemPub,
    deliveryKeysHash: c.deliveryKeysHash,
    createdAt: c.createdAt,
    expiresAt: c.expiresAt,
  };
}

/** The suites of a bundle as a verdict: known to this build, or the reader's own fact. */
function suiteVerdict(
  suites: ReadonlyArray<{ what: string; suite: number }>,
): Extract<BundleVerdict, { reason: "unsupported-suite" | "no-suite" | "wrong-scope" }> | null {
  for (const { what, suite } of suites) {
    try {
      requireKnownSuite(suite, what);
    } catch (err) {
      const refusal = suiteRefusalVerdict(err);
      if (refusal === null) throw err;
      const detail = refusal.error.message;
      switch (refusal.kind) {
        case "unsupported":
          return { ok: false, reason: "unsupported-suite", detail };
        // A suite read off one field has no second copy to disagree with: a mismatch is
        // the registry's refusal of a field no build writes, as an absent one is.
        case "missing":
        case "mismatch":
          return { ok: false, reason: "no-suite", detail };
        case "wrong-scope":
          return { ok: false, reason: "wrong-scope", detail };
        default:
          return unhandledSuiteRefusal(refusal);
      }
    }
  }
  return null;
}

/** The advertisement of a signed prekey as a verdict: a set this build reads, or its own fact. */
function sessionSuitesVerdict(
  bits: number,
): Extract<BundleVerdict, { reason: "no-session-suites" | "unsupported-session-suites" }> | null {
  try {
    requireSessionSuites(bits, "signed prekey");
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    if (err instanceof MissingSessionSuitesError)
      return { ok: false, reason: "no-session-suites", detail };
    if (err instanceof UnsupportedSessionSuitesError)
      return { ok: false, reason: "unsupported-session-suites", detail };
    throw err;
  }
  return null;
}

type CredentialVerdict = Extract<
  BundleVerdict,
  | { ok: true }
  | {
      reason:
        | "unsupported-suite"
        | "no-suite"
        | "wrong-scope"
        | "bad-credential-signature"
        | "device-not-in-roster"
        | "credential-mismatch"
        | "device-revoked"
        | "credential-expired";
    }
>;

/**
 * Is this the device credential the account signed AND its roster admits?
 *
 * Steps 1-3 of the list at the top of this file, on their own, because two
 * parties ask exactly this question and must get exactly one answer: the
 * initiator of a handshake about the credential in a fetched bundle, and the
 * responder about the credential the initiator carried in. A second copy of the check would be a second
 * place for revocation-before-signature to be reordered.
 *
 * Lengths are the caller's to check: both callers parse strictly before
 * asking, and a verifier that re-checked them would be a second parser.
 */
export function verifyDeviceCredential(
  cred: BundleCredential,
  accountPublicKey: Uint8Array,
  roster: SignedRoster,
  /** Server time (`ServerClock.nowMs`), never the raw device clock. */
  nowMs: number,
): CredentialVerdict {
  // 0. A suite this build cannot read is not a bad signature: the signed bytes
  //    are not even defined for it.
  const suiteProblem = suiteVerdict([{ what: "device credential", suite: cred.suite }]);
  if (suiteProblem) return suiteProblem;

  // 1. The account signed this credential.
  const credentialBytes = canonicalDeviceCredential(credentialFields(cred));
  if (!verifyAccountIdentitySignature(credentialBytes, cred.accountSig, accountPublicKey)) {
    return { ok: false, reason: "bad-credential-signature" };
  }

  // 2. The roster admits this exact credential. Revocation is checked first:
  //    a revoked device's credential still verifies — it was genuinely signed,
  //    just disowned since — so a caller short-circuiting on "signature ok"
  //    would accept precisely the device the account went out of its way to
  //    remove.
  if (roster.revoked.some(r => r.deviceId === cred.deviceId)) {
    return { ok: false, reason: "device-revoked" };
  }
  const entry = roster.devices.find(d => d.deviceId === cred.deviceId);
  if (!entry) return { ok: false, reason: "device-not-in-roster" };
  // The entry names the device by its keys: the same keys under
  // another window are the same device, renewed; other keys are not.
  if (!entryHoldsKeys(entry, credentialFields(cred))) {
    return { ok: false, reason: "credential-mismatch" };
  }

  // 3. Not lapsed, by the roster's window and server time.
  if (!entryValidAt(entry, nowMs)) {
    return { ok: false, reason: "credential-expired" };
  }
  return { ok: true };
}

/**
 * Verify a fetched bundle against the peer's account key and their verified
 * roster.
 *
 * `roster` must already have been accepted by the chain rule (`walkChain`) —
 * this function checks that the bundle belongs to that roster, not that the
 * roster itself is genuine.
 * Passing an unverified roster here would move the trust one step back and
 * leave it nowhere.
 *
 * `nowMs` is a parameter — server time, from `ServerClock` — for the same
 * reason the time is one in `isRosterStale`: expiry judged against a clock the
 * holder controls is not expiry, and this project has already shipped an
 * incident where a frozen clock made every timestamp a constant.
 */
export function verifyPrekeyBundle(
  bundle: PrekeyBundle,
  peerAccountPublicKey: Uint8Array,
  roster: SignedRoster,
  nowMs: number,
): BundleVerdict {
  const { credential: cred, signedPrekey: spk, oneTimePrekey: opk } = bundle;

  const lengthProblem =
    wrongLength("ed25519_pub", cred.ed25519Pub, ED25519_PUBLIC_BYTES) ??
    wrongLength("x25519_pub", cred.x25519Pub, X25519_BYTES) ??
    wrongLength("mlkem_pub", cred.mlkemPub, MLKEM_PUBLIC_BYTES) ??
    wrongLength("delivery_keys_hash", cred.deliveryKeysHash, DELIVERY_KEYS_HASH_BYTES) ??
    wrongLength("delivery_x25519_pub", bundle.deliveryKeys.x25519Pub, X25519_BYTES) ??
    wrongLength("delivery_mlkem_pub", bundle.deliveryKeys.mlkemPub, MLKEM_PUBLIC_BYTES) ??
    wrongLength("account_sig", cred.accountSig, ED25519_SIGNATURE_BYTES) ??
    wrongLength("x25519_spk_pub", spk.x25519SpkPub, X25519_BYTES) ??
    wrongLength("mlkem_spk_pub", spk.mlkemSpkPub, MLKEM_PUBLIC_BYTES) ??
    wrongLength("device_sig", spk.deviceSig, ED25519_SIGNATURE_BYTES) ??
    (opk
      ? (wrongLength("x25519_opk_pub", opk.x25519OpkPub, X25519_BYTES) ??
        wrongLength("mlkem_opk_pub", opk.mlkemOpkPub, MLKEM_PUBLIC_BYTES))
      : null);
  if (lengthProblem) return { ok: false, reason: "malformed", detail: lengthProblem };

  const spkSuiteProblem = suiteVerdict([{ what: "signed prekey", suite: spk.suite }]);
  if (spkSuiteProblem) return spkSuiteProblem;
  // Before the signature, as the suite is: the signed bytes are not defined for a
  // set that names nothing, and a v4 prekey is named as what it is, not as a bad
  // signature.
  const advertisementProblem = sessionSuitesVerdict(spk.sessionSuites);
  if (advertisementProblem) return advertisementProblem;

  const credentialVerdict = verifyDeviceCredential(cred, peerAccountPublicKey, roster, nowMs);
  if (!credentialVerdict.ok) return credentialVerdict;

  // 4. The device signed its own signed prekey — and step 1 tied that device
  //    key to the account, so the chain reaches the peer's identity.
  const prekeyBytes = canonicalSignedPrekey({
    suite: spk.suite,
    sessionSuites: spk.sessionSuites,
    deviceId: cred.deviceId,
    spkId: spk.spkId,
    spkSeq: spk.spkSeq,
    x25519SpkPub: spk.x25519SpkPub,
    mlkemSpkPub: spk.mlkemSpkPub,
    createdAt: spk.createdAt,
  });
  if (!verifyEd25519Strict(spk.deviceSig, prekeyBytes, cred.ed25519Pub)) {
    return { ok: false, reason: "bad-prekey-signature" };
  }

  // 5. The delivery keys are the ones the credential (step 1: the account's)
  //    commits to. Asked after the signature, so a mismatch names the keys,
  //    never a credential nobody signed.
  try {
    requireDeliveryKeysMatch(
      cred.deliveryKeysHash,
      cred.suite,
      bundle.deliveryKeys.x25519Pub,
      bundle.deliveryKeys.mlkemPub,
      "prekey bundle",
    );
  } catch (err) {
    if (err instanceof DeliveryKeyMismatchError) {
      return { ok: false, reason: "delivery-keys-mismatch" };
    }
    throw err;
  }

  // 7. Every key a handshake or a seal will use can be used. Judged last,
  //    so a key nobody signed is named by its signature, and a signed key that
  //    is unusable is named as the device's own: a refusal of that device, never
  //    a throw out of `initiateHandshake` that stops every other target with it.
  const unusableKey = unusableBundleKey(bundle);
  if (unusableKey) return { ok: false, reason: "prekey-key-invalid", detail: unusableKey };

  return { ok: true };
}

/** The name of the first key of the bundle no exchange or encapsulation accepts, or null. */
function unusableBundleKey(bundle: PrekeyBundle): string | null {
  const { credential: cred, deliveryKeys, signedPrekey: spk, oneTimePrekey: opk } = bundle;
  const x25519: Array<[string, Uint8Array]> = [
    ["x25519_pub", cred.x25519Pub],
    ["delivery_x25519_pub", deliveryKeys.x25519Pub],
    ["x25519_spk_pub", spk.x25519SpkPub],
  ];
  const mlkem: Array<[string, Uint8Array]> = [
    ["mlkem_pub", cred.mlkemPub],
    ["delivery_mlkem_pub", deliveryKeys.mlkemPub],
    ["mlkem_spk_pub", spk.mlkemSpkPub],
  ];
  if (opk) {
    x25519.push(["x25519_opk_pub", opk.x25519OpkPub]);
    mlkem.push(["mlkem_opk_pub", opk.mlkemOpkPub]);
  }
  for (const [name, key] of x25519) {
    if (!x25519PublicKeyUsable(key)) return `${name}: small-order X25519 key`;
  }
  for (const [name, key] of mlkem) {
    if (!MlKem.publicKeyUsable(key)) return `${name}: ML-KEM key fails the input check`;
  }
  return null;
}
