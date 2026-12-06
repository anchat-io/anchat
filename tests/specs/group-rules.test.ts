/**
 * `judgeLink`, every row of the rules table, accepted and
 * refused, each refusal by its name. One function judges both the author's UI
 * and every reader, so the cases are judged through that one function and
 * nothing else.
 *
 * The table lives in `helpers/groupFixtures.ts` (`ruleCases`) and is the same
 * one the committed vectors are generated from.
 */
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import {
  FREE_GROUP_MAX_MEMBERS,
  GROUP_MAX_MEMBERS,
  GroupRuleError,
  assertLinkAllowed,
  groupStateOf,
  judgeLink,
  verifyGroupChainV4,
  verifyGroupLinkExtension,
  type GroupRuleReason,
} from "@/data/crypto/v2/groupRules";
import { signGroupStateLinkV4 } from "@/data/crypto/v2/groupStateV4";
import {
  CONV,
  TIER_KEY,
  cert,
  ctxOf,
  genesis,
  member,
  next,
  party,
  ruleCases,
  sign,
  vanishProofOf,
  world,
  type CaseCtx,
} from "../helpers/groupFixtures";

const W = world();
const CASES = ruleCases(W);
const keyFor = (c: CaseCtx) => (c.tierKey === false ? null : TIER_KEY.publicKey);

describe("the world is a valid chain", () => {
  it("verifies from genesis under the keys the chain records", () => {
    const v = verifyGroupChainV4(W.chain, {
      ctx: { tierKey: TIER_KEY.publicKey },
    });
    // MUTATION: making judgeLink refuse an accept (e.g. requiring joinedAtSeq = seq + 1) fails here.
    expect(v.kind).toBe("verified");
  });

  it("refuses a chain whose link is signed by someone who was not a member before it", () => {
    const forged = signGroupStateLinkV4(
      next(W.states.B, "rekey", "out", () => {}),
      party("out"),
    );
    const v = verifyGroupChainV4([...W.chain, forged], { ctx: { tierKey: TIER_KEY.publicKey } });
    // MUTATION: dropping the author-in-previous-state rule makes this verify.
    expect(v).toMatchObject({ kind: "rule-refused", reason: "GROUP_AUTHOR_NOT_MEMBER" });
  });

  it("refuses a link whose signature is not its author's", () => {
    const f = next(W.states.B, "rekey", "mem", () => {});
    const bad = signGroupStateLinkV4(f, party("own"));
    const v = verifyGroupLinkExtension(W.states.B, bad, { ctx: { tierKey: TIER_KEY.publicKey } });
    // MUTATION: skipping the signature check in verifyGroupLinkExtension fails this.
    expect(v.kind).toBe("bad-signature");
  });

  it("refuses a chain that holds another key for a member than this device pinned", () => {
    const v = verifyGroupChainV4(W.chain, {
      ctx: { tierKey: TIER_KEY.publicKey },
      accountKeyFor: id => (id === "mem" ? party("out").publicKey : null),
    });
    // MUTATION: dropping the pinned-key cross-check makes this verify.
    expect(v.kind).toBe("key-mismatch");
  });
});

