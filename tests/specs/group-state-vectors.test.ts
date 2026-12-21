/**
 * The group chain's shared test vectors: the gateway refuses to
 * write a link no member would accept, so the Go guard and the TS verifier must
 * compute the SAME bytes, the SAME hashes and — for every link a member refuses
 * — refuse it too.
 *
 * `tests/vectors/group-state-chain.json` is committed and read by both this
 * file and `serverless/oramahost/groupstateguard_test.go`. Regenerate it only
 * when the format itself changes, deliberately:
 *
 *   WRITE_GROUP_STATE_VECTORS=1 pnpm test -- tests/specs/group-state-vectors
 *
 * The honest chain makes each of the seven changes a public group allows at
 * least once, and the refused cases break each rule of each, so a rule present
 * on one side and missing on the other fails one of the two suites.
 *
 * RULE FOR THIS FILE: every refused case is a link a modified client could
 * write to take a position, and every accepted one is a link an honest client
 * writes. A refused case the client would accept is marked so, and says why the
 * gateway is stricter there.
 */
import fs from "node:fs";
import path from "node:path";
import nacl from "tweetnacl";

import { constantTimeEqual, fromBase64, toBase64, toHex } from "@/data/crypto/utils/encoding";
import {
  canonicalGroupStateLink,
  type GroupStateLinkFields,
  type PublicGroupRole,
} from "@/data/crypto/v2/canonical";
import {
  GENESIS_PREV_HASH,
  groupStateHash,
  signGroupStateLink,
  verifyGroupStateChain,
  type SignedGroupStateLink,
} from "@/data/crypto/v2/groupState";
import {
  parseGroupStateLinkBlob,
  serializeGroupStateLinkBlob,
} from "@/data/crypto/v2/groupStateWire";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { OTHER_SUITE, registerOtherSuite } from "../helpers/otherSuite";

registerOtherSuite();
const FILE = path.join(__dirname, "..", "vectors", "group-state-chain.json");

interface Account {
  userId: string;
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

const account = (userId: string, seed: number): Account => {
  const kp = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(seed));
  return { userId, publicKey: kp.publicKey, secretKey: kp.secretKey };
};

const ALICE = account("alice", 0x11);
const BOB = account("bob", 0x22);
const CAROL = account("carol", 0x33);
const MALLORY = account("mallory", 0x44);
// Two ids JavaScript and UTF-8 order differently: U+FF61 sorts before U+1F600
// by UTF-8 bytes, after it by UTF-16 code units — the order the client signs.
const WIDE = account("｡wide", 0x55);
const ASTRAL = account("\u{1f600}astral", 0x66);
const DAVE = account("dave", 0x88);
// An id with no published account key.
const GHOST = account("ghost", 0x77);

const PUBLISHED = [ALICE, BOB, CAROL, MALLORY, WIDE, ASTRAL, DAVE];
const CONV = "g-vectors";
const T = (n: number) => `2026-10-04T12:00:${String(n).padStart(2, "0")}.000Z`;

// The vanish proofs the server holds, by account: what a succession's proof is
// judged against on both sides (on a device, `makeVanishProofCheck`; at the
// gateway, the stored vanish record). Opaque bytes here: the rule asks only
// that the check holds for the owner of the state before.
const VANISH_PROOFS: Record<string, Uint8Array> = {
  bob: new TextEncoder().encode('{"vanished":"bob"}'),
  alice: new TextEncoder().encode('{"vanished":"alice"}'),
};

const m = (a: Account, role: PublicGroupRole = "MEMBER", key: Uint8Array = a.publicKey) => ({
  userId: a.userId,
  accountPublicKey: key,
  role,
});

interface WireCandidate {
  conversation_id: string;
  caller_user_id: string;
  seq: number;
  link_blob: string;
  author_sig: string;
  created_at: string;
}

