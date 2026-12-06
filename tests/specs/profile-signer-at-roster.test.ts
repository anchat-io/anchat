/**
 * The reader rule's step 2: a profile's signer is judged against the
 * account's verified roster chain AT THE ROSTER VERSION THE BLOB NAMES (format 2, signed; the
 * server's guard makes it the head at the publish), not only against the head. A profile signed
 * by a device the account removed afterwards stays readable — for every contact, and for the
 * owner's recovered device — and one signed after the removal, or back-dated to a roster the
 * device was not in, is refused.
 *
 * Real roster chains signed by the production `signRoster` (`helpers/rosterChain.ts`), real
 * blobs (`sealProfilePair`), the real resolver (`makeSignerKeyResolver`) and reader rule
 * (`openProfileBlob`); the evidence is shaped as the server serves it
 * (`oh.ProfileSignerEvidence`: the signer's public keys and the links from the blob's version up).
 */
import { toBase64, toHex } from "@/data/crypto/utils/encoding";
import { sha256 } from "@/data/crypto/core";
import {
  cardOf,
  openProfileBlob,
  profilePairDigest,
  profilePairDigestHex,
  ProfileRefusal,
  sealProfileBlob,
} from "@/data/crypto/v2/profileBlob";
import {
  PROFILE_TIER_CARD,
  PROFILE_TIER_FULL,
  deriveProfileKey,
} from "@/data/crypto/v2/profileKeys";
import type { SignedRoster } from "@/data/crypto/v2/roster";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import {
  makeSignerKeyResolver,
  verifySignerAtVersion,
} from "@/infrastructure/profile/profileSigner";
import { RpcError } from "@/infrastructure/sync/types";
import {
  genesis,
  next,
  testAccount,
  testDevice,
  wireOf,
  type TestDevice,
} from "../helpers/rosterChain";
import { contentOf } from "../helpers/profileFixture";

const OWNER = "owner-1";
const account = testAccount(OWNER, 0x31);
const d1 = testDevice(account, "phone-1", 0x41);
const d2 = testDevice(account, "phone-2", 0x42);
const d3 = testDevice(account, "phone-3", 0x43);
const mallory = testDevice(account, "phone-1", 0x66);

const ROOT = new Uint8Array(32).fill(5);
const NOW_MS = Date.parse("2026-09-26T00:00:00.000Z");

/** The card sealed beside each `full` blob `blobAt` makes: one version is a PAIR. */
const CARDS = new WeakMap<Uint8Array, Uint8Array>();

/** A `card` blob of OWNER signed by `signer`. */
function cardAt(signer: TestDevice, rosterVersion: number, version: number, name = "Owner") {
  return sealProfileBlob({
    userId: OWNER,
    tier: PROFILE_TIER_CARD,
    epoch: 1,
    version,
    rosterVersion,
    key: deriveProfileKey(ROOT, PROFILE_TIER_CARD, OWNER, 1),
    content: cardOf({ ...contentOf(), displayName: name }),
    signerDeviceId: signer.deviceId,
    signerSecretKey: signer.secretKey,
    nonce: new Uint8Array(24).fill(version + 100),
  });
}

/** The digest of the pair a `full` blob of `blobAt` was sealed in. */
const pairHex = (full: Uint8Array) =>
  profilePairDigestHex(full, CARDS.get(full) ?? new Uint8Array(0));

/** A `full` blob of OWNER signed by `signer` (a fixed nonce per content: the same bytes each time), with its card. */
function blobAt(signer: TestDevice, rosterVersion: number, version: number, bio = "writes") {
  const full = sealProfileBlob({
    userId: OWNER,
    tier: PROFILE_TIER_FULL,
    epoch: 1,
    version,
    rosterVersion,
    key: deriveProfileKey(ROOT, PROFILE_TIER_FULL, OWNER, 1),
    content: { ...contentOf(), bio },
    signerDeviceId: signer.deviceId,
    signerSecretKey: signer.secretKey,
    nonce: new Uint8Array(24).fill(version),
  });
  CARDS.set(full, cardAt(signer, rosterVersion, version));
  return full;
}

// The profile d2 verified when it removed d1: d1's last publish, version 5 under roster v2.
const HONEST = blobAt(d1, 2, 5);
const COMMITTED = {
  state: "verified" as const,
  epoch: 1,
  version: 5,
  digest: profilePairDigest(HONEST, CARDS.get(HONEST)!),
};