describe("judgeLink: the rules table", () => {
  it.each(CASES.map(c => [c.name, c] as const))("%s", (_name, c) => {
    const prev = c.prev === null ? null : W.states[c.prev];
    const verdict = judgeLink(prev, c.link, ctxOf(c.ctx, keyFor(c.ctx)));
    // MUTATION: each rule's guard, removed in turn, turns its refusal rows into "ok" here.
    expect(verdict.ok ? "ok" : verdict.reason).toBe(c.expect);
  });

  it("names every refusal the rules can give, except the two the live cases below reach", () => {
    const seen = new Set(CASES.map(c => c.expect));
    const reachedBelow: GroupRuleReason[] = ["GROUP_FULL", "GROUP_OWNERSHIP_BROKEN"];
    const all: GroupRuleReason[] = [
      "GROUP_LINK_MALFORMED",
      "GROUP_SUITE_UNSUPPORTED",
      "GROUP_NOT_AN_EXTENSION",
      "GROUP_DELETED",
      "GROUP_KEY_MISMATCH",
      "GROUP_AUTHOR_NOT_MEMBER",
      "GROUP_AUTHOR_NOT_ALLOWED",
      "GROUP_KIND_DIFF",
      "GROUP_INVITEE_BANNED",
      "GROUP_TARGET_NOT_ACCEPTED",
      "GROUP_CANNOT_REMOVE_OWNER",
      "GROUP_ADMIN_REMOVAL_BY_NON_OWNER",
      "GROUP_OWNER_CANNOT_LEAVE",
      "GROUP_SETTINGS_INVALID",
      "GROUP_ROOMS_INVALID",
      "GROUP_PROOF_NOT_ALLOWED",
      "GROUP_SUCCESSION_PROOF",
      "GROUP_SUCCESSION_UNPROVEN",
      "GROUP_SUCCESSION_NO_SUCCESSOR",
      "GROUP_SUCCESSOR_EXISTS",
      "GROUP_SUCCESSION_WRONG_SUCCESSOR",
      "GROUP_TIER_CERT_INVALID",
      "GROUP_TIER_CAP",
      "GROUP_TIER_ADMIN",
      "GROUP_TIER_OWNER",
      "GROUP_TIER_FEATURE",
    ];
    for (const r of all) expect(seen.has(r)).toBe(true);
    expect(reachedBelow.length).toBe(2);
  });

  it("the author's UI asks the same function: a refused link throws the same name", () => {
    const f = next(W.states.B, "invite", "mem", d => {
      d.members.push(member("n1", "MEMBER", "INVITED"));
    });
    // MUTATION: an assert that skipped judgeLink (or judged differently) would not throw here.
    expect(() => assertLinkAllowed(W.states.B, f, { tierKey: TIER_KEY.publicKey })).toThrow(
      GroupRuleError,
    );
    try {
      assertLinkAllowed(W.states.B, f, { tierKey: TIER_KEY.publicKey });
    } catch (e) {
      expect((e as GroupRuleError).reason).toBe("GROUP_AUTHOR_NOT_ALLOWED");
    }
  });
});

