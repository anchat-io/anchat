/**
 * The seed alone is not a device.
 *
 * Every attack below is one a seed holder can mount without any help: `I_acct`
 * is derived from the seed, so each forged link carries a VALID account
 * signature. What refuses them is the rest of the rule — and each case here
 * fails if the check that refuses it is taken out.
 */
import nacl from "tweetnacl";

import { rosterEntryFor, rosterLinkHash, signRoster } from "@/data/crypto/v2/roster";
import {
  acceptGenesis,
  extendChain,
  hasRecoveryKey,
  NO_RECOVERY_KEY,
  walkChain,
  type RosterChainHead,
} from "@/data/crypto/v2/rosterChain";
import { genesis, next, testAccount, testDevice, WALK_NOT_AFTER } from "../helpers/rosterChain";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x11);
const phone = testDevice(alice, "ios-phone", 0x21);
const tablet = testDevice(alice, "android-tablet", 0x22);
const thief = testDevice(alice, "android-thief", 0x66);

function head(): RosterChainHead {
  const step = acceptGenesis(genesis(alice, phone), alice.userId, alice.identity.publicKey, null);
  if (step.kind !== "extended") throw new Error(`genesis refused: ${JSON.stringify(step)}`);
  return step.head;
}

describe("genesis", () => {
  it("is accepted on first sight, and pins its hash as the root", () => {
    const g = genesis(alice, phone);
    const step = acceptGenesis(g, alice.userId, alice.identity.publicKey, null);
    expect(step.kind).toBe("extended");
    if (step.kind !== "extended") return;
    expect(step.head.rootHash).toEqual(rosterLinkHash(g));
  });

  it("is refused when a different genesis is already pinned for the account", () => {
    // A hostile server with the seed fabricates a second history for a contact
    // who already knows the first: substitution, not a new account.
    const pinned = rosterLinkHash(genesis(alice, phone));
    const forged = genesis(alice, thief);
    expect(acceptGenesis(forged, alice.userId, alice.identity.publicKey, pinned)).toMatchObject({
      kind: "refused",
      reason: "root-substituted",
    });
  });

  it("is refused when it lists anything but its co-signer", () => {
    const g = genesis(alice, phone);
    const padded = {
      ...g,
      devices: [...g.devices, rosterEntryFor(thief.credential)],
    };
    expect(acceptGenesis(padded, alice.userId, alice.identity.publicKey, null)).toMatchObject({
      kind: "refused",
    });
  });
});

describe("a seed holder adding a device", () => {
  it("is refused when the link is co-signed by a device the chain never listed", () => {
    // The thief signs its own addition with its own key. I_acct's signature is
    // genuine; the co-signer is not a device of the previous link.
    const forged = next(alice, genesis(alice, phone), { add: [thief], by: thief });
    expect(extendChain(head(), forged, alice.identity.publicKey)).toMatchObject({
      kind: "refused",
      reason: "cosigner-not-active",
    });
  });

  it("is refused when it names an active device but carries a credential minted for the occasion", () => {
    // The seed can sign a fresh credential under the phone's id with the
    // thief's key; the chain lists the phone's REAL credential hash.
    const impostor = {
      ...thief,
      deviceId: phone.deviceId,
      credential: { ...thief.credential, deviceId: phone.deviceId },
    };
    const forged = next(alice, genesis(alice, phone), { add: [thief], by: impostor });
    expect(extendChain(head(), forged, alice.identity.publicKey)).toMatchObject({
      kind: "refused",
      reason: "cosigner-credential-mismatch",
    });
  });

  it("is refused when the co-signature is not the named device's", () => {
    const honest = next(alice, genesis(alice, phone), { add: [tablet], by: phone });
    const swapped = { ...honest, cosig: nacl.sign.detached(new Uint8Array([1]), thief.secretKey) };
    expect(extendChain(head(), swapped, alice.identity.publicKey)).toMatchObject({
      kind: "refused",
      reason: "bad-cosignature",
    });
  });

  it("is refused when it is signed by the recovery key the account does not hold", () => {
    const g = genesis(alice, phone);
    const fakeRecovery = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0x99));
    const forged = signRoster(
      {
        suite: CURRENT_SUITE.id,
        userId: alice.userId,
        rosterVersion: 2,
        prevRosterHash: rosterLinkHash(g),
        recoveryPub: fakeRecovery.publicKey,
        issuedAt: g.issuedAt,
        primaryDeviceId: g.primaryDeviceId,
        authorization: { kind: "recovery" },
        renewedCredential: null,
        devices: [...g.devices, rosterEntryFor(thief.credential)],
        revoked: [],
        expiresAt: g.expiresAt,
      },
      alice.identity,
      { secretKey: fakeRecovery.secretKey },
    );
    expect(extendChain(head(), forged, alice.identity.publicKey)).toMatchObject({
      kind: "refused",
      reason: "recovery-key-changed",
    });
  });
});

