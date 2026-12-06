/**
 * Safety numbers and the device-roster commitment.
 *
 * THE ATTACK THIS EXISTS FOR
 *
 * The gateway is untrusted. It serves account keys and rosters, so it can
 * hand Bob a key of its own choosing in place of Alice's and read everything
 * between them. Nothing inside the protocol detects that — every signature
 * verifies, because the attacker signed it. The only thing that catches it is
 * two humans comparing a value derived from the keys they each actually hold.
 * This check is what turns a silent key substitution by the gateway into one
 * the two people can see, which is why it was built before the
 * ratchet.
 *
 * TWO VALUES, NOT ONE — AND THE REASON IS A REAL CONTRADICTION
 *
 * A single number cannot both stay stable across the user's own device changes
 * and reveal a maliciously added device. The draft asked for both. The protocol
 * resolves it by splitting the object:
 *
 *   SN_acct  the human-verified anchor. Derived from the two ACCOUNT keys
 *            only, so it survives the peer adding or losing a device. Rare
 *            changes, high signal, no alarm fatigue.
 *   RC       the roster commitment. Changes on every device event, and is
 *            re-scannable so a device addition is CONFIRMED rather than merely
 *            announced.
 *
 * Verifying `SN_acct` proves the peer controls `I_acct` and therefore signs
 * their roster. It does NOT prove the roster is the one they intended — that
 * is what `RC` is for. Both are shown together so a user who has
 * "verified" is not misled into trusting an unaudited fan-out device.
 */

import { concat, constantTimeEqual, stringToBytes, toBase64 } from "@/data/crypto/utils/encoding";
import { canonicalBytes, type DeviceRosterFields } from "./canonical";
import { hkdfSha256, sha256, sha512 } from "@/data/crypto/core";

const LABEL_SAFETY_NUMBER = "anchat-safety-number-v2";
const LABEL_ROSTER_COMMIT = "anchat-roster-commit-v4";

const ACCOUNT_PUBLIC_KEY_BYTES = 32;
const ROOT_HASH_BYTES = 32;

/**
 * Per-account fingerprint parameters: the iterated SHA-512 safety-number construction.
 *
 * ITERATION IS NOT DECORATION. In practice people compare a PREFIX of the
 * number, not all sixty digits — they read the first group or two aloud and
 * stop. That turns the attacker's problem from "find a key matching 199 bits"
 * into "find a key matching the handful of digits this pair will actually
 * check", which is cheap against a single hash. Iterating the fingerprint
 * multiplies the cost of every candidate key the attacker grinds, so a partial
 * comparison stays expensive to defeat. 5200 rounds of SHA-512 is the
 * established figure and costs well under a millisecond here.
 *
 * The version prefix is domain separation for the construction itself: if the
 * fingerprint rule ever changes, numbers from the two rules must not collide,
 * or a user could "verify" against a value computed by different rules.
 */
const FINGERPRINT_VERSION = 0;
const FINGERPRINT_ITERATIONS = 5200;
const FINGERPRINT_BYTES = 30;
/** The length of one account's fingerprint (`accountFingerprint`): what a friend QR carries. */
export const ACCOUNT_FINGERPRINT_BYTES = FINGERPRINT_BYTES;

/** Groups of five digits shown to the user. */
const SAFETY_NUMBER_GROUPS = 12;
const ROSTER_COMMIT_GROUPS = 6;
const GROUP_STATE_GROUPS = 12;
const DIGITS_PER_GROUP = 5;
const GROUP_BYTES = 5;

export interface AccountIdentityRef {
  userId: string;
  /** The peer's `I_acct` public key (Ed25519, 32 bytes). */
  accountPublicKey: Uint8Array;
  /**
   * H(genesis) of the account's roster chain. Bound into the
   * number beside the key: the root never changes, so the number stays as
   * stable as before, and a fabricated genesis — even one carrying the real
   * key and the real (public) recovery key — is a DIFFERENT number.
   */
  rootHash: Uint8Array;
}

interface Commitment {
  /** The commitment itself — what the protocol defines, and what is stored/compared. */
  value: Uint8Array;
  /** Its display encoding, grouped for reading aloud. */
  digits: string;
}