describe("judgeLink: rules the table cannot hold", () => {
  const ctx = { tierKey: TIER_KEY.publicKey };

  it("a group is at most 256 members", () => {
    let s = groupStateOf(genesis("own", { certs: [] }));
    const ownerCert = [cert("own", "PREMIUM")];
    const f = next(
      s,
      "invite",
      "own",
      d => {
        for (let i = 0; i < GROUP_MAX_MEMBERS; i++)
          d.members.push(member(`u${i}`, "MEMBER", "INVITED"));
      },
      { certs: ownerCert },
    );
    // MUTATION: raising the cap to 257 (or dropping the check) makes this "ok".
    expect(judgeLink(s, f, ctx)).toMatchObject({ ok: false, reason: "GROUP_FULL" });
    const fits = next(
      s,
      "invite",
      "own",
      d => {
        for (let i = 0; i < GROUP_MAX_MEMBERS - 1; i++)
          d.members.push(member(`u${i}`, "MEMBER", "INVITED"));
      },
      { certs: ownerCert },
    );
    expect(judgeLink(s, fits, ctx).ok).toBe(true);
    s = groupStateOf(fits);
  });

  it("the fifth seat of a Free owner is the last: T-CAP on invite, and on the accept that would pass five", () => {
    const g = groupStateOf(genesis("own"));
    const ids = ["a", "b", "c", "d", "e"];
    const ownerCert = [cert("own", "PREMIUM")];
    const invite = next(
      g,
      "invite",
      "own",
      d => ids.forEach(id => d.members.push(member(id, "MEMBER", "INVITED"))),
      { certs: ownerCert },
    );
    expect(judgeLink(g, invite, ctx).ok).toBe(true);
    let s = groupStateOf(invite);
    // Four accept without a certificate: five accepted members is a Free group's size.
    for (const id of ids.slice(0, 4)) {
      const seq = s.link.seq + 1;
      const accept = next(s, "accept", id, d => {
        const m = d.members.find(x => x.userId === id)!;
        m.status = "ACCEPTED";
        m.joinedAtSeq = seq;
      });
      expect(judgeLink(s, accept, ctx).ok).toBe(true);
      s = groupStateOf(accept);
    }
    const seq = s.link.seq + 1;
    const sixth = (certs: ReturnType<typeof cert>[]) =>
      next(
        s,
        "accept",
        "e",
        d => {
          const m = d.members.find(x => x.userId === "e")!;
          m.status = "ACCEPTED";
          m.joinedAtSeq = seq;
        },
        { certs },
      );
    // MUTATION: dropping T-CAP from `accept` makes the first expectation "ok".
    expect(judgeLink(s, sixth([]), ctx)).toMatchObject({ ok: false, reason: "GROUP_TIER_CAP" });
    expect(judgeLink(s, sixth(ownerCert), ctx).ok).toBe(true);
    expect(FREE_GROUP_MAX_MEMBERS).toBe(5);
  });

  it("a leave or a removal in an over-cap group needs no certificate: a downgrade strands nobody", () => {
    const g = groupStateOf(genesis("own"));
    const ownerCert = [cert("own", "PREMIUM")];
    const invite = next(
      g,
      "invite",
      "own",
      d => ["a", "b", "c", "d", "e"].forEach(id => d.members.push(member(id, "MEMBER", "INVITED"))),
      { certs: ownerCert },
    );
    const s = groupStateOf(invite);
    const leave = next(s, "decline", "a", d => {
      d.members = d.members.filter(m => m.userId !== "a");
    });
    // MUTATION: applying T-CAP to every kind makes this refuse for want of an owner certificate.
    expect(judgeLink(s, leave, ctx).ok).toBe(true);
  });

  it("a state with no accepted owner is refused even when the kind's own rules pass", () => {
    // A previous state that is itself broken (two owners): a rekey changes nothing, so only the
    // state-level rule can see it.
    const g = genesis("own");
    const broken = groupStateOf({
      ...g,
      members: [member("own", "OWNER", "ACCEPTED"), member("adm", "OWNER", "ACCEPTED")],
    });
    const f = next(broken, "rekey", "own", () => {});
    // MUTATION: dropping the exactly-one-owner invariant makes this "ok".
    expect(judgeLink(broken, f, ctx)).toMatchObject({
      ok: false,
      reason: "GROUP_OWNERSHIP_BROKEN",
    });
  });

  it("a certificate is judged at the link's own time, never the reader's", () => {
    // Valid at the link, long expired by any later clock: the chain stays valid.
    const f = next(W.states.B, "rekey", "own", () => {}, { certs: [cert("own", "PREMIUM")] });
    // MUTATION: judging against Date.now() would turn this refusal on.
    expect(judgeLink(W.states.B, f, ctx).ok).toBe(true);
  });

  it("a succession that names a suspect proof is judged by the caller's check, never by the chain", () => {
    const proof = vanishProofOf("own");
    const f = next(
      W.states.B,
      "succession",
      "mem",
      d => {
        d.members = d.members.filter(m => m.userId !== "own");
        d.members.find(m => m.userId === "adm2")!.role = "OWNER";
      },
      { certs: [cert("adm", "FREE"), cert("adm2", "PREMIUM")], proof },
    );
    // MUTATION: treating any non-null proof as valid makes the second expectation "ok".
    expect(
      judgeLink(W.states.B, f, {
        tierKey: TIER_KEY.publicKey,
        vanishProofHolds: (p, u) => u === "own" && p.length === proof.length,
      }).ok,
    ).toBe(true);
    expect(judgeLink(W.states.B, f, ctx)).toMatchObject({ reason: "GROUP_SUCCESSION_PROOF" });
  });

  it("a v4 link signed under the wrong suite id is named, not mangled", () => {
    const f = { ...next(W.states.B, "rekey", "own", () => {}), suite: CURRENT_SUITE.id + 7 };
    expect(judgeLink(W.states.B, f, ctx)).toMatchObject({ reason: "GROUP_SUITE_UNSUPPORTED" });
    void sign;
    void CONV;
  });
});