interface Vectors {
  /** Every published account key, by user id. */
  published: Record<string, string>;
  /** The vanish proof the server holds for an account, base64, by user id. */
  vanish_proofs: Record<string, string>;
  /** An honest chain, oldest first: every link accepted on the ones before it. */
  links: Array<WireCandidate & { canonical_hex: string; hash_hex: string; change: string }>;
  /** Links the gateway refuses, each judged on the first `prefix` honest links. */
  refused: Array<{
    name: string;
    prefix: number;
    candidate: WireCandidate;
    reason: string;
    /** Whether a member reading the chain refuses it too (see the RULE above). */
    client_refuses: boolean;
  }>;
}

function wire(
  fields: GroupStateLinkFields,
  sig: Uint8Array,
  caller = fields.authorUserId,
): WireCandidate {
  return {
    conversation_id: fields.conversationId,
    caller_user_id: caller,
    seq: fields.seq,
    link_blob: serializeGroupStateLinkBlob(fields),
    author_sig: toBase64(sig),
    created_at: fields.createdAt,
  };
}

/** Signs whatever it is given — the modified client, which skips every check. */
const forge = (fields: GroupStateLinkFields, by: Account) =>
  nacl.sign.detached(canonicalGroupStateLink(fields), by.secretKey);

/** The honest chain: [fields, signer, the change it makes]. */
function honestChain(): Array<[GroupStateLinkFields, Account, string]> {
  const out: Array<[GroupStateLinkFields, Account, string]> = [];
  const push = (
    by: Account,
    change: string,
    members: GroupStateLinkFields["members"],
    proof: Uint8Array | null = null,
  ) => {
    const prev = out[out.length - 1]?.[0];
    const seq = out.length;
    const f: GroupStateLinkFields = {
      suite: CURRENT_SUITE.id,
      conversationId: CONV,
      seq,
      prevStateHash: prev ? groupStateHash(prev) : GENESIS_PREV_HASH,
      members,
      proof,
      authorUserId: by.userId,
      createdAt: T(seq),
    };
    out.push([f, by, change]);
  };
  // 0. The creator alone, as the owner.
  push(ALICE, "genesis", [m(ALICE, "OWNER")]);
  // 1. The owner admits four, as members.
  push(ALICE, "add", [m(ALICE, "OWNER"), m(BOB), m(CAROL), m(WIDE), m(ASTRAL)]);
  // 2. The owner promotes bob.
  push(ALICE, "role-change", [m(ALICE, "OWNER"), m(BOB, "ADMIN"), m(CAROL), m(WIDE), m(ASTRAL)]);
  // 3. An admin admits dave.
  push(BOB, "add", [m(ALICE, "OWNER"), m(BOB, "ADMIN"), m(CAROL), m(WIDE), m(ASTRAL), m(DAVE)]);
  // 4. carol leaves, signing herself out.
  push(CAROL, "leave", [m(ALICE, "OWNER"), m(BOB, "ADMIN"), m(WIDE), m(ASTRAL), m(DAVE)]);
  // 5. An admin removes a member.
  push(BOB, "removal", [m(ALICE, "OWNER"), m(BOB, "ADMIN"), m(WIDE), m(ASTRAL)]);
  // 6. A plain member re-keys: a device of theirs was revoked.
  push(WIDE, "rekey", [m(ALICE, "OWNER"), m(BOB, "ADMIN"), m(WIDE), m(ASTRAL)]);
  // 7. An admin re-admits carol, under the key the chain first recorded.
  push(BOB, "add", [m(ALICE, "OWNER"), m(BOB, "ADMIN"), m(WIDE), m(ASTRAL), m(CAROL)]);
  // 8. The owner promotes carol.
  push(ALICE, "role-change", [
    m(ALICE, "OWNER"),
    m(BOB, "ADMIN"),
    m(WIDE),
    m(ASTRAL),
    m(CAROL, "ADMIN"),
  ]);
  // 9. The owner removes an admin.
  push(ALICE, "removal", [m(ALICE, "OWNER"), m(BOB, "ADMIN"), m(WIDE), m(ASTRAL)]);
  // 10. The owner hands the group to bob and leaves.
  push(ALICE, "hand-over", [m(BOB, "OWNER"), m(WIDE), m(ASTRAL)]);
  // 11. The new owner promotes wide.
  push(BOB, "role-change", [m(BOB, "OWNER"), m(WIDE, "ADMIN"), m(ASTRAL)]);
  // 12. bob's account vanishes: wide takes the group on his proof.
  push(WIDE, "succession", [m(WIDE, "OWNER"), m(ASTRAL)], VANISH_PROOFS.bob);
  return out;
}

