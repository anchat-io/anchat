/**
 * SEAL AND OPEN A PROFILE BLOB.
 *
 * THE SIGNATURE. A device of the owner signs
 *
 *   canonicalBytes("anchat-profile-v2", user_id, suite, tier, epoch, version,
 *                  signer_device_id, SHA-256(nonce ∥ ct))
 *
 * (length-framed, canonical.ts). Secretbox has no associated data, so identity
 * is bound twice: the header fields are inside the signed bytes, and the same
 * suite / user_id / epoch / version are inside the plaintext and compared after
 * it opens. A key holder can ENCRYPT a profile but cannot SIGN one, and a
 * blob served under another user, tier, epoch or version fails one of the two.
 *
 * THE READER RULE, fail-closed, in this order — `openProfileBlob`:
 *   1 decode (unknown format = malformed; unknown suite = UnsupportedSuiteError)
 *   2 the signer is a device of the owner's VERIFIED roster
 *   3 the signature verifies
 *   4 the version is not below the highest this device applied (an equal
 *     version must be the same bytes)
 *   5 the epoch against the key held for this tier
 *   6 the AEAD opens
 *   7 the plaintext agrees with the header, the lengths fit
 * Each failure is its own named state so a log and a screen can tell
 * "stale key" from "never opens" from "forged".
 */

import { toHex } from "../utils/encoding";
import { canonicalBytes } from "./canonical";
import { CURRENT_SUITE } from "./cipherSuite";
import { verifyEd25519Strict } from "./ed25519Strict";
import { randomBytes } from "./deviceIdentity";
import {
  PROFILE_KEY_BYTES,
  PROFILE_TIER_CARD,
  PROFILE_TIER_FULL,
  assertEpoch,
  isProfileTier,
  type ProfileTier,
} from "./profileKeys";
import {
  PROFILE_BLOB_FORMAT,
  ProfileWireError,
  decodeProfileBlob,
  decodeProfilePlaintext,
  encodeProfileBlob,
  encodeProfilePlaintext,
  PROFILE_NONCE_BYTES,
  type ProfileContent,
  type ProfilePlaintext,
} from "./profileWire";
import {
  ed25519SignDetached,
  secretboxOpenOrNull,
  secretboxSeal,
  sha256,
} from "@/data/crypto/core";

/** v3: the signer's roster version is signed. A v2 signature never verifies as v3. */
const LABEL_PROFILE_SIGNATURE = "anchat-profile-v3";

/** The states a blob can end in without being a profile. */
export type ProfileRefusalReason =
  | "profile-malformed"
  | "profile-signer-unknown"
  // The signer is a device the account removed, and the blob's profile version is above the one
  // its removal committed to: published after the removal.
  | "profile-signed-after-removal"
  // The removed signer's blob is at the version its removal committed to, and is another blob
  // than the one the removing device verified.
  | "profile-not-the-committed-blob"
  // A reader with no memory of the profile reads a removed signer's blob below the point its
  // removal committed to: the committed point is its floor.
  | "profile-below-committed-floor"
  | "profile-signature-invalid"
  | "profile-rolled-back"
  | "profile-decrypt-failed";

export class ProfileRefusal extends Error {
  readonly reason: ProfileRefusalReason;
  constructor(reason: ProfileRefusalReason, detail: string) {
    super(`${reason}: ${detail}`);
    this.name = "ProfileRefusal";
    this.reason = reason;
  }
}

/** What the signature covers, built the same way by the signer, the reader and the Go guard. */
export function profileSignedBytes(f: {
  userId: string;
  suite: number;
  tier: number;
  epoch: number;
  version: number;
  rosterVersion: number;
  signerDeviceId: string;
  nonce: Uint8Array;
  ct: Uint8Array;
}): Uint8Array {
  const body = new Uint8Array(f.nonce.length + f.ct.length);
  body.set(f.nonce, 0);
  body.set(f.ct, f.nonce.length);
  return canonicalBytes([
    LABEL_PROFILE_SIGNATURE,
    f.userId,
    f.suite,
    f.tier,
    f.epoch,
    f.version,
    f.rosterVersion,
    f.signerDeviceId,
    sha256(body),
  ]);
}

/** The card is the profile with the two `full`-only fields blanked. */
export function cardOf(content: ProfileContent): ProfileContent {
  // No field times on the card: the account's own devices merge by them and read the
  // full tier. A contact granted the full tier sees them, to the second (profileWire.ts); a card
  // holder learns nothing of when a field changed.
  return { ...content, bio: "", screenshotBlock: false, setAt: {} };
}

export interface SealInput {
  userId: string;
  tier: ProfileTier;
  epoch: number;
  version: number;
  /**
   * The account's roster head version this device publishes under: signed, and
   * checked by the server to be the head at the publish.
   */
  rosterVersion: number;
  /** `K_tier(epoch)`, from `deriveProfileKey`. */
  key: Uint8Array;
  content: ProfileContent;
  signerDeviceId: string;
  /** The signing device's tweetnacl Ed25519 secret key (64 bytes). */
  signerSecretKey: Uint8Array;
  /** Test seam: the nonce. Production draws 24 random bytes. */
  nonce?: Uint8Array;
}

