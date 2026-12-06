/**
 * Handing over a sender key.
 *
 * The happy path here is one line and proves almost nothing. What this file
 * exists for is the two attacks the distribution step is the ONLY place to
 * catch, because both are invisible once the key is in use:
 *
 *   - A member handing over a chain while claiming to be someone else. Every
 *     message it later sends is then attributed to that someone.
 *   - A gateway-inserted membership. Honest members would hand the next
 *     rotation straight to the attacker's device, and no safety number
 *     changes, because safety numbers are pairwise and say nothing about who
 *     is in a group.
 */
import {
  acceptDistribution,
  encodeDistribution,
  parseDistribution,
} from "@/data/crypto/v2/senderKeyDistribution";
import type { SenderKeyDistribution } from "@/data/crypto/v2/senderKeyDistribution";
import type { ChainVerdict } from "@/data/crypto/v2/groupState";

const GROUP = "group-1";
const ALICE = "alice";
const ALICE_DEVICE = "ios-alice";

const HEAD = new Uint8Array(32).fill(0xaa);
const EARLIER = new Uint8Array(32).fill(0xbb);
const STRANGER = new Uint8Array(32).fill(0xcc);

function distribution(overrides: Partial<SenderKeyDistribution> = {}): SenderKeyDistribution {
  return {
    groupId: GROUP,
    epoch: 3,
    senderUserId: ALICE,
    senderDeviceId: ALICE_DEVICE,
    chainKey: new Uint8Array(32).fill(1),
    signingPublicKey: new Uint8Array(32).fill(2),
    messageNumber: 0,
    groupStateHash: HEAD,
    ...overrides,
  };
}

/** A chain this device verified itself: genesis, one change, and the head. */
const verified: ChainVerdict = {
  kind: "verified",
  headAuthorUserId: "genesis-author",
  head: HEAD,
  hashes: [EARLIER, HEAD],
  // The membership the head records. It was `[]` here while the acceptance
  // check ignored it, and every test passed — which is the whole story of how
  // a key from a non-member went unrefused.
  members: [{ userId: ALICE, accountPublicKey: new Uint8Array(32).fill(4) }],
  // Alice at both links: present at EARLIER, still present at HEAD.
  membersAt: [
    [{ userId: ALICE, accountPublicKey: new Uint8Array(32).fill(4) }],
    [{ userId: ALICE, accountPublicKey: new Uint8Array(32).fill(4) }],
  ],
};

function accept(
  d: SenderKeyDistribution,
  deliveredBy = { userId: ALICE, deviceId: ALICE_DEVICE },
  chain: ChainVerdict = verified,
) {
  return acceptDistribution({ distribution: d, deliveredBy, groupId: GROUP, chain });
}

describe("accepting a sender key", () => {
  it("takes one delivered by the member it names, bound to the current state", () => {
    const result = accept(distribution());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.key).toMatchObject({
      groupId: GROUP,
      senderUserId: ALICE,
      senderDeviceId: ALICE_DEVICE,
      epoch: 3,
    });
  });

  it("survives the wire unchanged", () => {
    const original = distribution();
    const back = parseDistribution(encodeDistribution(original));
    expect(back).toEqual(original);
  });
});