// v1: d1 alone. v2: d1 adds d2. v3: d2 removes d1, committing to the profile it verified.
const v1 = genesis(account, d1);
const v2 = next(account, v1, { add: [d2], by: d1 });
const v3 = next(account, v2, { remove: [d1.deviceId], by: d2, profile: COMMITTED });
const CHAIN = [v1, v2, v3];
const HEAD = v3;

beforeAll(() => {
  runRngHealthCheck();
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    jest.spyOn(console, m).mockImplementation(() => undefined);
  }
});

/** What the server serves for a revoked signer: its keys, and the links from `from` up. */
function evidenceOf(device: TestDevice, from: number, links: SignedRoster[] = CHAIN) {
  return {
    device_id: device.deviceId,
    suite: device.credential.suite,
    ed25519_pub: toBase64(device.credential.ed25519Pub),
    x25519_pub: toBase64(device.credential.x25519Pub),
    mlkem_pub: toBase64(device.credential.mlkemPub),
    links: links
      .filter(l => l.rosterVersion >= from)
      .map(l => ({ roster_version: l.rosterVersion, ...wireOf(l) })),
  };
}

const judge = (
  deviceId: string,
  rosterVersion: number,
  evidence: unknown,
  head = HEAD,
  blob: { version: number; digestHex: string; remembered?: boolean } = {
    version: 5,
    digestHex: pairHex(HONEST),
  },
) =>
  verifySignerAtVersion({
    userId: OWNER,
    deviceId,
    profileVersion: blob.version,
    pairDigestHex: blob.digestHex,
    remembered: blob.remembered ?? false,
    rosterVersion,
    evidence,
    trust: { roster: head },
    nowMs: NOW_MS,
  });

