/**
 * THE PROFILE KEYS.
 *
 * One root key per account (`K_p`, 32 random bytes, one per epoch) lives on the
 * owner's devices and nowhere else. Two independent keys are derived from it:
 *
 *   K_full(e) opens the `full` blob (card + bio + screenshot block)
 *   K_card(e) opens the `card` blob (username, name, avatar, Ghost Trail)
 *
 * They are independent outputs of HKDF, so holding one derives neither the
 * other nor `K_p`: a public group's co-member holds the card key and can
 * read the card, never the bio; and a key holder cannot pass for the owner.
 * A GRANT carries the derived key, never `K_p` (that goes only between the
 * owner's own devices).
 *
 * The HKDF `info` is length-framed (canonical.ts) rather than the plain
 * concatenation the protocol writes with `∥`: `user_id` is a variable-length string
 * directly before a counter, and the codebase's rule is that no structure a
 * key or a signature rests on is a bare concatenation.
 */

import { requireHealthyRng } from "../rng/healthCheck";
import { canonicalBytes } from "./canonical";
import { randomBytes } from "./deviceIdentity";
import { hkdfSha256 } from "@/data/crypto/core";

/** Which of the two blobs, and which key. The numbers are on the wire. */
export const PROFILE_TIER_FULL = 1;
export const PROFILE_TIER_CARD = 2;
export type ProfileTier = typeof PROFILE_TIER_FULL | typeof PROFILE_TIER_CARD;

export function isProfileTier(value: unknown): value is ProfileTier {
  return value === PROFILE_TIER_FULL || value === PROFILE_TIER_CARD;
}

export const PROFILE_KEY_BYTES = 32;

const LABEL_FULL = "anchat-profile-full-v2";
const LABEL_CARD = "anchat-profile-card-v2";

/** Epochs start at 1 and are a u32 on the wire. 0 is "no key held". */
export const PROFILE_EPOCH_NONE = 0;
export const PROFILE_EPOCH_FIRST = 1;
export const PROFILE_EPOCH_MAX = 0xffffffff;

export function assertEpoch(epoch: number, what: string): void {
  if (!Number.isInteger(epoch) || epoch < PROFILE_EPOCH_FIRST || epoch > PROFILE_EPOCH_MAX) {
    throw new Error(`${what}: epoch ${String(epoch)} is not a u32 of at least 1`);
  }
}

/** A fresh `K_p`, drawn from the one CSPRNG path every v2 secret uses. */
export function generateProfileRootKey(): Uint8Array {
  requireHealthyRng();
  return randomBytes(PROFILE_KEY_BYTES);
}

/** `K_tier(e)` — the key a grant carries and a blob of that tier and epoch is sealed under. */
export function deriveProfileKey(
  root: Uint8Array,
  tier: ProfileTier,
  userId: string,
  epoch: number,
): Uint8Array {
  if (root.length !== PROFILE_KEY_BYTES) {
    throw new Error(`deriveProfileKey: the root key must be ${PROFILE_KEY_BYTES} bytes`);
  }
  if (userId.length === 0) throw new Error("deriveProfileKey: user_id required");
  assertEpoch(epoch, "deriveProfileKey");
  const label = tier === PROFILE_TIER_FULL ? LABEL_FULL : LABEL_CARD;
  return hkdfSha256(
    root,
    new Uint8Array(0),
    canonicalBytes([label, userId, epoch]),
    PROFILE_KEY_BYTES,
  );
}