/** One blob, sealed and signed. The content is used as given: pass `cardOf(content)` for the card. */
export function sealProfileBlob(input: SealInput): Uint8Array {
  if (!isProfileTier(input.tier)) throw new ProfileWireError("unknown tier");
  assertEpoch(input.epoch, "sealProfileBlob");
  if (input.key.length !== PROFILE_KEY_BYTES)
    throw new ProfileWireError("the tier key must be 32 bytes");
  if (
    input.tier === PROFILE_TIER_CARD &&
    (input.content.bio !== "" || input.content.screenshotBlock)
  ) {
    throw new ProfileWireError("a card carries no bio and no screenshot flag");
  }
  const suite = CURRENT_SUITE.id;
  const padded = encodeProfilePlaintext({
    ...input.content,
    suite,
    userId: input.userId,
    epoch: input.epoch,
    version: input.version,
  });
  const nonce = input.nonce ?? randomBytes(PROFILE_NONCE_BYTES);
  const ct = secretboxSeal(input.key, nonce, padded);
  const sig = ed25519SignDetached(
    profileSignedBytes({
      userId: input.userId,
      suite,
      tier: input.tier,
      epoch: input.epoch,
      version: input.version,
      rosterVersion: input.rosterVersion,
      signerDeviceId: input.signerDeviceId,
      nonce,
      ct,
    }),
    input.signerSecretKey,
  );
  return encodeProfileBlob({
    format: PROFILE_BLOB_FORMAT,
    suite,
    tier: input.tier,
    epoch: input.epoch,
    version: input.version,
    rosterVersion: input.rosterVersion,
    signerDeviceId: input.signerDeviceId,
    nonce,
    ct,
    sig,
  });
}

/** Both tiers of one version, in one call, so they cannot disagree on version, epoch or signer. */
export function sealProfilePair(input: {
  userId: string;
  epoch: number;
  version: number;
  rosterVersion: number;
  fullKey: Uint8Array;
  cardKey: Uint8Array;
  content: ProfileContent;
  signerDeviceId: string;
  signerSecretKey: Uint8Array;
}): { full: Uint8Array; card: Uint8Array } {
  const common = {
    userId: input.userId,
    epoch: input.epoch,
    version: input.version,
    rosterVersion: input.rosterVersion,
    signerDeviceId: input.signerDeviceId,
    signerSecretKey: input.signerSecretKey,
  };
  return {
    full: sealProfileBlob({
      ...common,
      tier: PROFILE_TIER_FULL,
      key: input.fullKey,
      content: input.content,
    }),
    card: sealProfileBlob({
      ...common,
      tier: PROFILE_TIER_CARD,
      key: input.cardKey,
      content: cardOf(input.content),
    }),
  };
}

/** The key a device holds for one (owner, tier): the highest epoch it was granted. */
export interface HeldProfileKey {
  epoch: number;
  key: Uint8Array;
}

export interface OpenInput {
  /** The owner whose profile this is — from the request, never from the blob. */
  userId: string;
  blob: Uint8Array;
  /**
   * The Ed25519 public key of `deviceId` as a device of the owner's VERIFIED roster chain AT
   * `rosterVersion` — the roster the blob says it was published under — or
   * null when the chain does not list it there. A device listed at the head is judged by the
   * head; a device removed since is judged by the link at `rosterVersion`, proved part of the
   * verified chain, and is accepted only if it was listed there (so the profile was published
   * before its removal). The caller resolves it first and never skips this (step 2).
   */
  signerKeyOf: (deviceId: string, rosterVersion: number) => Uint8Array | null;
  /**
   * What this device applied last for this owner: its version, its tier and the
   * digest of those bytes. The card and the full blob of one version are two
   * different blobs (a co-member given the card, then the
   * full key, was refused "two different blobs" for good), so the digest is
   * compared only with a blob of the same tier; the version is never allowed
   * backwards whatever the tier.
   */
  applied: { version: number; tier: number | null; digestHex: string } | null;
  /** The key held for the tier the blob names, or null. */
  held: (tier: ProfileTier) => HeldProfileKey | null;
}

/** A blob that is authentic and not a rollback, but not (yet) readable by this device. These are states, not errors. */
export type OpenOutcome =
  | { status: "opened"; tier: ProfileTier; plaintext: ProfilePlaintext; digestHex: string }
  | { status: "grant-missing"; tier: ProfileTier; epoch: number; version: number }
  | { status: "key-stale"; tier: ProfileTier; epoch: number; version: number; heldEpoch: number }
  | { status: "unchanged"; version: number }
  | { status: "epoch-below-held"; tier: ProfileTier; epoch: number; heldEpoch: number };

export function blobDigestHex(blob: Uint8Array): string {
  return toHex(sha256(blob));
}

/** The domain of the pair digest: never the digest of anything else. */
const LABEL_PROFILE_PAIR = "anchat-profile-pair-v1";