describe("the honest paths", () => {
  it("accepts a device approved by an active one, then a recovery, link by link", () => {
    const g = genesis(alice, phone);
    const approved = next(alice, g, { add: [tablet], by: phone });
    const recovered = next(alice, approved, {
      add: [thief],
      remove: [phone.deviceId, tablet.deviceId],
      by: "recovery",
    });
    const walk = walkChain(
      null,
      [recovered, approved, g],
      alice.userId,
      alice.identity.publicKey,
      null,
      WALK_NOT_AFTER,
    );
    expect(walk.kind).toBe("accepted");
    if (walk.kind !== "accepted") return;
    expect(walk.head.roster.rosterVersion).toBe(3);
    expect([...walk.head.revokedEver].sort()).toEqual([tablet.deviceId, phone.deviceId].sort());
  });

  it("keeps a device verifiable after it was revoked — its credential travels with the links it signed", () => {
    const g = genesis(alice, phone);
    const approved = next(alice, g, { add: [tablet], by: phone });
    const phoneGone = next(alice, approved, { remove: [phone.deviceId], by: tablet });
    // A contact meeting Alice now walks from genesis; the phone's credential
    // was deleted server-side, and is not needed.
    expect(
      walkChain(
        null,
        [g, approved, phoneGone],
        alice.userId,
        alice.identity.publicKey,
        null,
        WALK_NOT_AFTER,
      ).kind,
    ).toBe("accepted");
  });
});

describe("a link dated ahead of the walker's server time", () => {
  it("is neither accepted nor refused: the walk stops before it and keeps what came first", () => {
    // The rule judges every authority at `issued_at`, which the signer
    // chooses: a lapsed primary dating its revive past every companion's
    // window would otherwise revoke devices still in use.
    const g = genesis(alice, phone);
    const ahead = next(alice, g, {
      add: [tablet],
      by: phone,
      issuedAt: "2026-09-27T00:00:00.000Z",
    });
    const before = Date.parse("2026-09-26T00:00:00.000Z");
    // MUTATION: dropping the bound accepts it.
    const walk = walkChain(null, [g, ahead], alice.userId, alice.identity.publicKey, null, before);
    expect(walk).toMatchObject({
      kind: "stopped",
      at: { kind: "not-yet", version: 2, issuedAt: "2026-09-27T00:00:00.000Z" },
    });
    expect(walk.head?.roster.rosterVersion).toBe(1);
    // Once the walker's clock reaches it, the same link is accepted.
    const later = Date.parse("2026-09-27T00:00:00.000Z");
    expect(
      walkChain(null, [g, ahead], alice.userId, alice.identity.publicKey, null, later).kind,
    ).toBe("accepted");
  });
});

