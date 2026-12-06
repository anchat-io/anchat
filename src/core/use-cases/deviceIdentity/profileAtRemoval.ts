/**
 * What a roster link's removals commit to about the account's profile: the profile as THIS
 * device verified it — never a header the server served
 * unverified, never a number a refusal named.
 *
 * Online (a revocation, an approval that prunes, a renewal that prunes): the stored `full` blob is
 * read and opened through the ordinary reader rule with this device's own root, and the
 * commitment is its (epoch, version) and the digest of the stored PAIR (`profilePairDigest`: the
 * full and the card blob together, so a reader holding only the card key can judge the card it
 * opens); "none" when the account has published nothing. A blob this device cannot open (no root, a newer epoch than its root, a signer it
 * cannot vouch for) is `ProfileCommitmentUnverifiableError`: the removal waits, by name, rather
 * than commit to something unverified.
 *
 * Offline (a Forget signs with no network): the profile this device last applied for its own
 * account (`users` row: epoch, version, pair digest — written only after the reader rule opened
 * it, or after its own publish landed).
 */
import { fromBase64 } from "@/data/crypto/utils/encoding";
import type { ProfileAtRemoval } from "@/data/crypto/v2/canonical";
import {
  openProfileBlob,
  profilePairDigest,
  profilePairDigestHex,
} from "@/data/crypto/v2/profileBlob";
import { PROFILE_TIER_FULL, deriveProfileKey } from "@/data/crypto/v2/profileKeys";
import { decodeProfileBlob } from "@/data/crypto/v2/profileWire";
import type { SignerKeyResolver } from "@/infrastructure/profile/profileSigner";
import type { RpcClient } from "@/infrastructure/sync/types";

/** This device cannot verify the account's stored profile now: a removal waits for it. */
export class ProfileCommitmentUnverifiableError extends Error {
  constructor(readonly reason: string) {
    super(`profile-commitment-unverifiable: ${reason}`);
    this.name = "ProfileCommitmentUnverifiableError";
  }
}

export async function readVerifiedProfileCommitment(deps: {
  userId: string;
  rpc: Pick<RpcClient, "invoke">;
  /** This device's own root and its epoch, or null when it holds none. */
  ownRoot: () => Promise<{ epoch: number; root: Uint8Array } | null>;
  signerKey: SignerKeyResolver;
}): Promise<ProfileAtRemoval> {
  const answer = (await deps.rpc.invoke("profile.fetch", {
    user_ids: [deps.userId],
    have: {},
  })) as { profiles?: Array<Record<string, unknown>> } | undefined;
  const entry = answer?.profiles?.find(p => p.user_id === deps.userId);
  if (!entry) throw new Error("profile.fetch of this account answered without it");
  if (entry.status === "not_published") return { state: "none" };
  if (
    entry.status !== "ok" ||
    typeof entry.full_blob !== "string" ||
    typeof entry.card_blob !== "string"
  ) {
    throw new Error(`profile.fetch of this account answered ${String(entry.status)}`);
  }
  const blob = fromBase64(entry.full_blob);
  const card = fromBase64(entry.card_blob);
  const header = decodeProfileBlob(blob);
  const own = await deps.ownRoot();
  if (!own) throw new ProfileCommitmentUnverifiableError("no-root");
  if (own.epoch !== header.epoch) throw new ProfileCommitmentUnverifiableError("epoch-not-held");
  const signer = await deps.signerKey(deps.userId, header.signerDeviceId, {
    rosterVersion: header.rosterVersion,
    profileVersion: header.version,
    pairDigestHex: profilePairDigestHex(blob, card),
    remembered: false,
    evidence: entry.signer_evidence,
  });
  const opened = openProfileBlob({
    userId: deps.userId,
    blob,
    signerKeyOf: id => (id === header.signerDeviceId ? signer : null),
    applied: null,
    held: tier =>
      tier === PROFILE_TIER_FULL
        ? {
            epoch: own.epoch,
            key: deriveProfileKey(own.root, PROFILE_TIER_FULL, deps.userId, own.epoch),
          }
        : null,
  });
  if (opened.status !== "opened") throw new ProfileCommitmentUnverifiableError(opened.status);
  return {
    state: "verified",
    epoch: header.epoch,
    version: header.version,
    digest: profilePairDigest(blob, card),
  };
}

/** The profile this device last applied for its own account, as a commitment (offline). */
export function knownProfileCommitment(
  row: {
    profile_epoch: number | null;
    profile_version: number | null;
    profile_pair_digest: string | null;
  } | null,
): ProfileAtRemoval {
  if (
    !row ||
    row.profile_version === null ||
    row.profile_epoch === null ||
    !row.profile_pair_digest
  ) {
    return { state: "none" };
  }
  return {
    state: "verified",
    epoch: row.profile_epoch,
    version: row.profile_version,
    digest: hexBytes(row.profile_pair_digest),
  };
}

/** A 64-character lowercase hex digest as its 32 bytes; anything else is not a digest. */
function hexBytes(hex: string): Uint8Array {
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error("profile digest is not 32 bytes of hex");
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}