function build(): Vectors {
  const chain = honestChain();
  const at = (n: number) => chain[n][0];
  const links = chain.map(([f, by, change]) => {
    const signed = signGroupStateLink(f, by);
    return {
      ...wire(f, signed.authorSig),
      canonical_hex: toHex(canonicalGroupStateLink(f)),
      hash_hex: toHex(groupStateHash(f)),
      change,
    };
  });

  /** A link at `prefix`, extending the honest link before it. */
  const after = (prefix: number, over: Partial<GroupStateLinkFields>): GroupStateLinkFields => ({
    ...at(prefix - 1),
    seq: prefix,
    prevStateHash: groupStateHash(at(prefix - 1)),
    proof: null,
    createdAt: T(40 + prefix),
    ...over,
  });
  const refused: Vectors["refused"] = [];
  const refuse = (
    name: string,
    prefix: number,
    candidate: WireCandidate,
    reason: string,
    clientRefuses = true,
  ) => refused.push({ name, prefix, candidate, reason, client_refuses: clientRefuses });
  const refuseForged = (
    name: string,
    prefix: number,
    f: GroupStateLinkFields,
    by: Account,
    reason: string,
  ) => refuse(name, prefix, wire(f, forge(f, by)), reason);

  // The state after link 1: alice the owner, four members.
  const s1 = at(1).members;
  // --- What a member refuses too: the shape and the keys ---
  {
    const f = at(1);
    refuse("signed by someone else", 1, wire(f, forge(f, MALLORY)), "bad_signature");
    refuse(
      "signed over other content",
      1,
      wire(f, forge({ ...f, createdAt: T(59) }, ALICE)),
      "bad_signature",
    );
  }
  refuseForged(
    "does not extend the head",
    1,
    after(1, { members: s1, prevStateHash: new Uint8Array(32).fill(7) }),
    ALICE,
    "link_does_not_extend_head",
  );
  // A link at a position past the head: the link before it does not exist.
  refuseForged("skips a position", 1, after(1, { members: s1, seq: 2 }), ALICE, "link_not_next");
  refuseForged(
    "signed in by an outsider",
    1,
    after(1, { members: [m(ALICE, "OWNER"), m(MALLORY)], authorUserId: MALLORY.userId }),
    MALLORY,
    "author_not_a_member",
  );
  refuseForged(
    "lists a member twice",
    1,
    after(1, { members: [m(ALICE, "OWNER"), m(BOB), m(BOB)] }),
    ALICE,
    "duplicate_member",
  );
  refuseForged(
    // Continuity: the chain records bob under his own key.
    "relists a member under another key",
    2,
    after(2, {
      members: [
        m(ALICE, "OWNER"),
        m(BOB, "MEMBER", MALLORY.publicKey),
        m(CAROL),
        m(WIDE),
        m(ASTRAL),
      ],
    }),
    ALICE,
    "member_key_mismatch",
  );
  refuseForged(
    // Refused by a member who holds dave's key — every member here does.
    "admits a member under a key not theirs",
    3,
    after(3, {
      members: [...at(2).members, m(DAVE, "MEMBER", MALLORY.publicKey)],
      authorUserId: BOB.userId,
    }),
    BOB,
    "member_key_mismatch",
  );
  {
    const g = at(0);
    refuseForged(
      "a genesis its author is not in",
      0,
      { ...g, members: [m(BOB, "OWNER")] },
      ALICE,
      "author_not_a_member",
    );
    refuseForged(
      "a genesis that extends something",
      0,
      { ...g, prevStateHash: new Uint8Array(32).fill(1) },
      ALICE,
      "link_does_not_extend_head",
    );
    refuseForged(
      "a genesis naming two members",
      0,
      { ...g, members: [m(ALICE, "OWNER"), m(BOB)] },
      ALICE,
      "genesis_not_owner_alone",
    );
    refuseForged(
      "a genesis whose author is not the owner",
      0,
      { ...g, members: [m(ALICE, "ADMIN")] },
      ALICE,
      "owner_count",
    );
    refuseForged(
      "a genesis carrying a proof",
      0,
      { ...g, proof: VANISH_PROOFS.bob },
      ALICE,
      "genesis_not_owner_alone",
    );
  }
  refuseForged(
    "a state with no owner",
    2,
    after(2, { members: s1.map(x => (x.role === "OWNER" ? { ...x, role: "ADMIN" as const } : x)) }),
    ALICE,
    "owner_count",
  );
  refuseForged(
    "a state with two owners",
    2,
    after(2, {
      members: s1.map(x => (x.userId === BOB.userId ? { ...x, role: "OWNER" as const } : x)),
    }),
    ALICE,
    "owner_count",
  );

  // --- What the roles allow: each class, each rule ---
  refuseForged(
    "a plain member adds someone",
    2,
    after(2, { members: [...s1, m(MALLORY)], authorUserId: CAROL.userId }),
    CAROL,
    "change_not_allowed",
  );
  refuseForged(
    "a newcomer listed as an admin",
    2,
    after(2, { members: [...s1, m(MALLORY, "ADMIN")] }),
    ALICE,
    "change_not_allowed",
  );
  refuseForged(
    "a plain member drops someone else",
    2,
    after(2, { members: s1.filter(x => x.userId !== WIDE.userId), authorUserId: CAROL.userId }),
    CAROL,
    "change_not_allowed",
  );
  refuseForged(
    "a leave that drops another beside its author",
    2,
    after(2, {
      members: s1.filter(x => x.userId !== CAROL.userId && x.userId !== WIDE.userId),
      authorUserId: CAROL.userId,
    }),
    CAROL,
    "change_not_allowed",
  );
  refuseForged(
    "an admin drops the owner",
    3,
    after(3, {
      members: at(2)
        .members.filter(x => x.userId !== ALICE.userId)
        .map(x => (x.userId === BOB.userId ? { ...x, role: "OWNER" as const } : x)),
      authorUserId: BOB.userId,
    }),
    BOB,
    "change_not_allowed",
  );
  refuseForged(
    "an admin drops an admin",
    9,
    after(9, {
      members: at(8).members.filter(x => x.userId !== CAROL.userId),
      authorUserId: BOB.userId,
    }),
    BOB,
    "change_not_allowed",
  );
  refuseForged(
    "an admin moves a role",
    3,
    after(3, {
      members: at(2).members.map(x =>
        x.userId === CAROL.userId ? { ...x, role: "ADMIN" as const } : x,
      ),
      authorUserId: BOB.userId,
    }),
    BOB,
    "change_not_allowed",
  );
  refuseForged(
    "an owner change that keeps the old owner",
    3,
    after(3, {
      members: at(2).members.map(x =>
        x.userId === ALICE.userId
          ? { ...x, role: "ADMIN" as const }
          : x.userId === BOB.userId
            ? { ...x, role: "OWNER" as const }
            : x,
      ),
    }),
    ALICE,
    "change_not_allowed",
  );
  refuseForged(
    "a hand-over crowning a member",
    3,
    after(3, {
      members: at(2)
        .members.filter(x => x.userId !== ALICE.userId)
        .map(x => (x.userId === CAROL.userId ? { ...x, role: "OWNER" as const } : x)),
    }),
    ALICE,
    "change_not_allowed",
  );
  refuseForged(
    "a hand-over that also promotes",
    3,
    after(3, {
      members: at(2)
        .members.filter(x => x.userId !== ALICE.userId)
        .map(x =>
          x.userId === BOB.userId
            ? { ...x, role: "OWNER" as const }
            : x.userId === CAROL.userId
              ? { ...x, role: "ADMIN" as const }
              : x,
        ),
    }),
    ALICE,
    "change_not_allowed",
  );
  const succession = (over: Partial<GroupStateLinkFields>) =>
    after(12, { members: [m(WIDE, "OWNER"), m(ASTRAL)], authorUserId: WIDE.userId, ...over });
  refuseForged("a succession without a proof", 12, succession({}), WIDE, "change_not_allowed");
  refuseForged(
    "a succession on another account's proof",
    12,
    succession({ proof: VANISH_PROOFS.alice }),
    WIDE,
    "change_not_allowed",
  );
  refuseForged(
    "a succession by a plain member",
    12,
    succession({
      members: [m(WIDE, "ADMIN"), m(ASTRAL, "OWNER")],
      authorUserId: ASTRAL.userId,
      proof: VANISH_PROOFS.bob,
    }),
    ASTRAL,
    "change_not_allowed",
  );
  refuseForged(
    "an admin dropping the owner's listing without a proof, keeping its own role",
    12,
    succession({ members: [m(WIDE, "ADMIN"), m(ASTRAL)] }),
    WIDE,
    "owner_count",
  );
  refuseForged(
    "an add together with a drop",
    2,
    after(2, { members: [...s1.filter(x => x.userId !== CAROL.userId), m(MALLORY)] }),
    ALICE,
    "change_not_allowed",
  );
  refuseForged(
    "a rekey that moves a role",
    7,
    after(7, {
      members: at(6).members.map(x =>
        x.userId === WIDE.userId ? { ...x, role: "ADMIN" as const } : x,
      ),
      authorUserId: WIDE.userId,
    }),
    WIDE,
    "change_not_allowed",
  );
  refuseForged(
    "a proof on a link that is no succession",
    2,
    after(2, { members: s1, proof: VANISH_PROOFS.bob }),
    ALICE,
    "change_not_allowed",
  );

  // --- The cipher suite ---
  {
    // Another KNOWN suite than the one the link was signed under: the author's
    // signature covers other bytes. A member refuses it exactly as the gateway.
    const f = { ...at(1), suite: OTHER_SUITE };
    refuse("a suite swapped after signing", 1, wire(f, forge(at(1), ALICE)), "bad_signature");
  }
  const honest1 = wire(at(1), signGroupStateLink(at(1), ALICE).authorSig);
  const reblob = (edit: (blob: Record<string, unknown>) => void) => {
    const blob = JSON.parse(honest1.link_blob) as Record<string, unknown>;
    edit(blob);
    return { ...honest1, link_blob: JSON.stringify(blob) };
  };
  {
    // Named as the suite's own fact by the gateway; a member's reader throws the
    // same fact as its own error (`UnsupportedSuiteError` / `MissingSuiteError`,
    // held in suite-binding.test.ts), so no verdict is asked of it here.
    refuse(
      "a link that names no suite",
      1,
      reblob(b => delete b.suite),
      "no_suite",
      false,
    );
    refuse(
      "a link whose suite is text",
      1,
      reblob(b => (b.suite = "1")),
      "no_suite",
      false,
    );
    refuse(
      "a link under a suite nobody knows",
      1,
      reblob(b => (b.suite = 9)),
      "unsupported_suite",
      false,
    );
  }

  // --- Blobs a member's parser throws on (no verdict to ask), named by the gateway ---
  refuse(
    // What an older build writes: members without roles, no proof key.
    "a link without roles",
    1,
    reblob(b => {
      delete b.proof;
      b.members = (b.members as Array<Record<string, unknown>>).map(
        ({ role: _r, ...rest }) => rest,
      );
    }),
    "link_without_roles",
    false,
  );
  refuse(
    "a member without a role",
    1,
    reblob(b => {
      const ms = b.members as Array<Record<string, unknown>>;
      delete ms[1].role;
    }),
    "link_without_roles",
    false,
  );
  refuse(
    "a role nobody knows",
    1,
    reblob(b => ((b.members as Array<Record<string, unknown>>)[1].role = "MODERATOR")),
    "link_unreadable",
    false,
  );

  // --- Where the gateway is stricter than a member, and why ---
  {
    // A member with no published key: a member who holds no key for them takes
    // the chain's record — the client accepts. An honest client never writes
    // one (it cannot sign for a member whose key it cannot fetch), and the
    // gateway, which serves every key there is, knows there is none.
    const f = after(2, { members: [...s1, m(GHOST)] });
    refuse(
      "admits an account with no key",
      2,
      wire(f, forge(f, ALICE)),
      "member_has_no_account_key",
      false,
    );
  }
  {
    // The request names another author or time than the blob: nothing a member
    // reads (a member reads the blob), but the gateway files the link under the
    // request's author and time.
    refuse(
      "another caller sends it",
      1,
      { ...honest1, caller_user_id: BOB.userId },
      "link_not_this_request",
      false,
    );
    // Filed under another group than the blob names: a member reading that group
    // refuses it too, as the gateway refuses to file it.
    refuse(
      "filed under another group",
      1,
      { ...honest1, conversation_id: "g-other" },
      "link_not_this_request",
      true,
    );
    refuse(
      "another time than the blob's",
      1,
      { ...honest1, created_at: T(57) },
      "link_not_this_request",
      false,
    );
    refuse("not JSON", 1, { ...honest1, link_blob: "{not json" }, "link_unreadable", false);
    refuse(
      "a signature of the wrong length",
      1,
      { ...honest1, author_sig: toBase64(new Uint8Array(63)) },
      "link_unreadable",
      false,
    );
    refuse(
      "an unknown key in the blob",
      1,
      reblob(b => (b.kind = "x")),
      "link_unreadable",
      false,
    );
  }

  return {
    published: Object.fromEntries(PUBLISHED.map(a => [a.userId, toBase64(a.publicKey)])),
    vanish_proofs: Object.fromEntries(
      Object.entries(VANISH_PROOFS).map(([id, p]) => [id, toBase64(p)]),
    ),
    links,
    refused,
  };
}