describe("history the gateway can distort", () => {
  it("reports an older link as rolled back, and the same link as unchanged", () => {
    const g = genesis(alice, phone);
    const v2 = next(alice, g, { add: [tablet], by: phone });
    const step = extendChain(head(), v2, alice.identity.publicKey);
    if (step.kind !== "extended") throw new Error("setup");
    expect(extendChain(step.head, g, alice.identity.publicKey)).toMatchObject({
      kind: "rolled-back",
    });
    expect(extendChain(step.head, v2, alice.identity.publicKey)).toEqual({ kind: "unchanged" });
  });

  it("reports a DIFFERENT link at a version we hold as equivocation", () => {
    const g = genesis(alice, phone);
    const a = next(alice, g, { add: [tablet], by: phone });
    const b = next(alice, g, { add: [thief], by: phone });
    const step = extendChain(head(), a, alice.identity.publicKey);
    if (step.kind !== "extended") throw new Error("setup");
    expect(extendChain(step.head, b, alice.identity.publicKey)).toEqual({
      kind: "equivocation",
      version: 2,
    });
  });

  it("refuses a gap, and a link that names a different predecessor", () => {
    const g = genesis(alice, phone);
    const v2 = next(alice, g, { add: [tablet], by: phone });
    const v3 = next(alice, v2, { remove: [tablet.deviceId], by: phone });
    expect(extendChain(head(), v3, alice.identity.publicKey)).toMatchObject({
      reason: "version-gap",
    });
    const sideways = { ...v2, prevRosterHash: new Uint8Array(32).fill(7) };
    expect(extendChain(head(), sideways, alice.identity.publicKey)).toMatchObject({
      kind: "refused",
    });
  });
});

describe("a revoked device", () => {
  it("never becomes active again, even after its revoked entry was cleared", () => {
    const g = genesis(alice, phone);
    const v2 = next(alice, g, { add: [tablet], by: phone });
    const v3 = next(alice, v2, { remove: [tablet.deviceId], by: phone });
    const v4 = next(alice, v3, { clear: [tablet.deviceId], by: phone });
    const back = next(alice, v4, { add: [tablet], by: phone });
    const walk = walkChain(
      null,
      [g, v2, v3, v4, back],
      alice.userId,
      alice.identity.publicKey,
      null,
      WALK_NOT_AFTER,
    );
    expect(walk).toMatchObject({
      kind: "stopped",
      at: { kind: "refused", reason: "revoked-device-returned" },
    });
  });

  it("cannot co-sign once it is out of the roster", () => {
    const g = genesis(alice, phone);
    const v2 = next(alice, g, { add: [tablet], by: phone });
    const v3 = next(alice, v2, { remove: [tablet.deviceId], by: phone });
    const byTheRemoved = next(alice, v3, { add: [thief], by: tablet });
    const walk = walkChain(
      null,
      [g, v2, v3, byTheRemoved],
      alice.userId,
      alice.identity.publicKey,
      null,
      WALK_NOT_AFTER,
    );
    expect(walk).toMatchObject({
      kind: "stopped",
      at: { kind: "refused", reason: "cosigner-not-active" },
    });
  });
});

