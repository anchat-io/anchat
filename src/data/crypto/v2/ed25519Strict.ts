/**
 * Ed25519 verification, strictly.
 *
 * RFC 8032 leaves room for two verifiers to disagree about the same bytes: a
 * signature whose S is not reduced below the group order, or a point encoding
 * that is not canonical, is accepted by some implementations and refused by
 * others. For most uses that is harmless. For the roster chain it is not: a
 * link's hash covers its signatures (`H(N)`), so a second valid encoding of
 * the SAME signature would be a second link at the same version — a fork that
 * is not one, reported as equivocation by every peer that saw both.
 *
 * So every signature the chain rests on is checked strictly
 * (RFC 8032 strict): non-canonical S, R and A are refused. The Go side uses
 * `crypto/ed25519`, and the shared test vectors (tests/vectors/) pin the two
 * to the same answers.
 *
 * SIGNING is unchanged (deterministic, canonical by construction);
 * only acceptance is tightened.
 */

import { ed25519VerifyStrict } from "@/data/crypto/core";

/**
 * The check runs in the native crypto core (`ed25519-dalek` `verify_strict` plus an
 * explicit canonical-`y` check on the key), which refuses what this file
 * has always refused: a non-reduced S, a small-order or non-canonical key, a
 * non-canonical R. A malformed input is a refusal, not a fault. The accept/refuse
 * set is `tests/vectors/roster-chain.json`'s, shared with the Go side.
 */
export function verifyEd25519Strict(
  signature: Uint8Array,
  message: Uint8Array,
  publicKey: Uint8Array,
): boolean {
  return ed25519VerifyStrict(signature, message, publicKey);
}
