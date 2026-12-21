/**
 * The group's state chain.
 *
 * The attack this exists for: with membership sourced
 * from the gateway's event log, a gateway can inject a member it controls, and
 * every honest member dutifully distributes the next sender-key rotation TO
 * THE ATTACKER — while no safety number anywhere changes, because nothing
 * about any PAIR is wrong. These tests pin the properties that make that
 * visible and rejectable instead of silent. Who may make which change is
 * group-state-roles.test.ts.
 */

import nacl from "tweetnacl";

import {
  GENESIS_PREV_HASH,
  compareChains,
  groupStateHash,
  signGroupStateLink,
  verifyGroupStateChain,
  verifyGroupStateLink,
  type SignedGroupStateLink,
} from "@/data/crypto/v2/groupState";
import { groupStateIndicator } from "@/data/crypto/v2/safetyNumber";
import type { GroupStateLinkFields, PublicGroupRole } from "@/data/crypto/v2/canonical";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

const keypair = (seed: number) => {
  const kp = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(seed));
  return { publicKey: kp.publicKey, secretKey: kp.secretKey };
};

const ALICE = keypair(0x11);
const BOB = keypair(0x22);
const MALLORY = keypair(0x33);

const member = (
  userId: string,
  kp: { publicKey: Uint8Array },
  role: PublicGroupRole = "MEMBER",
) => ({
  userId,
  accountPublicKey: kp.publicKey,
  role,
});

/** The creator alone, as the owner: the only genesis there is. */
const GENESIS: GroupStateLinkFields = {
  suite: CURRENT_SUITE.id,
  conversationId: "conv-1",
  seq: 0,
  prevStateHash: GENESIS_PREV_HASH,
  members: [member("alice", ALICE, "OWNER")],
  proof: null,
  authorUserId: "alice",
  createdAt: "2026-09-04T10:00:00.000Z",
};

const link = (over: Partial<GroupStateLinkFields> = {}): GroupStateLinkFields => ({
  ...GENESIS,
  ...over,
});

// The prefix every chain test builds on: alice creates the group, admits bob,
// and makes him an admin — so bob may admit and remove from seq 3 on.
const ADD_BOB = link({
  seq: 1,
  prevStateHash: groupStateHash(GENESIS),
  members: [member("alice", ALICE, "OWNER"), member("bob", BOB)],
  createdAt: "2026-09-04T10:00:01.000Z",
});
const PROMOTE_BOB = link({
  seq: 2,
  prevStateHash: groupStateHash(ADD_BOB),
  members: [member("alice", ALICE, "OWNER"), member("bob", BOB, "ADMIN")],
  createdAt: "2026-09-04T10:00:02.000Z",
});
/** A link extending the prefix, at seq 3. */
const next = (over: Partial<GroupStateLinkFields> = {}): GroupStateLinkFields =>
  link({
    seq: 3,
    prevStateHash: groupStateHash(PROMOTE_BOB),
    members: PROMOTE_BOB.members,
    createdAt: "2026-09-04T10:00:03.000Z",
    ...over,
  });
const BASE: SignedGroupStateLink[] = [GENESIS, ADD_BOB, PROMOTE_BOB].map(f =>
  signGroupStateLink(f, ALICE),
);
const WITH_MALLORY = [
  member("alice", ALICE, "OWNER"),
  member("bob", BOB, "ADMIN"),
  member("mallory", MALLORY),
];

describe("signGroupStateLink", () => {
  it("refuses a link whose author is not in the membership it records", () => {
    // A change made by someone with no standing to make it. Accepting one would
    // let any account key rewrite any group it is not part of.
    expect(() => signGroupStateLink(link({ authorUserId: "mallory" }), MALLORY)).toThrow(
      /not-a-member/,
    );
  });

  it("refuses a duplicated member", () => {
    // One identity counted twice: two members building the set from the same
    // history would disagree on its size.
    expect(() =>
      signGroupStateLink(
        link({ members: [member("alice", ALICE, "OWNER"), member("alice", ALICE, "OWNER")] }),
        ALICE,
      ),
    ).toThrow(/duplicate-member/);
  });

  it("refuses a genesis naming anyone but its author, and one with no owner", () => {
    // MUTATION: the genesis rule not held at signing — this device signs a genesis readers refuse.
    expect(() =>
      signGroupStateLink(link({ members: [...GENESIS.members, member("bob", BOB)] }), ALICE),
    ).toThrow(/genesis-not-owner-alone/);
    expect(() =>
      signGroupStateLink(link({ members: [member("alice", ALICE, "ADMIN")] }), ALICE),
    ).toThrow(/owner-count/);
  });

  it("refuses a prev hash that is not 32 bytes", () => {
    expect(() => signGroupStateLink(link({ prevStateHash: new Uint8Array(16) }), ALICE)).toThrow(
      /32 bytes/,
    );
  });
});

