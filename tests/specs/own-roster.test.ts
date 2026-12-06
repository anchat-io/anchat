/**
 * What this device's own roster chain says about it.
 *
 * The case that carries the most weight is `revoked`. This device holds the
 * account seed, so it can always sign an `I_acct` signature — and a device that
 * could put itself back makes revocation decorative. The tests below assert
 * that the answer stays "revoked", and that the one thing the seed alone could
 * still produce — a link co-signed by nobody the chain lists — is refused by
 * the walk rather than read as the device's standing.
 */
import { evaluateOwnWalk, standingIn } from "@/data/crypto/v2/ownRoster";
import { walkChain, type RosterChainHead } from "@/data/crypto/v2/rosterChain";
import type { SignedRoster } from "@/data/crypto/v2/roster";
import { credentialHash } from "@/data/crypto/v2/roster";
import { deviceKeysHash } from "@/data/crypto/v2/canonical";
import {
  genesis,
  headOf,
  next,
  testAccount,
  testDevice,
  WALK_NOT_AFTER,
} from "../helpers/rosterChain";

const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x31);
const other = testAccount("99999999-9999-4999-8999-999999999999", 0x77);
const thisDevice = testDevice(alice, "ios-THIS", 0x41);
const otherDevice = testDevice(alice, "android-OTHER", 0x42);
/** This device as it knows itself: its keys, and the credential it presents. */
const OWN = {
  keysHash: deviceKeysHash(thisDevice.credential),
  credHash: credentialHash(thisDevice.credential),
};

const g = genesis(alice, otherDevice);
const withThis = next(alice, g, { add: [thisDevice], by: otherDevice });
const thisRevoked = next(alice, withThis, { remove: [thisDevice.deviceId], by: otherDevice });

function walk(links: SignedRoster[], held: RosterChainHead | null = null) {
  return walkChain(held, links, alice.userId, alice.identity.publicKey, null, WALK_NOT_AFTER);
}

describe("standingIn", () => {
  it("is current when this device is on the roster", () => {
    expect(standingIn(withThis, thisDevice.deviceId, OWN)).toEqual({
      kind: "current",
      rosterVersion: 2,
      listedAs: "presented",
    });
  });

  it("reports revoked, and never missing", () => {
    // THE ONE THAT MATTERS. If this ever returns "missing", a removed device is
    // indistinguishable from one waiting for approval, and revocation silently
    // stops working.
    expect(standingIn(thisRevoked, thisDevice.deviceId, OWN)).toEqual({
      kind: "revoked",
      rosterVersion: 3,
      revokedAt: "2026-09-25T12:00:00.000Z",
    });
  });

  it("reports displaced when this device's id is listed under another key", () => {
    // An approver that listed our id under a key of its own: the slot is not
    // this device's. Never "current" on the id alone.
    const impostor = testDevice(alice, "ios-THIS", 0x99);
    const withImpostor = next(alice, g, { add: [impostor], by: otherDevice });
    expect(standingIn(withImpostor, thisDevice.deviceId, OWN)).toEqual({
      kind: "displaced",
      rosterVersion: 2,
    });
  });

  it("refuses to judge a listing when this device holds no credential at all", () => {
    // A local defect, not an attack: never the final "displaced".
    expect(() => standingIn(withThis, thisDevice.deviceId, null)).toThrow(/no credential/);
  });

  it("reports missing when a roster exists but names this device nowhere", () => {
    // A device waiting for approval: the roster is real, it is simply
    // not in it yet.
    expect(standingIn(g, thisDevice.deviceId, OWN)).toEqual({ kind: "missing", rosterVersion: 1 });
  });
});

