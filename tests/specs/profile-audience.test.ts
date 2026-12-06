/**
 * The AUDIENCE TABLE, row by row, on real SQLite.
 *
 * Which tier of the owner's profile an account is given is decided from rows the
 * device already holds. Each test is one row of the table (or one of the
 * attacks it answers), named with it.
 */
import { PROFILE_TIER_CARD, PROFILE_TIER_FULL } from "@/data/crypto/v2/profileKeys";
import { answersWant, eligibleUnasked } from "@/infrastructure/profile/ProfileDistribution";
import {
  foldAudience,
  readAudience,
  type AudienceFact,
} from "@/infrastructure/profile/profileAudience";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

let db: TestDb;
beforeEach(() => {
  db = makeTestDb();
});
afterEach(() => db.close());

let n = 0;
function conversation(
  id: string,
  type: "DIRECT" | "GROUP" | "CHANNEL",
  createdBy: string,
  over: { isPublic?: boolean; cryptoModel?: string; deleted?: boolean; status?: string } = {},
): void {
  db.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at,
                                  is_public, crypto_model, deleted_at, status)
       VALUES (?, ?, ?, 't', 't', ?, ?, ?, ?)`,
    )
    .run(
      id,
      type,
      createdBy,
      over.isPublic ? 1 : 0,
      over.cryptoModel ?? "sender-keys",
      over.deleted ? "t" : null,
      over.status ?? "ACTIVE",
    );
}
function member(
  conv: string,
  user: string,
  status: string | null = "ACCEPTED",
  over: { left?: boolean } = {},
): void {
  db.raw
    .prepare(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at, left_at)
       VALUES (?, ?, ?, ?, 't', ?)`,
    )
    .run(`p${++n}`, conv, user, status, over.left ? "t" : null);
}
function block(blocker: string, blocked: string): void {
  db.raw
    .prepare(
      `INSERT INTO user_blocks (blocker_user_id, blocked_user_id, blocked_at) VALUES (?, ?, 't')`,
    )
    .run(blocker, blocked);
}
const tierOf = async (other = "x") => (await readAudience(db, "me")).get(other)?.tier ?? null;

describe("the audience table", () => {
  it("an accepted, current DM with no block: full, and the account is where presence already travels", async () => {
    conversation("d", "DIRECT", "me");
    member("d", "me");
    member("d", "x");
    const entry = (await readAudience(db, "me")).get("x");
    expect(entry?.tier).toBe(PROFILE_TIER_FULL);
    expect(entry?.acceptedDirect).toBe(true);
  });

  it("a co-member of a private group: full", async () => {
    conversation("g", "GROUP", "me");
    member("g", "me");
    member("g", "x");
    expect(await tierOf()).toBe(PROFILE_TIER_FULL);
  });

  it("a co-member of a public group only: card, and a room of an archive group the same", async () => {
    conversation("g", "GROUP", "me", { isPublic: true, cryptoModel: "archive" });
    member("g", "me");
    member("g", "x");
    expect(await tierOf()).toBe(PROFILE_TIER_CARD);
    conversation("r", "CHANNEL", "me", { cryptoModel: "archive" });
    member("r", "me");
    member("r", "y");
    expect(await tierOf("y")).toBe(PROFILE_TIER_CARD);
  });

  it("the account the owner ASKED: full, so the request shows who is asking; it is not 'presence'", async () => {
    conversation("d", "DIRECT", "me");
    member("d", "me");
    member("d", "x", "PENDING");
    const entry = (await readAudience(db, "me")).get("x");
    expect(entry?.tier).toBe(PROFILE_TIER_FULL);
    expect(entry?.askedByOwner).toBe(true);
    expect(entry?.acceptedDirect).toBe(false);
  });

  it("an account that asked the owner (the owner's own row is PENDING): none until the owner accepts", async () => {
    conversation("d", "DIRECT", "x");
    member("d", "x");
    member("d", "me", "PENDING");
    expect(await tierOf()).toBeNull();
    // Accepting is the owner's act, and only then does it get anything.
    db.raw
      .prepare(
        `UPDATE conversation_participants SET acceptance_status = 'ACCEPTED' WHERE user_id = 'me'`,
      )
      .run();
    expect(await tierOf()).toBe(PROFILE_TIER_FULL);
  });

  it("a pending invitee, and a join requester, get nothing", async () => {
    conversation("g", "GROUP", "me");
    member("g", "me");
    member("g", "invitee", "PENDING");
    member("g", "requester", "PENDING");
    expect(await tierOf("invitee")).toBeNull();
    expect(await tierOf("requester")).toBeNull();
  });

  it("the owner as a pending invitee holds nothing to give: the group gives nothing", async () => {
    conversation("g", "GROUP", "x");
    member("g", "x");
    member("g", "me", "PENDING");
    expect(await tierOf()).toBeNull();
  });

  it("a block removes the DM and caps a shared group at card, from either side", async () => {
    conversation("d", "DIRECT", "me");
    member("d", "me");
    member("d", "x");
    block("me", "x");
    expect(await tierOf()).toBeNull();
    conversation("g", "GROUP", "me");
    member("g", "me");
    member("g", "x");
    expect(await tierOf()).toBe(PROFILE_TIER_CARD);
    const entry = (await readAudience(db, "me")).get("x");
    expect(entry?.blocked).toBe(true);
    expect(entry?.acceptedDirect).toBe(false);
  });

  it("an account that blocked the owner is treated the same", async () => {
    conversation("g", "GROUP", "me");
    member("g", "me");
    member("g", "x");
    block("x", "me");
    expect(await tierOf()).toBe(PROFILE_TIER_CARD);
  });

  it("a departed member, a left owner and a closed conversation give nothing", async () => {
    conversation("g1", "GROUP", "me");
    member("g1", "me");
    member("g1", "gone", "ACCEPTED", { left: true });
    conversation("g2", "GROUP", "x");
    member("g2", "me", "ACCEPTED", { left: true });
    member("g2", "leftbehind");
    conversation("g3", "GROUP", "me", { deleted: true });
    member("g3", "me");
    member("g3", "ghost");
    conversation("g4", "GROUP", "me", { status: "ARCHIVED" });
    member("g4", "me");
    member("g4", "archived");
    for (const u of ["gone", "leftbehind", "ghost", "archived"]) expect(await tierOf(u)).toBeNull();
  });

  it("the highest relation wins: a DM and a public group together are full", async () => {
    conversation("g", "GROUP", "me", { isPublic: true });
    member("g", "me");
    member("g", "x");
    expect(await tierOf()).toBe(PROFILE_TIER_CARD);
    conversation("d", "DIRECT", "me");
    member("d", "me");
    member("d", "x");
    expect(await tierOf()).toBe(PROFILE_TIER_FULL);
  });

  it("a stranger is absent, never 'card' or 'none' as an entry; `only` narrows the read", async () => {
    conversation("g", "GROUP", "me");
    member("g", "me");
    member("g", "x");
    member("g", "y");
    const all = await readAudience(db, "me");
    expect([...all.keys()].sort()).toEqual(["x", "y"]);
    expect(all.has("stranger")).toBe(false);
    expect([...(await readAudience(db, "me", ["y"])).keys()]).toEqual(["y"]);
  });
});