describe("verifyGroupStateLink", () => {
  it("accepts a link signed by a member's account key", () => {
    const signed = signGroupStateLink(GENESIS, ALICE);
    expect(verifyGroupStateLink(signed, ALICE.publicKey)).toEqual({ ok: true });
  });

  it("rejects a gateway-injected member", () => {
    // THE attack in one test. The gateway adds its own device's account to the
    // membership and re-serves the link. It cannot re-sign without alice's
    // private key, so the signature no longer covers what it now says.
    const signed = signGroupStateLink(ADD_BOB, ALICE);
    const tampered: SignedGroupStateLink = {
      ...signed,
      members: [...signed.members, member("mallory", MALLORY)],
    };
    expect(verifyGroupStateLink(tampered, ALICE.publicKey)).toEqual({
      ok: false,
      reason: "bad-signature",
    });
  });

  it("rejects a role the server moved after signing", () => {
    // The role is signed: a gateway promoting bob in a served link breaks it.
    const signed = signGroupStateLink(ADD_BOB, ALICE);
    const promoted: SignedGroupStateLink = {
      ...signed,
      members: [member("alice", ALICE, "OWNER"), member("bob", BOB, "ADMIN")],
    };
    expect(verifyGroupStateLink(promoted, ALICE.publicKey)).toEqual({
      ok: false,
      reason: "bad-signature",
    });
  });

  it("rejects a link signed by an account that is not the author", () => {
    const signed = signGroupStateLink(GENESIS, ALICE);
    expect(verifyGroupStateLink(signed, BOB.publicKey)).toEqual({
      ok: false,
      reason: "bad-signature",
    });
  });

  it("rejects a genesis whose author was removed from its own membership", () => {
    const signed = signGroupStateLink(GENESIS, ALICE);
    const orphaned: SignedGroupStateLink = { ...signed, members: [member("bob", BOB, "OWNER")] };
    expect(verifyGroupStateLink(orphaned, ALICE.publicKey).ok).toBe(false);
  });
});

describe("groupStateHash", () => {
  it("commits to the whole history through the previous link", () => {
    // The point of chaining: an attacker wanting a different past has to
    // produce a different present.
    const head = link({ seq: 1, prevStateHash: groupStateHash(GENESIS) });
    const forgedPast = link({ seq: 1, prevStateHash: groupStateHash(link({ createdAt: "x" })) });
    expect(groupStateHash(head)).not.toEqual(groupStateHash(forgedPast));
  });

  it("changes when a member is added", () => {
    expect(groupStateHash(ADD_BOB)).not.toEqual(
      groupStateHash(
        link({ ...ADD_BOB, members: [...ADD_BOB.members, member("mallory", MALLORY)] }),
      ),
    );
  });

  it("changes when a member's role moves", () => {
    // MUTATION: the role left out of the hashed bytes — a promotion is the same state as before it.
    expect(groupStateHash(ADD_BOB)).not.toEqual(
      groupStateHash(link({ ...ADD_BOB, members: PROMOTE_BOB.members })),
    );
  });

  it("changes when a link carries a proof, even an empty one", () => {
    expect(groupStateHash(ADD_BOB)).not.toEqual(
      groupStateHash(link({ ...ADD_BOB, proof: new Uint8Array(0) })),
    );
  });

  it("changes when a member keeps their id but swaps account key", () => {
    expect(groupStateHash(ADD_BOB)).not.toEqual(
      groupStateHash(
        link({ ...ADD_BOB, members: [member("alice", ALICE, "OWNER"), member("bob", MALLORY)] }),
      ),
    );
  });

  it("is independent of the order members arrive in", () => {
    expect(groupStateHash(ADD_BOB)).toEqual(
      groupStateHash(link({ ...ADD_BOB, members: [...ADD_BOB.members].reverse() })),
    );
  });

  it("cannot be replayed from one group to another", () => {
    expect(groupStateHash(GENESIS)).not.toEqual(groupStateHash(link({ conversationId: "conv-2" })));
  });

  it("cannot be forged by moving the boundary between a user id and their key", () => {
    // Unframed, these two DIFFERENT groups serialize identically:
    //   "ab" ‖ 11×32   against   "a" ‖ 62 11×31
    const packed = new Uint8Array(32).fill(0x11);
    packed[0] = 0x62; // 'b'
    const shifted = groupStateHash(
      link({
        members: [{ userId: "a", accountPublicKey: packed, role: "OWNER" }],
        authorUserId: "a",
      }),
    );
    const honest = groupStateHash(
      link({ members: [member("ab", ALICE, "OWNER")], authorUserId: "ab" }),
    );
    expect(honest).not.toEqual(shifted);
  });
});

