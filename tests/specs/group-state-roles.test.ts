/**
 * Who may make which change to a public group's chain (`judgePublicGroupChange`).
 *
 * A link is a snapshot; its change is its difference from the state before, and
 * exactly seven differences are allowed, each to the roles that may make it:
 *
 *   rekey       nothing changes                           any member
 *   add         newcomers, each a MEMBER                  the owner or an admin
 *   leave       the author drops itself                   anyone but the owner
 *   removal     others dropped, never the owner           the owner or an admin;
 *                                                          an admin dropped: the owner
 *   role change MEMBER <-> ADMIN                          the owner
 *   hand-over   the owner out, one admin crowned          the owner
 *   succession  the owner out, the author crowned, proof  an admin
 *
 * Each test names the rule it holds. The same table is the gateway's
 * (`JudgePublicGroupChange`), held to it by the shared vectors.
 */
import nacl from "tweetnacl";

import {
  GENESIS_PREV_HASH,
  groupStateHash,
  judgePublicGroupChange,
  signGroupStateLink,
  verifyGroupStateChain,
  type PublicGroupRuleContext,
} from "@/data/crypto/v2/groupState";
import type {
  GroupMember,
  GroupStateLinkFields,
  PublicGroupRole,
} from "@/data/crypto/v2/canonical";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

const key = (n: number) => nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(n));
const KEYS = { o: key(1), a: key(2), b: key(3), m: key(4), n: key(5) };
type Id = keyof typeof KEYS;
const as = (id: Id, role: PublicGroupRole): GroupMember => ({
  userId: id,
  accountPublicKey: KEYS[id].publicKey,
  role,
});

/** The state before: o the owner, a and b admins, m a member. */
const BEFORE: GroupMember[] = [
  as("o", "OWNER"),
  as("a", "ADMIN"),
  as("b", "ADMIN"),
  as("m", "MEMBER"),
];
const PROOF = new TextEncoder().encode("o vanished");
const vanished: PublicGroupRuleContext = {
  vanishProofHolds: (proof, userId, accountPublicKey) =>
    userId === "o" &&
    Buffer.from(proof).equals(Buffer.from(PROOF)) &&
    Buffer.from(accountPublicKey).equals(Buffer.from(KEYS.o.publicKey)),
};

/** A link by `author` recording `members`, judged on BEFORE. */
const linkOf = (
  author: Id,
  members: GroupMember[],
  proof: Uint8Array | null = null,
): GroupStateLinkFields => ({
  suite: CURRENT_SUITE.id,
  conversationId: "g",
  seq: 5,
  prevStateHash: new Uint8Array(32),
  members,
  proof,
  authorUserId: author,
  createdAt: "t",
});
const judge = (
  author: Id,
  members: GroupMember[],
  proof: Uint8Array | null = null,
  ctx: PublicGroupRuleContext = vanished,
) => judgePublicGroupChange(BEFORE, linkOf(author, members, proof), ctx);
const without = (...ids: Id[]) => BEFORE.filter(x => !ids.includes(x.userId as Id));
const moved = (id: Id, role: PublicGroupRole, from = BEFORE) =>
  from.map(x => (x.userId === id ? { ...x, role } : x));

describe("an add", () => {
  it("is a manager's: a member's is refused, an admin's and the owner's accepted", () => {
    // MUTATION: the manager check dropped from add — a plain member with a hostile server admits anyone.
    expect(judge("m", [...BEFORE, as("n", "MEMBER")])).toBeNull();
    expect(judge("a", [...BEFORE, as("n", "MEMBER")])).toBe("add");
    expect(judge("o", [...BEFORE, as("n", "MEMBER")])).toBe("add");
  });

  it("brings newcomers in as members, never as admins", () => {
    // MUTATION: the added members' role not checked — an admin makes an accomplice an admin.
    expect(judge("o", [...BEFORE, as("n", "ADMIN")])).toBeNull();
  });

  it("drops nobody beside it", () => {
    // MUTATION: the classes not exclusive — an admission signs someone out with it.
    expect(judge("o", [...without("m"), as("n", "MEMBER")])).toBeNull();
  });
});

describe("a removal", () => {
  it("is a manager's: a member dropping someone else is refused", () => {
    // MUTATION: removal open to any member — the closing link of a departure, or anyone's removal.
    expect(judge("m", without("b"))).toBeNull();
    expect(judge("a", without("m"))).toBe("removal");
    // A plain member dropping another plain member: refused by the manager
    // check alone, the admin-target rule not reaching it.
    const twoMembers = [...BEFORE, as("n", "MEMBER")];
    const dropN = { ...linkOf("m", BEFORE), members: BEFORE };
    expect(judgePublicGroupChange(twoMembers, dropN, vanished)).toBeNull();
  });

  it("drops an admin only by the owner's hand", () => {
    // MUTATION: the admin-target rule dropped — two admins remove each other.
    expect(judge("a", without("b"))).toBeNull();
    expect(judge("o", without("b"))).toBe("removal");
  });

  it("never drops the owner, by anyone", () => {
    // MUTATION: the owner protection dropped — an admin signs the owner out and the group has none.
    expect(judge("a", moved("a", "OWNER", without("o")))).toBeNull();
    expect(judge("a", without("o"))).toBeNull();
  });
});