function u16be(n: number): Uint8Array {
  return new Uint8Array([(n >>> 8) & 0xff, n & 0xff]);
}

/**
 * Memoized, keyed by the exact inputs.
 *
 * The 5200 SHA-512 rounds that make a partial comparison expensive to defeat
 * also make this the slowest thing on a screen that renders it — and the
 * conversation banner asks for it on every chat open, for every contact. The
 * function is pure, so caching its output is invisible except in latency:
 * a different key or a different account id is a different entry, and there is
 * no state to go stale. Bounded by the number of contacts ever displayed.
 */
const fingerprintCache = new Map<string, Uint8Array>();

/**
 * A single account's fingerprint (30 bytes).
 *
 * Bound to `userId` as well as the key. Without it the same key presented
 * under two account identities produces the same fingerprint, and a user who
 * verified one would silently be verifying the other — the unknown-key-share
 * shape. The binding costs nothing and removes the case.
 */
export function accountFingerprint(
  accountPublicKey: Uint8Array,
  rootHash: Uint8Array,
  userId: string,
): Uint8Array {
  if (accountPublicKey.length !== ACCOUNT_PUBLIC_KEY_BYTES) {
    throw new Error(
      `accountFingerprint: expected a ${ACCOUNT_PUBLIC_KEY_BYTES}-byte account key, got ${accountPublicKey.length}`,
    );
  }
  if (rootHash.length !== ROOT_HASH_BYTES) {
    throw new Error(
      `accountFingerprint: expected a ${ROOT_HASH_BYTES}-byte chain root, got ${rootHash.length}`,
    );
  }
  if (!userId) throw new Error("accountFingerprint: userId is required");

  const cacheKey = `${userId}|${toBase64(accountPublicKey)}|${toBase64(rootHash)}`;
  const hit = fingerprintCache.get(cacheKey);
  if (hit) return hit;

  // The identity being fingerprinted is the key AND the chain it roots.
  const identity = concat(accountPublicKey, rootHash);
  let h = sha512(concat(u16be(FINGERPRINT_VERSION), identity, stringToBytes(userId)));
  for (let i = 0; i < FINGERPRINT_ITERATIONS; i++) {
    h = sha512(concat(h, identity));
  }
  const fingerprint = h.slice(0, FINGERPRINT_BYTES);
  fingerprintCache.set(cacheKey, fingerprint);
  return fingerprint;
}

/** Byte-lexicographic order, so both sides sort the pair identically. */
function lexLessOrEqual(a: Uint8Array, b: Uint8Array): boolean {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return a.length <= b.length;
}

/**
 * `SN_acct(A,B)` — the stable, human-verified anchor.
 *
 * Symmetric by construction: the two fingerprints are sorted before hashing,
 * so Alice and Bob compute the same value without agreeing on who is "first".
 *
 * PLAIN CONCATENATION IS SAFE HERE, and only here. `canonical.ts` frames every
 * field because a roster's device ids are variable-length and attacker-
 * influenced, so a boundary can be moved. These three operands are a
 * compile-time constant label and two fingerprints of exactly
 * FINGERPRINT_BYTES each — there is no boundary to move. Written this way so
 * the implementation matches the protocol's formula byte for byte and an auditor
 * computing it by hand gets the same number. If any operand ever becomes
 * variable-length this MUST move to `canonicalBytes`.
 */
export function safetyNumber(a: AccountIdentityRef, b: AccountIdentityRef): Commitment {
  const fpA = accountFingerprint(a.accountPublicKey, a.rootHash, a.userId);
  const fpB = accountFingerprint(b.accountPublicKey, b.rootHash, b.userId);
  const [first, second] = lexLessOrEqual(fpA, fpB) ? [fpA, fpB] : [fpB, fpA];

  const value = sha256(concat(stringToBytes(LABEL_SAFETY_NUMBER), first, second));
  return {
    value,
    digits: formatDigits(value, "anchat-safety-number-digits-v2", SAFETY_NUMBER_GROUPS),
  };
}