describe("compareChains", () => {
  const h = (n: number) => new Uint8Array(32).fill(n);

  it("reports agreement when both heads sit on the same history", () => {
    expect(compareChains([h(1), h(2)], [h(1), h(2)])).toEqual({ kind: "same" });
  });

  it("tells a member they are behind rather than warning them", () => {
    // The ordinary case, and the one a warning must NOT fire on: a shared
    // prefix means the other party simply knows about a change we have not
    // applied yet.
    expect(compareChains([h(1)], [h(1), h(2)])).toEqual({ kind: "extends", by: 1 });
    expect(compareChains([h(1), h(2)], [h(1)])).toEqual({ kind: "behind", by: 1 });
  });

  it("reports a fork when the histories diverge, however long the chains", () => {
    // The attack case. A divergent prefix cannot be explained by lag, and no
    // amount of waiting resolves it — which is exactly why the order must come
    // from a member-signed hash and not from a counter the gateway supplies.
    expect(compareChains([h(1), h(2)], [h(1), h(9)])).toEqual({ kind: "forked" });
    expect(compareChains([h(1), h(2), h(3)], [h(1), h(9)])).toEqual({ kind: "forked" });
  });

  it("reports a fork at the very first link", () => {
    expect(compareChains([h(1)], [h(9)])).toEqual({ kind: "forked" });
  });
});

describe("groupStateIndicator", () => {
  it("shows twelve groups of five digits", () => {
    const groups = groupStateIndicator(groupStateHash(GENESIS)).digits.split(" ");
    expect(groups).toHaveLength(12);
    for (const g of groups) expect(g).toMatch(/^\d{5}$/);
  });

  it("differs for two groups whose membership differs", () => {
    const a = groupStateIndicator(groupStateHash(ADD_BOB)).digits;
    const b = groupStateIndicator(
      groupStateHash(
        link({ ...ADD_BOB, members: [...ADD_BOB.members, member("mallory", MALLORY)] }),
      ),
    ).digits;
    expect(a).not.toBe(b);
  });
});