describe("evaluateOwnWalk", () => {
  it("is current after walking a chain that approved this device", () => {
    expect(evaluateOwnWalk(walk([g, withThis]), thisDevice.deviceId, OWN)).toEqual({
      kind: "current",
      rosterVersion: 2,
      listedAs: "presented",
    });
  });

  it("stays current when the chain is unchanged since the last boot", () => {
    // The ordinary case. Links equal to the held head must not read as a
    // rollback — that would report every boot as an attack.
    const held = headOf(alice, [g, withThis]);
    const w = walk([withThis], held);
    expect(w.kind).toBe("unchanged");
    expect(evaluateOwnWalk(w, thisDevice.deviceId, OWN)).toEqual({
      kind: "current",
      rosterVersion: 2,
      listedAs: "presented",
    });
  });

  it("reports revoked when the chain removes this device", () => {
    expect(
      evaluateOwnWalk(walk([g, withThis, thisRevoked]), thisDevice.deviceId, OWN),
    ).toMatchObject({
      kind: "revoked",
      rosterVersion: 3,
    });
  });

  it("refuses a link that re-adds this device co-signed by itself after its removal", () => {
    // What the seed still lets a removed device do: sign N+1 under I_acct with
    // its own I_dev. It is no longer active in N, so the co-signature names a
    // device the chain does not list — and the verdict is the refusal, never a
    // "current" read off the forged link.
    const forged = next(alice, thisRevoked, {
      add: [thisDevice],
      clear: [thisDevice.deviceId],
      by: thisDevice,
    });
    const v = evaluateOwnWalk(walk([g, withThis, thisRevoked, forged]), thisDevice.deviceId, OWN);
    expect(v).toEqual({ kind: "refused", rosterVersion: 4, reason: "cosigner-not-active" });
  });

  it("refuses a chain signed by another account's key", () => {
    const foreign = genesis({ ...other, userId: alice.userId }, thisDevice);
    expect(evaluateOwnWalk(walk([foreign]), thisDevice.deviceId, OWN)).toEqual({
      kind: "refused",
      rosterVersion: 1,
      reason: "bad-account-signature",
    });
  });

  it("reports an older link as rolled back, not as a verdict about this device", () => {
    // A replayed older roster could otherwise convince this device it had been
    // dropped. Genuinely ours, just older — nothing is recorded from it.
    const held = headOf(alice, [g, withThis, thisRevoked]);
    expect(evaluateOwnWalk(walk([withThis], held), thisDevice.deviceId, OWN)).toEqual({
      kind: "rolled-back",
      rosterVersion: 2,
      recordedVersion: 3,
    });
  });

  it("reports a different link at a held version as equivocation", () => {
    const held = headOf(alice, [g, withThis]);
    const fork = next(alice, g, {
      add: [thisDevice],
      by: otherDevice,
      expiresAt: "2026-11-01T00:00:00.000Z",
    });
    expect(evaluateOwnWalk(walk([fork], held), thisDevice.deviceId, OWN)).toEqual({
      kind: "equivocation",
      rosterVersion: 2,
    });
  });
});

describe("standingIn across a renewal", () => {
  const renewedThis = {
    ...thisDevice,
    credential: {
      ...thisDevice.credential,
      createdAt: "2026-10-30T12:00:00.000Z",
      expiresAt: "2027-01-28T12:00:00.000Z",
    },
  };
  const renewedLink = next(alice, withThis, {
    renew: renewedThis,
    by: thisDevice,
    issuedAt: "2026-10-30T12:00:00.000Z",
  });

  it("is current, listed under another window, when the head lists a renewal this device has not adopted", () => {
    // MUTATION: judging by credential hash reads our own renewal as someone
    // else's key under our id — "displaced", final. Two renewals of ours
    // queued, the other one landing, made exactly this.
    expect(standingIn(renewedLink, thisDevice.deviceId, OWN)).toEqual({
      kind: "current",
      rosterVersion: 3,
      listedAs: "another-window",
    });
  });

  it("is current when a head older than an adoption lists the credential before it", () => {
    const adopted = {
      keysHash: deviceKeysHash(renewedThis.credential),
      credHash: credentialHash(renewedThis.credential),
    };
    expect(standingIn(withThis, thisDevice.deviceId, adopted)).toEqual({
      kind: "current",
      rosterVersion: 2,
      listedAs: "another-window",
    });
  });

  it("is displaced when the head lists other keys under this id", () => {
    const impostor = testDevice(alice, "ios-THIS", 0x9a);
    const withImpostor = next(alice, g, { add: [impostor], by: otherDevice });
    expect(standingIn(withImpostor, thisDevice.deviceId, OWN)).toEqual({
      kind: "displaced",
      rosterVersion: 2,
    });
  });
});