describe("a signer removed afterwards is judged at the roster its blob names", () => {
  it("a profile signed by d1 at v2, d1 removed at v3: accepted, with d1's own key", () => {
    const v = judge(d1.deviceId, 2, evidenceOf(d1, 2));
    expect(v).toEqual({ ok: true, key: d1.credential.ed25519Pub });
    // Also at v1, before d2 existed.
    expect(judge(d1.deviceId, 1, evidenceOf(d1, 1)).ok).toBe(true);
  });

  it("a profile signed AFTER the removal is refused: d1 is listed at no version from v3 on", () => {
    // MUTATION: the signer judged at any link instead of the blob's version — a removed device
    // that kept K_p publishes and is read.
    expect(judge(d1.deviceId, 3, evidenceOf(d1, 3))).toEqual({
      ok: false,
      reason: "not-listed-at-version",
    });
  });

  it("a blob back-dated to a roster its signer was not in is refused by the reader", () => {
    // d2 joined at v2 and is removed here at v4; a blob of d2 claiming v1 (before its admission).
    const v4 = next(account, v3, { add: [d3], by: d2 });
    const v5 = next(account, v4, { remove: [d2.deviceId], by: d3, profile: COMMITTED });
    const chain = [v1, v2, v3, v4, v5];
    expect(
      verifySignerAtVersion({
        userId: OWNER,
        deviceId: d2.deviceId,
        rosterVersion: 1,
        profileVersion: 5,
        pairDigestHex: pairHex(HONEST),
        remembered: false,
        evidence: evidenceOf(d2, 1, chain),
        trust: { roster: v5 },
        nowMs: NOW_MS,
      }),
    ).toEqual({ ok: false, reason: "not-listed-at-version" });
    // And at a version it was in, accepted.
    expect(
      verifySignerAtVersion({
        userId: OWNER,
        deviceId: d2.deviceId,
        rosterVersion: 3,
        profileVersion: 5,
        pairDigestHex: pairHex(HONEST),
        remembered: false,
        evidence: evidenceOf(d2, 3, chain),
        trust: { roster: v5 },
        nowMs: NOW_MS,
      }).ok,
    ).toBe(true);
  });

  it("links that do not reach the verified head, or are not a chain, prove nothing", () => {
    // MUTATION: the last link not compared with the verified head — a server-made chain.
    expect(judge(d1.deviceId, 2, evidenceOf(d1, 2, [v1, v2]))).toEqual({
      ok: false,
      reason: "links-do-not-reach-head",
    });
    // A link of another account's chain slipped in between.
    const other = testAccount(OWNER, 0x32);
    const o1 = genesis(other, testDevice(other, "x", 0x51));
    const forged = evidenceOf(d1, 2);
    forged.links[0] = {
      roster_version: 2,
      ...wireOf(next(other, o1, { add: [d2], by: testDevice(other, "x", 0x51) })),
    };
    expect(judge(d1.deviceId, 2, forged).ok).toBe(false);
    // A version ahead of the verified head.
    expect(judge(d1.deviceId, 4, evidenceOf(d1, 4))).toEqual({
      ok: false,
      reason: "version-ahead-of-head",
    });
  });

  it("a removed device re-signing under an old roster version with a higher profile version is refused", () => {
    // d1, removed at v3 when the profile stood at version 5, signs version 6 claiming v2 — a
    // roster it really was in. The removal link (in the evidence, hash-chained to the head)
    // committed to 5.
    // MUTATION: the committed version not compared — accepted, the contact's applied version
    // jumps and every honest publish after it is a rollback.
    const forged = blobAt(d1, 2, 6, "forged");
    expect(
      judge(d1.deviceId, 2, evidenceOf(d1, 2), HEAD, {
        version: 6,
        digestHex: pairHex(forged),
      }),
    ).toEqual({ ok: false, reason: "signed-after-removal" });
    // At the committed version itself: what d1 last published before its removal.
    expect(judge(d1.deviceId, 2, evidenceOf(d1, 2)).ok).toBe(true);
  });

  it("at the committed version, another blob than the one the removing device verified is refused", () => {
    // d1 re-signs a blob of its own choosing AT the committed version, under the roster it was in.
    // MUTATION: the digest not compared — the removed device steers a reader to its content.
    const other = blobAt(d1, 2, 5, "not what d2 verified");
    expect(
      judge(d1.deviceId, 2, evidenceOf(d1, 2), HEAD, {
        version: 5,
        digestHex: pairHex(other),
      }),
    ).toEqual({ ok: false, reason: "not-the-committed-blob" });
  });

  it("below the committed point: a reader with no memory takes it as its floor; one with memory keeps its own", () => {
    const older = blobAt(d1, 2, 4, "older");
    const at = { version: 4, digestHex: pairHex(older) };
    // MUTATION: an older blob accepted with no memory — a new or recovered reader is steered to a
    // profile the removed device signed back when it was listed.
    expect(judge(d1.deviceId, 2, evidenceOf(d1, 2), HEAD, { ...at, remembered: false })).toEqual({
      ok: false,
      reason: "below-committed-floor",
    });
    // A reader with an applied version: its own floor (the rollback rule) judges, not this one.
    expect(judge(d1.deviceId, 2, evidenceOf(d1, 2), HEAD, { ...at, remembered: true }).ok).toBe(
      true,
    );
  });

  it("a removal that committed to 'none' leaves the removed device nothing to sign", () => {
    const v3none = next(account, v2, { remove: [d1.deviceId], by: d2 });
    expect(judge(d1.deviceId, 2, evidenceOf(d1, 2, [v1, v2, v3none]), v3none)).toEqual({
      ok: false,
      reason: "signed-after-removal",
    });
  });

  it("a recovery's removal commits to nothing: the stated residual accepts what the removed device signed", () => {
    // The recovering device reads nothing while pending: `unverified`. A removed
    // device with a hostile gateway can steer which published content the restore reads — the
    // known residual (name, bio, avatar; never messages).
    const v3rec = next(account, v2, { remove: [d1.deviceId], add: [d3], by: "recovery" });
    const any = blobAt(d1, 2, 9, "steered");
    expect(
      judge(d1.deviceId, 2, evidenceOf(d1, 2, [v1, v2, v3rec]), v3rec, {
        version: 9,
        digestHex: pairHex(any),
      }).ok,
    ).toBe(true);
  });

  it("keys that are not the entry's are refused: the roster commits to their hash", () => {
    // MUTATION: the keys taken as served — a server names any key as d1's.
    const ev = { ...evidenceOf(d1, 2), ed25519_pub: toBase64(mallory.credential.ed25519Pub) };
    expect(judge(d1.deviceId, 2, ev)).toEqual({ ok: false, reason: "keys-not-the-entry" });
  });

  it("a signer ACTIVE on the head is the head's to judge, and no evidence is no key", () => {
    // MUTATION: an active signer judged by an old link's entry — a key the account rekeyed away
    // from signs again.
    expect(judge(d2.deviceId, 2, evidenceOf(d2, 2))).toEqual({
      ok: false,
      reason: "signer-active-on-head",
    });
    expect(judge(d1.deviceId, 2, null)).toEqual({ ok: false, reason: "evidence-absent" });
  });

  it("a signer LISTED but lapsed is judged at the blob's version, as a retired one", () => {
    // Minted 07-01: lapsed by 09-29; still listed at the head (no link pruned it yet).
    const drawer = testDevice(account, "phone-drawer", 0x44, "2026-07-01T10:00:00.000Z");
    const w1 = genesis(account, d2);
    const w2 = next(account, w1, { add: [drawer], by: d2 });
    const w3 = next(account, w2, { add: [d3], by: d2 });
    const blob = blobAt(drawer, 2, 5);
    const verdict = verifySignerAtVersion({
      userId: OWNER,
      deviceId: drawer.deviceId,
      rosterVersion: 2,
      profileVersion: 5,
      pairDigestHex: pairHex(blob),
      remembered: false,
      evidence: evidenceOf(drawer, 2, [w1, w2, w3]),
      trust: { roster: w3 },
      nowMs: Date.parse("2026-10-01T12:00:00.000Z"),
    });
    // MUTATION: a lapsed listed signer refused — its account's profile is unreadable, and no
    // sibling can verify the profile a removal of it must commit to.
    expect(verdict.ok).toBe(true);
    // Still the entry's keys, at the version the blob names.
    const forged = {
      ...evidenceOf(drawer, 2, [w1, w2, w3]),
      ed25519_pub: toBase64(mallory.credential.ed25519Pub),
    };
    expect(
      verifySignerAtVersion({
        userId: OWNER,
        deviceId: drawer.deviceId,
        rosterVersion: 2,
        profileVersion: 5,
        pairDigestHex: pairHex(blob),
        remembered: false,
        evidence: forged,
        trust: { roster: w3 },
        nowMs: Date.parse("2026-10-01T12:00:00.000Z"),
      }),
    ).toEqual({ ok: false, reason: "keys-not-the-entry" });
    // Before its lapse it is active: the credential path judges it.
    expect(
      verifySignerAtVersion({
        userId: OWNER,
        deviceId: drawer.deviceId,
        rosterVersion: 2,
        profileVersion: 5,
        pairDigestHex: pairHex(blob),
        remembered: false,
        evidence: evidenceOf(drawer, 2, [w1, w2, w3]),
        trust: { roster: w3 },
        nowMs: Date.parse("2026-08-01T12:00:00.000Z"),
      }),
    ).toEqual({ ok: false, reason: "signer-active-on-head" });
  });
});