describe("verifyGroupStateChain", () => {
  const keys: Record<string, Uint8Array> = {
    alice: ALICE.publicKey,
    bob: BOB.publicKey,
  };
  const keyFor = (id: string) => keys[id] ?? null;

  const second = signGroupStateLink(next({ members: WITH_MALLORY, authorUserId: "bob" }), BOB);

  describe("a link signed for another group", () => {
    it("refuses a whole chain of another group read as this one's", () => {
      // MUTATION: the group not compared — another group's chain reads as verified.
      expect(verifyGroupStateChain("conv-2", [...BASE, second], keyFor)).toEqual({
        kind: "wrong-group",
        atSeq: 0,
      });
      expect(verifyGroupStateChain("conv-1", [...BASE, second], keyFor).kind).toBe("verified");
    });

    it("refuses one link of another group on this group's own head", () => {
      // MUTATION: only the genesis compared — a later link of another group is taken.
      const stray = signGroupStateLink(
        next({ conversationId: "conv-2", members: WITH_MALLORY, authorUserId: "bob" }),
        BOB,
      );
      expect(verifyGroupStateChain("conv-1", [...BASE, stray], keyFor)).toEqual({
        kind: "wrong-group",
        atSeq: 3,
      });
    });

    it("holds a stored link to it too, whose signature is not checked again", () => {
      // MUTATION: compared only for links past `signaturesVerified` — a chain of
      // another group this device already stored keeps reading as verified.
      expect(
        verifyGroupStateChain("conv-2", [...BASE, second], () => null, { signaturesVerified: 4 }),
      ).toEqual({ kind: "wrong-group", atSeq: 0 });
    });

    it("names the group before anything else the link gets wrong", () => {
      // A link of another group that also sits at the wrong position: the group is
      // the finding, whatever else is wrong with it.
      const detached = signGroupStateLink(
        next({ conversationId: "conv-2", prevStateHash: new Uint8Array(32).fill(9) }),
        ALICE,
      );
      expect(verifyGroupStateChain("conv-1", [...BASE, detached], keyFor)).toEqual({
        kind: "wrong-group",
        atSeq: 3,
      });
    });

    it("throws for a caller that names no group", () => {
      expect(() => verifyGroupStateChain("", BASE, keyFor)).toThrow(/group being read/);
    });
  });

  it("verifies a chain back to genesis and reports the head", () => {
    const v = verifyGroupStateChain("conv-1", [...BASE, second], keyFor);
    expect(v.kind).toBe("verified");
    if (v.kind !== "verified") return;
    expect(v.head).toEqual(groupStateHash(second));
    expect(v.members.map(m => m.userId).sort()).toEqual(["alice", "bob", "mallory"]);
    expect(v.members.find(m => m.userId === "bob")?.role).toBe("ADMIN");
  });

  it("reports an empty chain rather than treating it as verified", () => {
    expect(verifyGroupStateChain("conv-1", [], keyFor)).toEqual({ kind: "empty" });
  });

  it("rejects a chain whose link does not extend the one before", () => {
    // The gateway serving two unrelated links as a history.
    const detached = signGroupStateLink(
      next({ prevStateHash: new Uint8Array(32).fill(0x77), authorUserId: "bob" }),
      BOB,
    );
    expect(verifyGroupStateChain("conv-1", [...BASE, detached], keyFor)).toEqual({
      kind: "broken",
      atSeq: 3,
    });
  });

  it("rejects a genesis that claims to extend something", () => {
    const notGenesis = signGroupStateLink(
      link({ prevStateHash: new Uint8Array(32).fill(1) }),
      ALICE,
    );
    expect(verifyGroupStateChain("conv-1", [notGenesis], keyFor)).toEqual({
      kind: "broken",
      atSeq: 0,
    });
  });

  it("refuses a link signed by someone other than the key the chain records for its author", () => {
    // Genesis records alice under ALICE's key; MALLORY signing it as alice is
    // caught by the record, with nothing fetched.
    const impostor = signGroupStateLink(GENESIS, MALLORY);
    expect(verifyGroupStateChain("conv-1", [impostor], () => null)).toEqual({
      kind: "bad-signature",
      atSeq: 0,
    });
  });

  it("rejects a tampered membership even when the chain positions line up", () => {
    const tampered: SignedGroupStateLink = {
      ...BASE[1],
      members: [...BASE[1].members, member("mallory", MALLORY)],
    };
    expect(verifyGroupStateChain("conv-1", [BASE[0], tampered], keyFor)).toEqual({
      kind: "bad-signature",
      atSeq: 1,
    });
  });

  it("rejects a member the gateway inserted signing itself in", () => {
    // The hole this closes. A member the gateway added to the server's
    // participant list passes its IsParticipant check, so it may publish — and
    // `verifyGroupStateLink` alone would accept the link, because the author IS
    // in the membership it records. It is not in the membership BEFORE, which
    // is the only place an inserted account cannot put itself.
    const selfAdmitted = signGroupStateLink(
      next({ members: WITH_MALLORY, authorUserId: "mallory" }),
      MALLORY,
    );
    expect(
      verifyGroupStateChain("conv-1", [...BASE, selfAdmitted], id =>
        id === "mallory" ? MALLORY.publicKey : (keys[id] ?? null),
      ),
    ).toEqual({ kind: "author-not-yet-a-member", atSeq: 3, authorUserId: "mallory" });
  });

  it("lets an existing admin admit a newcomer", () => {
    // The legitimate case the rule must not break: bob was an admin in the state
    // before, so bob may sign mallory in.
    expect(verifyGroupStateChain("conv-1", [...BASE, second], keyFor).kind).toBe("verified");
  });

  it("checks position before signature, so a valid link in the wrong place is caught", () => {
    // `second` is genuinely signed — just for position 3. Presented at position
    // 0 it must fail as broken, not pass because its signature is fine.
    expect(verifyGroupStateChain("conv-1", [second], keyFor)).toEqual({ kind: "broken", atSeq: 0 });
  });
});