describe("what a recipient must refuse", () => {
  it("refuses a chain handed over under someone else's name", () => {
    // Bob delivers, through HIS pairwise session, a distribution claiming to
    // be Alice's. Nothing in the payload can be trusted to say otherwise —
    // only the session's authenticated identity can.
    const result = accept(distribution(), { userId: "bob", deviceId: "android-bob" });
    expect(result).toMatchObject({ ok: false, reason: "identity-mismatch" });
  });

  it("refuses the same claim when only the DEVICE differs", () => {
    const result = accept(distribution(), { userId: ALICE, deviceId: "android-alice" });
    expect(result).toMatchObject({ ok: false, reason: "identity-mismatch" });
  });

  it("refuses a state hash it cannot find in its own chain", () => {
    // The shape of a gateway-inserted membership: a state that exists only in
    // the version of history the gateway served the sender.
    expect(accept(distribution({ groupStateHash: STRANGER }))).toMatchObject({
      ok: false,
      reason: "unknown-group-state",
    });
  });

  it("accepts a state hash behind the head when the sender was never removed", () => {
    // Verifiable — it IS in the chain — and the sender was a member at that
    // link and at every link since. Nothing about the state the key was minted
    // for has been retired: an ADDITION grew the group, it did not close a
    // window. Refusing this left an invitee behind a skeleton for the admin's
    // messages until the admin happened to rotate.
    expect(accept(distribution({ groupStateHash: EARLIER }))).toMatchObject({ ok: true });
  });

  it("refuses a state hash from before the sender was removed", () => {
    // The case the binding exists for. Alice held the key at EARLIER, was
    // removed, and — whether re-added or not — the key minted for a membership
    // she was later cut from is exactly the one rotation closes the window on.
    const removedThenPresent: ChainVerdict = {
      ...verified,
      hashes: [EARLIER, new Uint8Array(32).fill(0xcc), HEAD],
      membersAt: [
        [{ userId: ALICE, accountPublicKey: new Uint8Array(32).fill(4) }],
        [], // Alice removed here
        [{ userId: ALICE, accountPublicKey: new Uint8Array(32).fill(4) }],
      ],
    };
    expect(
      acceptDistribution({
        distribution: distribution({ groupStateHash: EARLIER }),
        deliveredBy: { userId: ALICE, deviceId: ALICE_DEVICE },
        groupId: GROUP,
        chain: removedThenPresent,
      }),
    ).toMatchObject({ ok: false, reason: "stale-group-state" });
  });

  it("refuses a key from someone the membership does not name", () => {
    // A REMOVED member is the concrete case, and the reason this is not
    // redundant with the distribution side refusing to serve them. Removal
    // takes nothing away from them: every pairwise session they ever
    // established still works — those are between accounts, and nothing
    // revokes them — so without this check "removed" would mean only that
    // nobody sends them new keys, while they went on publishing into the group
    // and every honest member read it as authentic.
    const exMember = { userId: "mallory", deviceId: "ios-mallory" };
    const result = accept(
      distribution({ senderUserId: exMember.userId, senderDeviceId: exMember.deviceId }),
      exMember,
    );

    // NOT identity-mismatch: the session genuinely proves Mallory sent it. That
    // is exactly what makes the membership the only thing left to check.
    expect(result).toMatchObject({ ok: false, reason: "sender-not-a-member" });
  });

  it("refuses everything while the group has no verified chain", () => {
    for (const chain of [
      { kind: "empty" } as ChainVerdict,
      { kind: "broken", atSeq: 2 } as ChainVerdict,
      { kind: "key-mismatch", atSeq: 1, userId: "x" } as ChainVerdict,
    ]) {
      expect(accept(distribution(), undefined, chain)).toMatchObject({
        ok: false,
        reason: "unverified-group-state",
      });
    }
  });

  it("refuses one addressed to a different group", () => {
    expect(accept(distribution({ groupId: "group-2" }))).toMatchObject({
      ok: false,
      reason: "wrong-group",
    });
  });

  it("refuses a payload from a version it does not read", () => {
    const wire = JSON.parse(encodeDistribution(distribution())) as Record<string, unknown>;
    wire.v = 2;
    expect(() => parseDistribution(JSON.stringify(wire))).toThrow(/unsupported/);
  });

  it("refuses a payload missing the state it must bind to", () => {
    const wire = JSON.parse(encodeDistribution(distribution())) as Record<string, unknown>;
    delete wire.group_state_hash;
    expect(() => parseDistribution(JSON.stringify(wire))).toThrow(/group_state_hash/);
  });
});

/**
 * A private group's log: the membership hash RECURS. C is a member
 * (H3 from rev 2), removed (H2 from rev 5), invited back and accepted (H3 again from rev 9).
 */
describe("a key bound to a membership of a log, named by its rev", () => {
  const H3 = new Uint8Array(32).fill(0x33);
  const H2 = new Uint8Array(32).fill(0x22);
  const BOB = "bob";
  const C = "carol";
  const C_DEVICE = "c-seeker";
  const m = (userId: string) => ({ userId, accountPublicKey: new Uint8Array(32).fill(4) });
  /** What a receiver holds: `upTo` memberships, the tail at `headRev`. */
  const log = (upTo: 2 | 3, headRev: number): ChainVerdict => {
    const rows = [
      { rev: 2, hash: H3, members: [ALICE, BOB, C] },
      { rev: 5, hash: H2, members: [ALICE, BOB] },
      { rev: 9, hash: H3, members: [ALICE, BOB, C] },
    ].slice(0, upTo);
    const head = rows[rows.length - 1];
    return {
      kind: "verified",
      headAuthorUserId: ALICE,
      head: head.hash,
      hashes: rows.map(r => r.hash),
      // The head lists C INVITED while its accept is unread (`members` includes invitees).
      members: [ALICE, BOB, C].map(m),
      membersAt: rows.map(r => r.members.map(m)),
      log: { revs: rows.map(r => r.rev), headRev },
    };
  };
  const fromC = (rev: number | undefined, hash = H3) =>
    acceptDistribution({
      distribution: distribution({
        senderUserId: C,
        senderDeviceId: C_DEVICE,
        groupStateHash: hash,
        ...(rev !== undefined ? { groupStateRev: rev } : {}),
      }),
      deliveredBy: { userId: C, deviceId: C_DEVICE },
      groupId: GROUP,
      chain: log(2, 7),
    });

  it("parks a key bound at a rev this device has not read, never refuses it as stale", () => {
    // MUTATION: judged by its hash alone — H3's earlier occurrence, C left after it: stale.
    expect(fromC(9)).toEqual({ ok: false, reason: "unknown-group-state" });
  });

  it("takes it once the re-admission is read, and survives the wire with its rev", () => {
    const d = distribution({
      senderUserId: C,
      senderDeviceId: C_DEVICE,
      groupStateHash: H3,
      groupStateRev: 9,
    });
    expect(parseDistribution(encodeDistribution(d)).groupStateRev).toBe(9);
    const r = acceptDistribution({
      distribution: d,
      deliveredBy: { userId: C, deviceId: C_DEVICE },
      groupId: GROUP,
      chain: log(3, 9),
    });
    expect(r.ok).toBe(true);
  });

  it("refuses a key bound before the removal, and one bound to a membership without its sender", () => {
    expect(fromC(3)).toEqual({ ok: false, reason: "stale-group-state" });
    expect(fromC(6, H2)).toMatchObject({ ok: false, reason: "sender-not-a-member" });
  });

  it("refuses a rev it holds under another membership", () => {
    expect(fromC(6)).toMatchObject({ ok: false, reason: "state-mismatch" });
  });
});
