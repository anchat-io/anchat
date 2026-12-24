/**
 * Encrypted-profile fixtures: an owner with a root key and a signing
 * device, the blobs it publishes, and a server that holds them. Shared by the
 * ProfileSync and ProfilePublisher specs so both are held to the SAME bytes the
 * crypto module and the Go guard are.
 */
import nacl from "tweetnacl";

import { toBase64 } from "@/data/crypto/utils/encoding";
import { blobDigestHex, profilePairDigestHex, sealProfilePair } from "@/data/crypto/v2/profileBlob";
import {
  PROFILE_TIER_CARD,
  PROFILE_TIER_FULL,
  deriveProfileKey,
} from "@/data/crypto/v2/profileKeys";
import { AVATAR_NONE, type ProfileContent } from "@/data/crypto/v2/profileWire";
import type { ProfileKeySealer } from "@/data/repositories/ProfileKeyRepository";
import type { Relation } from "@/infrastructure/delivery/planeOf";

/** Not secret, not encryption: it proves a repository seals on the way in and opens on the way out. */
export const fakeSealer: ProfileKeySealer = {
  seal: async k => "sealed:" + Buffer.from(k).toString("base64"),
  open: async s => {
    if (!s.startsWith("sealed:")) throw new Error("not a sealed key");
    return new Uint8Array(Buffer.from(s.slice(7), "base64"));
  },
};

export const deviceKeys = (seed: number) =>
  nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(seed));

export interface Owner {
  userId: string;
  root: Uint8Array;
  deviceId: string;
  device: nacl.SignKeyPair;
}

export const makeOwner = (userId: string, rootFill = 7, deviceSeed = 1): Owner => ({
  userId,
  root: new Uint8Array(32).fill(rootFill),
  deviceId: `dev-${userId}-${deviceSeed}`,
  device: deviceKeys(deviceSeed),
});

export const contentOf = (over: Partial<ProfileContent> = {}): ProfileContent => ({
  username: "Marta",
  displayName: "Marta K",
  bio: "writes",
  avatar: { kind: AVATAR_NONE },
  ghostTrail: false,
  screenshotBlock: true,
  ...over,
});

export interface PublishedProfile {
  epoch: number;
  version: number;
  full_blob: string;
  card_blob: string;
  fullBytes: Uint8Array;
  cardBytes: Uint8Array;
  digest: string;
  /** The pair's digest (`profilePairDigestHex`): what a removal commits to. */
  pairDigest: string;
}

/** What an owner device publishes at (epoch, version): both tiers, signed. */
export function publishAs(
  o: Owner,
  content: ProfileContent,
  epoch: number,
  version: number,
  /** The roster version the publish names (blob format 2). */
  rosterVersion = 1,
): PublishedProfile {
  const pair = sealProfilePair({
    userId: o.userId,
    epoch,
    version,
    rosterVersion,
    fullKey: deriveProfileKey(o.root, PROFILE_TIER_FULL, o.userId, epoch),
    cardKey: deriveProfileKey(o.root, PROFILE_TIER_CARD, o.userId, epoch),
    content,
    signerDeviceId: o.deviceId,
    signerSecretKey: o.device.secretKey,
  });
  return {
    epoch,
    version,
    full_blob: toBase64(pair.full),
    card_blob: toBase64(pair.card),
    fullBytes: pair.full,
    cardBytes: pair.card,
    digest: blobDigestHex(pair.full),
    pairDigest: profilePairDigestHex(pair.full, pair.card),
  };
}

export const fullKeyOf = (o: Owner, epoch: number) =>
  deriveProfileKey(o.root, PROFILE_TIER_FULL, o.userId, epoch);
export const cardKeyOf = (o: Owner, epoch: number) =>
  deriveProfileKey(o.root, PROFILE_TIER_CARD, o.userId, epoch);

/**
 * A scripted batch decider (`ProfileSyncDeps.readRelationsOf`): each id answered by `of`, as the
 * real one answers a batch in one statement.
 */
export const relationsBy =
  (of: (id: string) => Relation) =>
  async (ids: readonly string[]): Promise<ReadonlyMap<string, Relation>> =>
    new Map(ids.map(id => [id, of(id)] as const));