describe("signatures checked once, when a link arrives", () => {
  // Every read of a stored chain re-checked every
  // signature from genesis — 13 strict Ed25519 verifies, ~3 s in the iOS
  // background, on every send, reconcile and key hand-over.
  const keys: Record<string, Uint8Array> = { alice: ALICE.publicKey, bob: BOB.publicKey };
  const second = signGroupStateLink(next({ members: WITH_MALLORY, authorUserId: "bob" }), BOB);
  const forged = (l: SignedGroupStateLink): SignedGroupStateLink => ({
    ...l,
    authorSig: new Uint8Array(64).fill(9),
  });

  it("does not check again, or ask for the key of, a link already checked", () => {
    const asked: string[] = [];
    const keyFor = (id: string) => {
      asked.push(id);
      return keys[id] ?? null;
    };
    // A signature that would not verify, inside the prefix: proof it is not checked.
    const v = verifyGroupStateChain("conv-1", [forged(BASE[0]), ...BASE.slice(1), second], keyFor, {
      signaturesVerified: 3,
    });
    expect(v.kind).toBe("verified");
    // Keys are asked for every member each link lists, to hold them against the
    // record — never to re-check a stored link's signature.
    expect(new Set(asked)).toEqual(new Set(["bob", "alice", "mallory"]));
    // The same chain with nothing taken as checked is refused at that link.
    expect(
      verifyGroupStateChain("conv-1", [forged(BASE[0]), ...BASE.slice(1), second], keyFor),
    ).toEqual({
      kind: "bad-signature",
      atSeq: 0,
    });
  });

  it("checks every link after the prefix", () => {
    expect(
      verifyGroupStateChain("conv-1", [...BASE, forged(second)], id => keys[id] ?? null, {
        signaturesVerified: 3,
      }),
    ).toEqual({ kind: "bad-signature", atSeq: 3 });
  });

  it("still checks position, linkage and authorisation for links already checked", () => {
    const detached = signGroupStateLink(
      next({ prevStateHash: new Uint8Array(32).fill(0x77), authorUserId: "bob" }),
      BOB,
    );
    expect(
      verifyGroupStateChain("conv-1", [...BASE, detached], () => null, { signaturesVerified: 4 }),
    ).toEqual({ kind: "broken", atSeq: 3 });

    const selfAdmitted = signGroupStateLink(
      next({ members: WITH_MALLORY, authorUserId: "mallory" }),
      MALLORY,
    );
    expect(
      verifyGroupStateChain("conv-1", [...BASE, selfAdmitted], () => null, {
        signaturesVerified: 4,
      }),
    ).toEqual({ kind: "author-not-yet-a-member", atSeq: 3, authorUserId: "mallory" });
  });

  it("still refuses a malformed link, named as malformed and not as a bad signature", () => {
    // A stored link in an impossible shape says nothing about any
    // signature, and the two findings must not share a name.
    const doubled: SignedGroupStateLink = {
      ...BASE[0],
      members: [member("alice", ALICE, "OWNER"), member("alice", ALICE, "OWNER")],
    };
    const malformed = { kind: "malformed", atSeq: 0, reason: "duplicate-member" };
    expect(
      verifyGroupStateChain("conv-1", [doubled], () => null, { signaturesVerified: 1 }),
    ).toEqual(malformed);
    // The same name when its signature is still to be checked.
    expect(verifyGroupStateChain("conv-1", [doubled], id => keys[id] ?? null)).toEqual(malformed);
  });

  it("refuses a prefix longer than the chain", () => {
    expect(() =>
      verifyGroupStateChain("conv-1", [BASE[0]], () => null, { signaturesVerified: 2 }),
    ).toThrow(/signaturesVerified/);
  });
});