describe("foldAudience is pure", () => {
  const fact = (over: Partial<AudienceFact>): AudienceFact => ({
    conversationId: "c",
    conversationType: "GROUP",
    isPublic: false,
    createdBy: "me",
    mine: { status: "ACCEPTED", left: false },
    theirs: { status: "ACCEPTED", left: false },
    ...over,
  });

  it("legacy NULL acceptance counts as accepted, as the server's key access does", () => {
    expect(
      foldAudience(
        "x",
        [fact({ mine: { status: null, left: false }, theirs: { status: null, left: false } })],
        false,
      )?.tier,
    ).toBe(PROFILE_TIER_FULL);
  });

  it("no facts, no entry", () => {
    expect(foldAudience("x", [], false)).toBeNull();
  });
});

describe("the presence rule: what may go by itself", () => {
  const entry = (over: object) => ({
    userId: "x",
    tier: PROFILE_TIER_FULL as 1,
    acceptedDirect: false,
    askedByOwner: false,
    coMember: false,
    blocked: false,
    ...over,
  });
  it("an accepted DM goes automatically unless the owner is incognito", () => {
    expect(eligibleUnasked(entry({ acceptedDirect: true }), false)).toBe(true);
    expect(eligibleUnasked(entry({ acceptedDirect: true }), true)).toBe(false);
  });
  it("an account the owner asked goes automatically: the request was the act", () => {
    expect(eligibleUnasked(entry({ askedByOwner: true }), true)).toBe(true);
  });
  it("a group's co-member is never mailed unasked: it waits for the owner's act there", () => {
    expect(eligibleUnasked(entry({ coMember: true }), false)).toBe(false);
  });
  it("a co-member's WANT is answered at once, but not while incognito or with a block", () => {
    // MUTATION: the co-member left out (the 'Waiting for their profile' once seen).
    expect(answersWant(entry({ coMember: true }), false)).toBe(true);
    expect(answersWant(entry({ coMember: true }), true)).toBe(false);
    expect(answersWant(entry({ coMember: true, blocked: true }), false)).toBe(false);
    expect(answersWant(entry({}), false)).toBe(false);
    expect(answersWant(entry({ acceptedDirect: true }), false)).toBe(true);
  });
});
