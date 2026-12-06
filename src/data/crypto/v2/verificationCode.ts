/**
 * The QR payload two people exchange when verifying each other.
 *
 * WHAT IT CARRIES, AND WHY THAT IS ENOUGH
 *
 * The safety number itself, plus the id of the account displaying it. Nothing
 * else is needed: `SN_acct` is symmetric, so the value Alice computes for the
 * pair is the value Bob computes for the same pair. Alice's device shows hers,
 * Bob's device compares it against the one it computed from the keys IT holds,
 * and a mismatch means the two devices do not hold the same view of each
 * other's account key — which is exactly the substitution attack.
 *
 * The user id is carried so a wrong scan can be NAMED. Without it, scanning
 * the wrong person's code produces a mismatch indistinguishable from an
 * attack, and telling a user they may be under attack when they merely pointed
 * the camera at the wrong phone is how a warning stops being believed.
 *
 * NOTHING HERE IS SECRET. The safety number is derived from public keys and is
 * meant to be read aloud in a café. The QR is a convenience over the digits,
 * not a second channel with different properties — and it carries no more than
 * the digits already do.
 *
 * NOT A URL, DELIBERATELY. A scanned `anchat://` string would be routed by the
 * deep-link handler; this must reach the verification screen and nowhere else.
 */

import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";

const PREFIX = "anchat-verify";
/** Bumped only if the payload's SHAPE changes; unrelated to the safety number's version. */
const CODE_VERSION = "2";

const SAFETY_NUMBER_BYTES = 32;

interface VerificationCode {
  /** The account whose device is DISPLAYING the code. */
  userId: string;
  /** `SN_acct` for the pair, as that device computed it. */
  snValue: Uint8Array;
}

export function encodeVerificationCode(userId: string, snValue: Uint8Array): string {
  if (!userId || userId.includes(":")) {
    throw new Error("encodeVerificationCode: userId must be non-empty and contain no ':'");
  }
  if (snValue.length !== SAFETY_NUMBER_BYTES) {
    throw new Error(
      `encodeVerificationCode: safety number must be ${SAFETY_NUMBER_BYTES} bytes, got ${snValue.length}`,
    );
  }
  return `${PREFIX}:${CODE_VERSION}:${userId}:${toBase64(snValue)}`;
}

type DecodeResult =
  | { ok: true; code: VerificationCode }
  /** Not one of ours — most likely the camera caught some other QR entirely. */
  | { ok: false; reason: "not-an-anchat-code" }
  /** Ours, but from a build that encodes a different shape. */
  | { ok: false; reason: "unsupported-version"; version: string }
  | { ok: false; reason: "malformed" };

/**
 * Parse a scanned string.
 *
 * Returns a typed result rather than throwing. A camera pointed at the world
 * reads barcodes constantly, and most of them are not ours — an unrecognised
 * string is an ordinary event, not an exception. Every rejection still names
 * its reason, so nothing is swallowed: the screen can say "that is not an
 * AnChat code" instead of failing silently.
 */
export function decodeVerificationCode(text: string): DecodeResult {
  const parts = text.split(":");
  if (parts.length !== 4 || parts[0] !== PREFIX) return { ok: false, reason: "not-an-anchat-code" };
  if (parts[1] !== CODE_VERSION)
    return { ok: false, reason: "unsupported-version", version: parts[1] };

  const [, , userId, b64] = parts;
  if (!userId) return { ok: false, reason: "malformed" };

  let snValue: Uint8Array;
  try {
    snValue = fromBase64(b64);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (snValue.length !== SAFETY_NUMBER_BYTES) return { ok: false, reason: "malformed" };

  return { ok: true, code: { userId, snValue } };
}