describe("a leave", () => {
  it("drops its author and nobody else", () => {
    // MUTATION: leave not bound to the author — a leaver signs others out on the way.
    expect(judge("m", without("m"))).toBe("leave");
    expect(judge("m", without("m", "b"))).toBeNull();
  });

  it("is not the owner's: the owner leaves by a hand-over", () => {
    // MUTATION: leave open to the owner — a group left with nobody to sign owner-only acts.
    const ownerGone = moved("a", "OWNER", without("o"));
    expect(judge("o", without("o"))).toBeNull();
    expect(judge("o", ownerGone)).toBe("hand-over");
  });
});

describe("a role change", () => {
  it("is the owner's: an admin's is refused", () => {
    // MUTATION: role change open to admins — an admin promotes an accomplice.
    expect(judge("a", moved("m", "ADMIN"))).toBeNull();
    expect(judge("o", moved("m", "ADMIN"))).toBe("role-change");
    expect(judge("o", moved("a", "MEMBER"))).toBe("role-change");
  });

  it("moves between member and admin only, never to or from owner", () => {
    // MUTATION: a role change able to crown — the owner's power given without a hand-over.
    expect(judge("o", moved("o", "ADMIN", moved("a", "OWNER")))).toBeNull();
  });
});

describe("a hand-over", () => {
  it("crowns exactly one admin, drops the owner, and nothing else", () => {
    // MUTATION: each hand-over condition dropped in turn.
    expect(judge("o", moved("a", "OWNER", without("o")))).toBe("hand-over");
    // A member crowned.
    expect(judge("o", moved("m", "OWNER", without("o")))).toBeNull();
    // A second move beside it.
    expect(judge("o", moved("m", "ADMIN", moved("a", "OWNER", without("o"))))).toBeNull();
    // The old owner kept, as an admin.
    expect(judge("o", moved("o", "ADMIN", moved("a", "OWNER")))).toBeNull();
    // By anyone but the owner, without a proof.
    expect(judge("b", moved("a", "OWNER", without("o")))).toBeNull();
  });
});

describe("a succession", () => {
  const takes = moved("a", "OWNER", without("o"));

  it("is an admin crowning itself on the owner's vanish proof", () => {
    expect(judge("a", takes, PROOF)).toBe("succession");
  });

  it("is refused without a proof, on another account's, or by a plain member", () => {
    // MUTATION: each succession condition dropped in turn.
    expect(judge("a", takes, null)).toBeNull();
    expect(judge("a", takes, new TextEncoder().encode("m vanished"))).toBeNull();
    expect(judge("m", moved("m", "OWNER", without("o")), PROOF)).toBeNull();
  });

  it("crowns its author, never another admin", () => {
    expect(judge("b", takes, PROOF)).toBeNull();
  });

  it("is judged against the key the chain records for the owner", () => {
    // MUTATION: the proof judged without the recorded key — a reader with no pinned key accepts any.
    const seen: Uint8Array[] = [];
    judge("a", takes, PROOF, {
      vanishProofHolds: (_p, _u, k) => {
        seen.push(k);
        return true;
      },
    });
    expect(seen).toEqual([KEYS.o.publicKey]);
  });

  it("is refused by a reader that cannot judge a proof", () => {
    // MUTATION: an absent check read as a proof that holds — the server alone crowns an admin.
    expect(judge("a", takes, PROOF, {})).toBeNull();
  });
});

describe("a rekey", () => {
  it("is any member's, and changes nothing — not a role", () => {
    // MUTATION: rekey not held to "no difference" — a member re-signs the head as an admin.
    expect(judge("m", BEFORE)).toBe("rekey");
    expect(judge("m", moved("m", "ADMIN"))).toBeNull();
  });

  it("carries no proof — no link but a succession does", () => {
    expect(judge("o", BEFORE, PROOF)).toBeNull();
  });
});

describe("the verifier runs the rule on every link, the stored ones included", () => {
  const T = (n: number) => `2026-09-04T10:00:0${n}.000Z`;
  const fields = (
    seq: number,
    prev: GroupStateLinkFields | null,
    author: Id,
    members: GroupMember[],
  ) =>
    ({
      suite: CURRENT_SUITE.id,
      conversationId: "g",
      seq,
      prevStateHash: prev ? groupStateHash(prev) : GENESIS_PREV_HASH,
      members,
      proof: null,
      authorUserId: author,
      createdAt: T(seq),
    }) satisfies GroupStateLinkFields;
  const genesis = fields(0, null, "o", [as("o", "OWNER")]);
  const addM = fields(1, genesis, "o", [as("o", "OWNER"), as("m", "MEMBER")]);
  // m, a plain member, admits n: signed, well-formed, and not m's to make.
  const memberAdds = fields(2, addM, "m", [as("o", "OWNER"), as("m", "MEMBER"), as("n", "MEMBER")]);
  const chain = [
    signGroupStateLink(genesis, KEYS.o),
    signGroupStateLink(addM, KEYS.o),
    signGroupStateLink(memberAdds, KEYS.m),
  ];

  it("refuses the link by name, at its position", () => {
    expect(verifyGroupStateChain("g", chain, () => null)).toEqual({
      kind: "change-not-allowed",
      atSeq: 2,
      authorUserId: "m",
    });
  });

  it("refuses it when its signature was checked when it was stored", () => {
    // MUTATION: the rules skipped under `signaturesVerified` — a link stored by an
    // earlier build, or written straight into the table, reads as verified.
    expect(verifyGroupStateChain("g", chain, () => null, { signaturesVerified: 3 })).toMatchObject({
      kind: "change-not-allowed",
      atSeq: 2,
    });
  });
});