/**
 * `RC(X)` — the device-roster commitment.
 *
 * Hashed over the ACTIVE device set, length-framed (`canonicalBytes`) — never
 * plain concatenation: device ids are variable-length and chosen by the party
 * being verified, so an unframed boundary between an id and the next hash could
 * be moved to produce a different set with an identical commitment.
 *
 * Only the active set: it is the fan-out set a human
 * confirms. Hashing the whole signed roster, as v2 did, changed RC on every
 * expiry refresh and on clearing a revoked entry — prompting "a device was
 * added or removed" when none was, which is the alarm fatigue the key-change prompt must
 * avoid.
 *
 * Over each device's KEYS (`keys_hash`), not its credential hash (v4):
 * a credential renewal moves the credential hash every month or so while the
 * device stays exactly what the user verified, and must not unverify the
 * contact. Neither does a change of primary — the role is not in here.
 */
export function rosterCommitment(roster: DeviceRosterFields): Commitment {
  // The ACTIVE device set only: the fan-out set a human confirms.
  // An expiry refresh or clearing a revoked entry changes nothing here, so it
  // prompts nobody; a device arriving or leaving does.
  const devices = [...roster.devices].sort((a, b) =>
    a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0,
  );
  const fields: Array<string | number | Uint8Array> = [
    LABEL_ROSTER_COMMIT,
    roster.userId,
    devices.length,
  ];
  for (const d of devices) fields.push(d.deviceId, d.keysHash);
  const value = sha256(canonicalBytes(fields));
  return {
    value,
    digits: formatDigits(value, "anchat-roster-commit-digits-v2", ROSTER_COMMIT_GROUPS),
  };
}

/**
 * The group's safety indicator — a group state hash, rendered for a human.
 *
 * Takes the hash rather than the chain, because computing it is the chain's
 * business (`groupState.ts`) and rendering commitments is this module's. The
 * separation also keeps the honest limit visible at the call site: the digits
 * shown are only as meaningful as the verification that produced the hash, and
 * a caller that formats an unverified head has produced a number that looks
 * exactly like a verified one.
 *
 * TWELVE GROUPS, the same length as a safety number and twice the roster
 * commitment's. The roster commitment is short because it is read beside the
 * account number, which carries the identity claim — it only distinguishes
 * device sets for an identity already confirmed. This one is read ALONE and is
 * the whole claim being made, so it gets the full length.
 */
export function groupStateIndicator(stateHash: Uint8Array): Commitment {
  return {
    value: stateHash,
    digits: formatDigits(stateHash, "anchat-group-state-digits-v2", GROUP_STATE_GROUPS),
  };
}

/**
 * Render a commitment as groups of five decimal digits.
 *
 * The commitment is 32 bytes; the display needs five bytes per group, so the
 * material is EXPANDED rather than truncated — truncating would cap the
 * display at six groups and throw away most of the value's strength. HKDF is
 * the standard way to stretch a pseudorandom value to a required length, and
 * the `info` string keeps the safety number's digits and the roster
 * commitment's digits on separate expansions.
 *
 * This is presentation only. `value` is the commitment the protocol defines and is
 * what gets stored and compared; the digits are how a human reads it.
 */
function formatDigits(value: Uint8Array, info: string, groups: number): string {
  const material = hkdfSha256(value, "", info, groups * GROUP_BYTES);
  const out: string[] = [];
  for (let g = 0; g < groups; g++) {
    const o = g * GROUP_BYTES;
    // A 40-bit big-endian integer. Built with arithmetic, not bit shifts:
    // JavaScript's bitwise operators are 32-bit and would silently drop the
    // top byte of every group.
    const n =
      material[o] * 2 ** 32 +
      material[o + 1] * 2 ** 24 +
      material[o + 2] * 2 ** 16 +
      material[o + 3] * 2 ** 8 +
      material[o + 4];
    out.push(String(n % 10 ** DIGITS_PER_GROUP).padStart(DIGITS_PER_GROUP, "0"));
  }
  return out.join(" ");
}

/**
 * Do two commitments match?
 *
 * Constant-time. A commitment is public, so this is not protecting a secret —
 * it is keeping the comparison free of a timing side channel that a future
 * caller might rely on being absent, and costing nothing to have.
 */
export function commitmentsMatch(a: Uint8Array, b: Uint8Array): boolean {
  return constantTimeEqual(a, b);
}