function readLink(c: WireCandidate): SignedGroupStateLink {
  return parseGroupStateLinkBlob(c.link_blob, c.author_sig);
}

describe("group state vectors", () => {
  const built = build();

  if (process.env.WRITE_GROUP_STATE_VECTORS === "1") {
    fs.writeFileSync(FILE, JSON.stringify(built, null, 2) + "\n");
  }

  const committed = JSON.parse(fs.readFileSync(FILE, "utf8")) as Vectors;
  const accountKeyFor = (id: string) =>
    committed.published[id] ? fromBase64(committed.published[id]) : null;
  // The device's check, standing in for `makeVanishProofCheck`: the proof is the
  // owner's, judged under the key the chain records for the owner.
  const vanishProofHolds = (proof: Uint8Array, userId: string, key: Uint8Array) => {
    const held = committed.vanish_proofs[userId];
    const published = accountKeyFor(userId);
    return (
      !!held &&
      !!published &&
      constantTimeEqual(fromBase64(held), proof) &&
      constantTimeEqual(published, key)
    );
  };

  it("are the vectors this file builds — the committed file has not drifted", () => {
    expect(committed).toEqual(built);
  });

  it("make an honest chain every member accepts, through each of the seven changes", () => {
    const links = committed.links.map(readLink);
    expect(verifyGroupStateChain(CONV, links, accountKeyFor, { vanishProofHolds }).kind).toBe(
      "verified",
    );
    expect(new Set(committed.links.map(l => l.change))).toEqual(
      new Set([
        "genesis",
        "rekey",
        "add",
        "leave",
        "removal",
        "role-change",
        "hand-over",
        "succession",
      ]),
    );
  });

  it("refuse the succession on a device that cannot judge the proof", () => {
    // MUTATION: a succession accepted without the check — the server alone could crown an admin.
    const links = committed.links.map(readLink);
    const verdict = verifyGroupStateChain(CONV, links, accountKeyFor);
    expect(verdict).toMatchObject({ kind: "change-not-allowed", atSeq: links.length - 1 });
  });

  it("order members by UTF-16 code unit, which differs from UTF-8 for these two", () => {
    const ids = [WIDE.userId, ASTRAL.userId];
    expect([...ids].sort()).toEqual([ASTRAL.userId, WIDE.userId]);
    expect(Buffer.compare(Buffer.from(WIDE.userId), Buffer.from(ASTRAL.userId))).toBeLessThan(0);
  });

  it("sign the role: two links differing only in a role hash apart", () => {
    // MUTATION: the role left out of the signed bytes — a promotion and a rekey are one link.
    const f = honestChain()[6][0];
    const promoted = {
      ...f,
      members: f.members.map(x =>
        x.userId === WIDE.userId ? { ...x, role: "ADMIN" as const } : x,
      ),
    };
    expect(toHex(groupStateHash(promoted))).not.toBe(toHex(groupStateHash(f)));
    const proved = { ...f, proof: new Uint8Array(0) };
    expect(toHex(canonicalGroupStateLink(proved))).not.toBe(toHex(canonicalGroupStateLink(f)));
  });

  it("refuse a blob without roles at the parser", () => {
    // MUTATION: a missing role read as MEMBER — an older build's link misread, not named.
    for (const name of ["a link without roles", "a member without a role", "a role nobody knows"]) {
      const r = committed.refused.find(x => x.name === name)!;
      expect(() => readLink(r.candidate)).toThrow(/role/);
    }
  });

  it.each(committed.refused.filter(r => r.client_refuses).map(r => [r.name, r] as const))(
    "%s: refused by a member too",
    (_name, r) => {
      const prefix = committed.links.slice(0, r.prefix).map(readLink);
      // Read as the group the candidate is filed under: for every case but one, the
      // group its blob names.
      const verdict = verifyGroupStateChain(
        r.candidate.conversation_id,
        [...prefix, readLink(r.candidate)],
        accountKeyFor,
        { vanishProofHolds },
      );
      expect(verdict.kind).not.toBe("verified");
      // The rules refuse for the same reason on both sides, never by accident of another check.
      const kindOf: Record<string, string> = {
        change_not_allowed: "change-not-allowed",
        owner_count: "malformed",
        genesis_not_owner_alone: "malformed",
        // Only the case a member refuses carries it: the link filed under another group.
        link_not_this_request: "wrong-group",
      };
      if (kindOf[r.reason]) expect(verdict.kind).toBe(kindOf[r.reason]);
    },
  );

  it("refuse nothing an honest chain holds", () => {
    // Each honest link judged on its own prefix is accepted (the Go side checks
    // the same); and no refused case is an honest link in disguise.
    const honest = new Set(committed.links.map(l => l.link_blob + l.author_sig));
    for (const r of committed.refused.filter(x => x.reason !== "link_not_this_request")) {
      expect(honest.has(r.candidate.link_blob + r.candidate.author_sig)).toBe(false);
    }
  });
});