describe("the sets a link carries", () => {
  // Both refusals are in the vectors (roster-vectors); these pin them directly
  // on `extendChain`, one check between each case and "extended".
  const g = genesis(alice, phone);
  const v2 = next(alice, g, { add: [tablet], by: phone });
  const v3 = next(alice, v2, { remove: [tablet.deviceId], by: phone });
  const headAt = (links: ReturnType<typeof genesis>[]) => {
    const walk = walkChain(
      null,
      links,
      alice.userId,
      alice.identity.publicKey,
      null,
      WALK_NOT_AFTER,
    );
    if (walk.kind !== "accepted") throw new Error(JSON.stringify(walk));
    return walk.head;
  };
  /** Link N+1 on `prev`, co-signed by the phone, with the sets given verbatim. */
  const withSets = (
    prev: ReturnType<typeof genesis>,
    devices: ReturnType<typeof genesis>["devices"],
    revoked: ReturnType<typeof genesis>["revoked"],
  ) =>
    signRoster(
      {
        suite: CURRENT_SUITE.id,
        userId: alice.userId,
        rosterVersion: prev.rosterVersion + 1,
        prevRosterHash: rosterLinkHash(prev),
        recoveryPub: prev.recoveryPub,
        issuedAt: prev.issuedAt,
        primaryDeviceId: prev.primaryDeviceId,
        authorization: { kind: "device", deviceId: phone.deviceId, credential: phone.credential },
        renewedCredential: null,
        devices,
        revoked,
        expiresAt: prev.expiresAt,
      },
      alice.identity,
      { secretKey: phone.secretKey },
    );

  it("refuses the same device listed twice in the active set", () => {
    // Two credential hashes for one device: readers that pick differently
    // disagree about which keys it holds.
    // MUTATION: removing the active-set size comparison makes this "extended".
    const twice = withSets(
      v2,
      [...v2.devices, { ...rosterEntryFor(thief.credential), deviceId: tablet.deviceId }],
      [],
    );
    expect(extendChain(headAt([g, v2]), twice, alice.identity.publicKey)).toMatchObject({
      kind: "refused",
      reason: "duplicate-device",
    });
  });

  it("refuses the same device listed twice in the revoked set", () => {
    // MUTATION: removing the revoked-set size comparison makes this "extended".
    const twice = withSets(v3, v3.devices, [...v3.revoked, ...v3.revoked]);
    expect(twice.revoked).toHaveLength(2);
    expect(extendChain(headAt([g, v2, v3]), twice, alice.identity.publicKey)).toMatchObject({
      kind: "refused",
      reason: "duplicate-device",
    });
  });

  it("refuses a device that leaves the active set without a revoked entry", () => {
    // Its id would never enter the cumulative revoked set, so a later link
    // could list it again.
    // MUTATION: removing the `dropped-without-revocation` loop makes this
    // "extended".
    const dropped = next(alice, v2, { drop: [tablet.deviceId], by: phone });
    expect(dropped.devices.map(d => d.deviceId)).toEqual([phone.deviceId]);
    expect(dropped.revoked).toEqual([]);
    expect(extendChain(headAt([g, v2]), dropped, alice.identity.publicKey)).toMatchObject({
      kind: "refused",
      reason: "dropped-without-revocation",
    });
  });

  it("accepts the same removal made with a revoked entry", () => {
    // The control for the case above: only the missing entry differs.
    expect(extendChain(headAt([g, v2]), v3, alice.identity.publicKey).kind).toBe("extended");
  });
});

describe("an account created without recovery words", () => {
  const g = genesis(alice, phone, NO_RECOVERY_KEY);

  it("accepts its genesis and every device-approved link after it", () => {
    const approved = next(alice, g, { add: [tablet], by: phone });
    const removed = next(alice, approved, { remove: [phone.deviceId], by: tablet });
    const walk = walkChain(
      null,
      [g, approved, removed],
      alice.userId,
      alice.identity.publicKey,
      null,
      WALK_NOT_AFTER,
    );
    expect(walk.kind).toBe("accepted");
    expect(hasRecoveryKey(g.recoveryPub)).toBe(false);
  });

  it("can never be given recovery words later", () => {
    // A link that commits to a real R is `recovery-key-changed`: the choice
    // made at signup is final.
    const withWords = signRoster(
      {
        suite: CURRENT_SUITE.id,
        userId: alice.userId,
        rosterVersion: 2,
        prevRosterHash: rosterLinkHash(g),
        recoveryPub: alice.recovery.publicKey,
        issuedAt: g.issuedAt,
        primaryDeviceId: g.primaryDeviceId,
        authorization: { kind: "device", deviceId: phone.deviceId, credential: phone.credential },
        renewedCredential: null,
        devices: g.devices,
        revoked: [],
        expiresAt: g.expiresAt,
      },
      alice.identity,
      { secretKey: phone.secretKey },
    );
    const at = acceptGenesis(g, alice.userId, alice.identity.publicKey, null);
    if (at.kind !== "extended") throw new Error("genesis refused");
    expect(extendChain(at.head, withWords, alice.identity.publicKey)).toMatchObject({
      kind: "refused",
      reason: "recovery-key-changed",
    });
  });
});