describe("a chain checked against the keys it carries", () => {
  // An author who has vanished has no key any server will serve. A device that
  // never stored the chain could never read it again, and could neither add
  // anyone nor send in the group. The chain already records every member with
  // their key; that record is what the next link is checked against.
  const byBob = signGroupStateLink(next({ members: WITH_MALLORY, authorUserId: "bob" }), BOB);

  it("verifies with no key known at all — every author is checked against the record", () => {
    expect(verifyGroupStateChain("conv-1", [...BASE, byBob], () => null).kind).toBe("verified");
  });

  it("refuses at the first link that lists someone under a key this device does not hold for them", () => {
    const keys: Record<string, Uint8Array> = { bob: MALLORY.publicKey };
    expect(verifyGroupStateChain("conv-1", [...BASE, byBob], id => keys[id] ?? null)).toEqual({
      kind: "key-mismatch",
      atSeq: 1,
      userId: "bob",
    });
  });

  it("refuses a chain that lists this account under a key that is not its own", () => {
    expect(
      verifyGroupStateChain("conv-1", [...BASE, byBob], () => null, {
        self: { userId: "mallory", accountPublicKey: BOB.publicKey },
      }),
    ).toEqual({ kind: "key-mismatch", atSeq: 3, userId: "mallory" });
  });

  it("checks a link against the key the state BEFORE it records — a departure is signed by someone it no longer lists", () => {
    // Bob signing himself out: the link does not list him, so only the state
    // before it can say which key is his.
    const departure = (signer: { publicKey: Uint8Array; secretKey: Uint8Array }) =>
      signGroupStateLink(
        next({ members: [member("alice", ALICE, "OWNER")], authorUserId: "bob" }),
        signer,
      );
    expect(verifyGroupStateChain("conv-1", [...BASE, departure(BOB)], () => null).kind).toBe(
      "verified",
    );
    expect(verifyGroupStateChain("conv-1", [...BASE, departure(MALLORY)], () => null)).toEqual({
      kind: "bad-signature",
      atSeq: 3,
    });
  });

  it("refuses a link that relists an existing member under another key — key continuity", () => {
    // Recorded keys are what the next link is checked
    // against, so a member who relisted bob under a key they hold could sign as
    // bob from then on, and lock bob out. Refused at the link that does it.
    const relisted = signGroupStateLink(
      next({ members: [member("alice", ALICE, "OWNER"), member("bob", MALLORY, "ADMIN")] }),
      ALICE,
    );
    expect(verifyGroupStateChain("conv-1", [...BASE, relisted], () => null)).toEqual({
      kind: "key-mismatch",
      atSeq: 3,
      userId: "bob",
    });
  });

  it("refuses a newcomer recorded under a key that is not the one this device holds for them", () => {
    const keys: Record<string, Uint8Array> = { mallory: ALICE.publicKey };
    expect(verifyGroupStateChain("conv-1", [...BASE, byBob], id => keys[id] ?? null)).toEqual({
      kind: "key-mismatch",
      atSeq: 3,
      userId: "mallory",
    });
  });

  it("keeps a member's key across a departure: a re-add under another key is refused", () => {
    // Continuity checked only against the link before
    // let bob leave and come back under a key someone else holds.
    const leftFields = next({ members: [member("alice", ALICE, "OWNER")], authorUserId: "bob" });
    const bobLeaves = signGroupStateLink(leftFields, BOB);
    const bobBack = (key: { publicKey: Uint8Array }) =>
      signGroupStateLink(
        link({
          seq: 4,
          prevStateHash: groupStateHash(leftFields),
          members: [member("alice", ALICE, "OWNER"), member("bob", key)],
          createdAt: "2026-09-04T10:00:04.000Z",
        }),
        ALICE,
      );
    expect(
      verifyGroupStateChain("conv-1", [...BASE, bobLeaves, bobBack(BOB)], () => null).kind,
    ).toBe("verified");
    expect(
      verifyGroupStateChain("conv-1", [...BASE, bobLeaves, bobBack(MALLORY)], () => null),
    ).toEqual({
      kind: "key-mismatch",
      atSeq: 4,
      userId: "bob",
    });
  });

  it("holds a key this device holds against links already stored — equality, no signature", () => {
    const keys: Record<string, Uint8Array> = { mallory: ALICE.publicKey };
    expect(
      verifyGroupStateChain("conv-1", [...BASE, byBob], id => keys[id] ?? null, {
        signaturesVerified: 4,
      }),
    ).toEqual({ kind: "key-mismatch", atSeq: 3, userId: "mallory" });
  });
});
