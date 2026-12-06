/**
 * Stealth pair-code utilities.
 *
 * The pair-code lets two stealth users find each other without exposing
 * stealth users to general search. The code is exchanged out-of-band; entering
 * it in the search field returns the matching user even when stealth would
 * otherwise hide them.
 *
 * Format: 6 chars from a 32-char Crockford-style alphabet (no 0/1/I/O — all
 * look-alikes are excluded so the code can be read aloud or copied without
 * confusion). 32^6 ≈ 1.07 billion combinations.
 */

import { requireHealthyRng } from "@/data/crypto/rng/healthCheck";
import { randomBytes } from "@/data/crypto/v2/deviceIdentity";

/**
 * The 32 symbols: A-Z without I and O, digits 2-9 (24 + 8). `b & 0x1f` maps a random byte
 * onto it with no modulo bias (256 % 32 == 0).
 */
const STEALTH_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const STEALTH_CODE_LENGTH = 6;

/**
 * A fresh pair code, drawn ON THIS DEVICE from the one CSPRNG path every v2 secret uses: the server never generates it and never
 * stores it — it checks the format, keeps the keyed tag, and answers a tag another account
 * holds with a named CONFLICT, after which the device draws another.
 */
export function generateStealthCode(): string {
  requireHealthyRng();
  const bytes = randomBytes(STEALTH_CODE_LENGTH);
  let out = "";
  for (let i = 0; i < STEALTH_CODE_LENGTH; i++) out += STEALTH_ALPHABET[bytes[i] & 0x1f];
  return out;
}

/** Strict uppercase regex matching a single full pair-code. */
const STEALTH_CODE_REGEX = /^[A-HJ-NP-Z2-9]{6}$/;

/**
 * Returns true when the trimmed query is exactly a pair-code shape.
 * Strict: only uppercase letters / digits from the alphabet are accepted —
 * the user must type the code exactly as it was generated.
 */
export function looksLikeStealthCode(query: string): boolean {
  return STEALTH_CODE_REGEX.test(query.trim());
}