/**
 * THE DIGEST OF ONE VERSION'S TWO BLOBS: what a
 * removal's `profile_at_removal.verified.digest` commits to.
 *
 *   SHA-256(canonicalBytes("anchat-profile-pair-v1", SHA-256(full), SHA-256(card)))
 *
 * Both tiers, in their slots: a reader that holds only the CARD key judges the card it opens by
 * this digest too, hashing the `full` ciphertext served beside it without opening it. A commitment
 * to the full blob alone refused every card reader (a contact, a recovered device with no root:
 * `profile-not-the-committed-blob` for ever), and checking only the full blob when opening the
 * card would let a removed device re-sign another card at the committed version. A swapped, absent
 * or altered other blob changes the digest: refused by name, never accepted.
 */
export function profilePairDigest(full: Uint8Array, card: Uint8Array): Uint8Array {
  return sha256(canonicalBytes([LABEL_PROFILE_PAIR, sha256(full), sha256(card)]));
}

/** `profilePairDigest`, hex. */
export function profilePairDigestHex(full: Uint8Array, card: Uint8Array): string {
  return toHex(profilePairDigest(full, card));
}

export function openProfileBlob(input: OpenInput): OpenOutcome {
  // 1 — framing. UnsupportedSuiteError passes through by name.
  let parts;
  try {
    parts = decodeProfileBlob(input.blob);
  } catch (e) {
    if (e instanceof ProfileWireError) throw new ProfileRefusal("profile-malformed", e.message);
    throw e;
  }
  if (!isProfileTier(parts.tier))
    throw new ProfileRefusal("profile-malformed", `unknown tier ${parts.tier}`);
  const tier: ProfileTier = parts.tier;
  if (parts.epoch < 1) throw new ProfileRefusal("profile-malformed", "epoch 0");

  // 2 — the signer is a device of the owner's verified roster.
  const signerKey = input.signerKeyOf(parts.signerDeviceId, parts.rosterVersion);
  if (!signerKey) throw new ProfileRefusal("profile-signer-unknown", parts.signerDeviceId);

  // 3 — the signature, over bytes built from the REQUESTED user, not the blob's claim.
  const signed = profileSignedBytes({
    userId: input.userId,
    suite: parts.suite,
    tier: parts.tier,
    epoch: parts.epoch,
    version: parts.version,
    rosterVersion: parts.rosterVersion,
    signerDeviceId: parts.signerDeviceId,
    nonce: parts.nonce,
    ct: parts.ct,
  });
  if (!verifyEd25519Strict(parts.sig, signed, signerKey)) {
    throw new ProfileRefusal("profile-signature-invalid", "the signature does not verify");
  }

  // 4 — never backwards. The same version must be the same bytes.
  const digestHex = blobDigestHex(input.blob);
  if (input.applied) {
    if (parts.version < input.applied.version) {
      throw new ProfileRefusal(
        "profile-rolled-back",
        `version ${parts.version} is below the applied ${input.applied.version}`,
      );
    }
    if (parts.version === input.applied.version && parts.tier === input.applied.tier) {
      if (digestHex !== input.applied.digestHex) {
        throw new ProfileRefusal(
          "profile-malformed",
          `two different blobs at version ${parts.version}`,
        );
      }
      return { status: "unchanged", version: parts.version };
    }
  }

  // 5 — the key. Absent, older, newer: three different facts.
  const held = input.held(tier);
  if (!held) return { status: "grant-missing", tier, epoch: parts.epoch, version: parts.version };
  if (parts.epoch > held.epoch) {
    return {
      status: "key-stale",
      tier,
      epoch: parts.epoch,
      version: parts.version,
      heldEpoch: held.epoch,
    };
  }
  if (parts.epoch < held.epoch) {
    return { status: "epoch-below-held", tier, epoch: parts.epoch, heldEpoch: held.epoch };
  }

  // 6 — the AEAD.
  const padded = secretboxOpenOrNull(held.key, parts.nonce, parts.ct);
  if (!padded)
    throw new ProfileRefusal("profile-decrypt-failed", "right epoch, the box does not open");

  // 7 — the plaintext agrees with the header.
  let plaintext: ProfilePlaintext;
  try {
    plaintext = decodeProfilePlaintext(padded);
  } catch (e) {
    if (e instanceof ProfileWireError) throw new ProfileRefusal("profile-malformed", e.message);
    throw e;
  }
  if (plaintext.suite !== parts.suite)
    throw new ProfileRefusal("profile-malformed", "suite differs from the header");
  if (plaintext.userId !== input.userId)
    throw new ProfileRefusal("profile-malformed", "user_id differs from the request");
  if (plaintext.epoch !== parts.epoch || plaintext.version !== parts.version) {
    throw new ProfileRefusal("profile-malformed", "epoch or version differs from the header");
  }
  if (tier === PROFILE_TIER_CARD && (plaintext.bio !== "" || plaintext.screenshotBlock)) {
    throw new ProfileRefusal("profile-malformed", "a card carries a bio or the screenshot flag");
  }
  return { status: "opened", tier, plaintext, digestHex };
}