describe("through the real resolver and the reader rule", () => {
  const resolver = makeSignerKeyResolver({
    trustOf: async () => ({
      userId: OWNER,
      accountPublicKey: account.identity.publicKey,
      roster: HEAD,
    }),
    refreshTrust: async () => undefined,
    fetchCredential: async () => {
      throw new RpcError({
        code: "NOT_FOUND",
        message: "no_credential",
        details: { reason: "no_credential" },
      });
    },
    nowMs: () => Date.parse("2026-09-26T00:00:00.000Z"),
    ownDeviceKey: async () => null,
  });

  const read = async (blob: Uint8Array, evidence: unknown) => {
    const signer = await resolver(OWNER, d1.deviceId, {
      rosterVersion: blobRoster(blob),
      profileVersion: blobVersion(blob),
      pairDigestHex: pairHex(blob),
      remembered: false,
      evidence,
    });
    return openProfileBlob({
      userId: OWNER,
      blob,
      signerKeyOf: (id, rv) => (id === d1.deviceId && rv === blobRoster(blob) ? signer : null),
      applied: null,
      held: () => ({ epoch: 1, key: deriveProfileKey(ROOT, PROFILE_TIER_FULL, OWNER, 1) }),
    });
  };

  it("a contact reads a profile whose signer was removed afterwards", async () => {
    // MUTATION: the head alone judges the signer (the earlier rule) — refused for good.
    const out = await read(HONEST, evidenceOf(d1, 2));
    expect(out.status).toBe("opened");
  });

  it("a profile its signer signed after the removal is profile-signer-unknown", async () => {
    await expect(read(blobAt(d1, 3, 5), evidenceOf(d1, 3))).rejects.toThrow(ProfileRefusal);
  });

  it("a profile its removed signer published after the removal is refused BY NAME", async () => {
    await expect(read(blobAt(d1, 2, 6), evidenceOf(d1, 2))).rejects.toThrow(
      /profile-signed-after-removal/,
    );
    await expect(read(blobAt(d1, 2, 5, "other"), evidenceOf(d1, 2))).rejects.toThrow(
      /profile-not-the-committed-blob/,
    );
    await expect(read(blobAt(d1, 2, 4, "older"), evidenceOf(d1, 2))).rejects.toThrow(
      /profile-below-committed-floor/,
    );
  });

  // The commitment bound the FULL blob alone, so a reader holding only the
  // CARD key (a contact; a recovered device before its root) was refused for ever.
  const readCard = async (full: Uint8Array, card: Uint8Array, evidence: unknown) => {
    const signer = await resolver(OWNER, d1.deviceId, {
      rosterVersion: blobRoster(card),
      profileVersion: blobVersion(card),
      pairDigestHex: profilePairDigestHex(full, card),
      remembered: false,
      evidence,
    });
    return openProfileBlob({
      userId: OWNER,
      blob: card,
      signerKeyOf: (id, rv) => (id === d1.deviceId && rv === blobRoster(card) ? signer : null),
      applied: null,
      held: tier =>
        tier === PROFILE_TIER_CARD
          ? { epoch: 1, key: deriveProfileKey(ROOT, PROFILE_TIER_CARD, OWNER, 1) }
          : null,
    });
  };

  it("a card-only reader accepts the committed pair (the card is judged by the pair's digest)", async () => {
    // MUTATION: the full blob's digest alone committed — this read is profile-not-the-committed-blob.
    const out = await readCard(HONEST, CARDS.get(HONEST)!, evidenceOf(d1, 2));
    expect(out.status).toBe("opened");
  });

  it("a card the removed device re-signed at the committed version is refused, whatever full blob beside it", async () => {
    // MUTATION: only the full blob's digest checked when the card is opened — d1 re-signs a card.
    const forgedCard = cardAt(d1, 2, 5, "Not the owner");
    await expect(readCard(HONEST, forgedCard, evidenceOf(d1, 2))).rejects.toThrow(
      /profile-not-the-committed-blob/,
    );
    // The honest card beside another full blob: the pair is not the committed one either.
    await expect(
      readCard(blobAt(d1, 2, 5, "other"), CARDS.get(HONEST)!, evidenceOf(d1, 2)),
    ).rejects.toThrow(/profile-not-the-committed-blob/);
  });

  it("the full blob's digest alone is not the commitment, for a full reader either", () => {
    // MUTATION: the reader compares SHA-256(full) — the earlier shape — and accepts.
    expect(
      judge(d1.deviceId, 2, evidenceOf(d1, 2), HEAD, {
        version: 5,
        digestHex: toHex(sha256(HONEST)),
      }),
    ).toEqual({ ok: false, reason: "not-the-committed-blob" });
    // The pair: accepted.
    expect(judge(d1.deviceId, 2, evidenceOf(d1, 2)).ok).toBe(true);
  });

  it("the pair digest is domain-separated and ordered: (full, card) is not (card, full)", () => {
    const card = CARDS.get(HONEST)!;
    expect(profilePairDigestHex(HONEST, card)).not.toBe(profilePairDigestHex(card, HONEST));
    expect(profilePairDigestHex(HONEST, card)).toHaveLength(64);
  });

  it("the roster version is signed: a blob whose version was rewritten does not verify", async () => {
    const tampered = HONEST.slice();
    // header: format(1) suite(1) tier(1) epoch(4) version(8) roster_version(8): byte 22.
    tampered[22] = 1;
    // The key the reader holds for d1 (judged on the honest blob), offered for the rewritten one:
    // only the signature stands between them (the committed digest would refuse it first).
    const key = await resolver(OWNER, d1.deviceId, {
      rosterVersion: 2,
      profileVersion: 5,
      pairDigestHex: pairHex(HONEST),
      remembered: false,
      evidence: evidenceOf(d1, 2),
    });
    const out = () =>
      openProfileBlob({
        userId: OWNER,
        blob: tampered,
        signerKeyOf: id => (id === d1.deviceId ? key : null),
        applied: null,
        held: () => ({ epoch: 1, key: deriveProfileKey(ROOT, PROFILE_TIER_FULL, OWNER, 1) }),
      });
    expect(out).toThrow(/profile-signature-invalid/);
    await expect(read(tampered, evidenceOf(d1, 1))).rejects.toThrow(ProfileRefusal);
  });
});

function blobVersion(blob: Uint8Array): number {
  return Number(new DataView(blob.buffer, blob.byteOffset).getBigUint64(7, false));
}

function blobRoster(blob: Uint8Array): number {
  return Number(new DataView(blob.buffer, blob.byteOffset).getBigUint64(15, false));
}
