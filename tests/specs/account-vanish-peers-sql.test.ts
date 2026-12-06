/**
 * Who a vanish tells — account-vanish's peer audience, EXECUTED.
 *
 * The statements `serverless/account-vanish` commits that decide it — the
 * owed `account.purged` for each peer, then the ones that end a member's rows
 * — are written, in the commit's order, to
 * tests/vectors/account-vanish-peers-ops.json by its Go test, which fails when
 * the code stops producing them. They run here, in that order, against a real
 * SQLite with db/schema.server.sql.
 *
 * The rule: a peer related to the vanishing account by a group is owed the
 * purge, once; a stranger is owed nothing. No peer is
 * found through a DM or a person's block — the server holds neither: the
 * vanishing device tells its contacts by deposit, and a contact that missed it
 * reads ACCOUNT_VANISHED on its door.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
interface Op {
  sql: string;
  args: unknown[];
}
const OPS = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "account-vanish-peers-ops.json"), "utf8"),
) as Op[];
/** The account that vanishes, as the vector names it. */
const V = "user-1";

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

function user(id: string): void {
  db.prepare(
    `INSERT INTO users (user_id, username_tag, is_active, created_at, updated_at)
     VALUES (?, ?, 1, 't', 't')`,
  ).run(id, id.toLowerCase());
}
function member(conv: string, who: string, left = false): void {
  db.prepare(
    `INSERT OR IGNORE INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
     VALUES (?, 'GROUP', 'x', 't', 't')`,
  ).run(conv);
  db.prepare(
    `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at, left_at)
     VALUES (?, ?, ?, 'ACCEPTED', 't', ?)`,
  ).run(`${conv}:${who}`, conv, who, left ? "t" : null);
}
/** The vanish's statements, in the commit's order, as the host runs them. */
function vanish(ops: Op[] = OPS): void {
  // The write's record: the owed copies are written only where it applied.
  const key = ops[0].args[0] as string;
  db.prepare(
    `INSERT INTO idempotency_log (key, op, request_digest, applied, server_seq, answer, created_at)
     VALUES (?, 'account.vanish', 'd', 1, 1, '{}', 0)`,
  ).run(key);
  for (const op of ops) db.prepare(op.sql).run(...(op.args as never[]));
  db.prepare(
    `UPDATE users SET deleted_at = '2026-10-20T00:00:00.000Z', is_active = 0 WHERE user_id = ?`,
  ).run(V);
}
const owedTopics = () =>
  (
    db
      .prepare(`SELECT topic FROM fanout_owed WHERE event_type = 'account.purged' ORDER BY topic`)
      .all() as Array<{ topic: string }>
  ).map(r => r.topic);
const feed = (id: string) => `user/${id}/feed`;

describe("the peers a vanish tells", () => {
  beforeEach(() => {
    for (const id of [V, "MATE", "OTHER"]) user(id);
  });

  it("owes the notice to a group peer, and not to one who left it", () => {
    member("g-1", V);
    member("g-1", "MATE");
    member("g-1", "GONE", true);
    user("GONE");
    vanish();
    // MUTATION: dropping the participant term loses MATE; dropping `left_at IS NULL` adds GONE.
    expect(owedTopics()).toEqual([feed("MATE")]);
  });

  it("owes nothing to a stranger, or the account itself", () => {
    user("STRANGER");
    member("g-9", "STRANGER");
    member("g-9", "MATE");
    vanish();
    // MUTATION: an audience not bound to the account tells STRANGER and MATE.
    expect(owedTopics()).toEqual([]);
  });

  it("owes a peer related in several ways once", () => {
    member("g-1", V);
    member("g-1", "MATE");
    member("g-2", V);
    member("g-2", "MATE");
    vanish();
    // PRIMARY KEY (change_key, part, topic): a second row for the feed would fail the commit.
    expect(owedTopics()).toEqual([feed("MATE")]);
    expect(
      db.prepare(`SELECT COUNT(*) AS n FROM fanout_owed WHERE topic = ?`).get(feed("MATE")),
    ).toEqual({ n: 1 });
  });

  it("owes it as the commit appends it: one account.purged event naming the account", () => {
    member("g-1", V);
    member("g-1", "MATE");
    vanish();
    const row = db
      .prepare(`SELECT part, kind, event_type, data, ids FROM fanout_owed WHERE topic = ?`)
      .get(feed("MATE")) as {
      part: string;
      kind: string;
      event_type: string;
      data: string;
      ids: string;
    };
    expect({ part: row.part, kind: row.kind, event_type: row.event_type }).toEqual({
      part: "",
      kind: "event",
      event_type: "account.purged",
    });
    expect(JSON.parse(row.data)).toMatchObject({ user_id: V });
    expect(JSON.parse(row.ids)).toEqual({ user_id: V });
  });

  it("names no table that left the server (a person's block, a friend code)", () => {
    // MUTATION: the block term or the friend-code delete restored — the commit
    // fails on a dropped table.
    for (const op of OPS) expect(op.sql).not.toMatch(/user_blocks|friend_invitations/);
  });
});

/**
 * A join request is no membership: someone
 * who only asked to join a group is not a member and learns nothing of it, and
 * its members learn nothing of the requester. Before, the vanish matched every
 * row of the account — a request, open or long closed, included — so every
 * member of a group it had only asked to join was told its id by the purge; and
 * the members it told included other people's open requests.
 */
describe("a vanish and the join requests on either side", () => {
  /** A request row: the requester's own (`requested_by`), never admitted. */
  function request(
    conv: string,
    who: string,
    status: "PENDING" | "DECLINED" = "PENDING",
    left = false,
    everMember = 0,
  ): void {
    db.prepare(
      `INSERT OR IGNORE INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
       VALUES (?, 'GROUP', 'x', 't', 't')`,
    ).run(conv);
    db.prepare(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at,
                                              left_at, requested_by, server_seq, ever_member)
       VALUES (?, ?, ?, ?, 't', ?, ?, 4, ?)`,
    ).run(`${conv}:${who}`, conv, who, status, left ? "t" : null, who, everMember);
  }
  function admin(conv: string, who: string): void {
    member(conv, who);
    db.prepare(
      `UPDATE conversation_participants SET role = 'ADMIN' WHERE conversation_id = ? AND user_id = ?`,
    ).run(conv, who);
  }
  const closes = () =>
    (
      db
        .prepare(
          `SELECT topic, part, data, ids FROM fanout_owed WHERE event_type = 'join-request.closed' ORDER BY topic`,
        )
        .all() as Array<{ topic: string; part: string; data: string; ids: string }>
    ).map(r => ({ topic: r.topic, data: JSON.parse(r.data), ids: JSON.parse(r.ids) }));
  const row = (conv: string, who: string) =>
    db
      .prepare(
        `SELECT acceptance_status, left_at, server_seq FROM conversation_participants
         WHERE conversation_id = ? AND user_id = ?`,
      )
      .get(conv, who);
  const seq = (topic: string) =>
    (
      db.prepare(`SELECT next_seq FROM event_seq WHERE topic = ?`).get(topic) as
        | { next_seq: number }
        | undefined
    )?.next_seq;

  beforeEach(() => {
    for (const id of [V, "OWNER", "ADM", "MATE", "OTHER_REQ"]) user(id);
  });

  it("tells no member of a group the account only asked to join, open, declined or withdrawn", () => {
    member("g-open", "MATE");
    request("g-open", V);
    member("g-declined", "OWNER");
    request("g-declined", V, "DECLINED", true);
    member("g-withdrawn", "ADM");
    request("g-withdrawn", V, "PENDING", true);
    vanish();
    // MUTATION: the account's side read with no request condition — MATE, OWNER
    // and ADM learn the id of someone who only asked to join their group.
    expect(owedTopics()).toEqual([]);
  });

  it("still tells the members of a group the account was once a member of and asked to rejoin", () => {
    member("g-1", "MATE");
    // A former member who re-requested: ever_member keeps that it was one.
    request("g-1", V, "PENDING", false, 1);
    vanish();
    // MUTATION: `p1.ever_member = 1` dropped — members who knew the account are
    // never told to erase it.
    expect(owedTopics()).toEqual([feed("MATE")]);
  });

  it("tells a member of the account's group, never another person's open request there", () => {
    member("g-1", V);
    member("g-1", "MATE");
    request("g-1", "OTHER_REQ");
    vanish();
    // MUTATION: the peer side `left_at IS NULL` alone — a requester learns the id
    // of a member who vanished.
    expect(owedTopics()).toEqual([feed("MATE")]);
  });

  it("closes its open request on the group's admins' topic, as a withdrawal, at the group's seq", () => {
    admin("g-open", "ADM");
    request("g-open", V);
    db.prepare(`INSERT INTO event_seq (topic, next_seq) VALUES ('conversation/g-open', 9)`).run();
    vanish();
    // The group's seq moved for the close, and the row is stamped with it: the
    // request's axis, above the seq it was opened at.
    // MUTATION: the row's server_seq left as it was — every admin's device
    // refuses the close as no newer than the request (upsertFromSync's seq rule).
    expect(seq("conversation/g-open")).toBe(10);
    expect(row("g-open", V)).toEqual({
      acceptance_status: "PENDING",
      left_at: "2026-09-16T10:00:00.000Z",
      server_seq: 10,
    });
    // MUTATION: the close not owed — the request stays in the admins' inbox for
    // good, now that no purge reaches them.
    expect(closes()).toEqual([
      {
        topic: "group/g-open/admins",
        data: expect.objectContaining({
          conversation_id: "g-open",
          user_id: V,
          requested_by: V,
          acceptance_status: "PENDING",
          left_at: "2026-09-16T10:00:00.000Z",
          server_seq: 10,
        }),
        ids: { conversation_id: "g-open", user_id: V },
      },
    ]);
    // Nothing on the group's own topic: no member hears of it.
    expect(
      db.prepare(`SELECT COUNT(*) AS n FROM fanout_owed WHERE topic LIKE 'conversation/%'`).get(),
    ).toEqual({ n: 0 });
    expect(owedTopics()).toEqual([]);
    // The marks do not outlive the commit.
    expect(db.prepare(`SELECT COUNT(*) AS n FROM commit_marks`).get()).toEqual({ n: 0 });
  });

  it("closes only open requests: a closed one, a membership and another person's request are not touched", () => {
    request("g-declined", V, "DECLINED", true);
    request("g-withdrawn", V, "PENDING", true);
    member("g-member", V);
    member("g-member", "MATE");
    request("g-other", "OTHER_REQ");
    vanish();
    // MUTATION: the marks without `left_at IS NULL` — a request closed long ago
    // closed again on the admins' topic, its seq moved.
    expect(closes()).toEqual([]);
    for (const c of ["g-declined", "g-withdrawn", "g-member", "g-other"])
      expect(seq(`conversation/${c}`)).toBeUndefined();
    // A member's row ends as it always did, its seq untouched.
    expect(row("g-member", V)).toEqual({
      acceptance_status: "ACCEPTED",
      left_at: "2026-09-16T10:00:00.000Z",
      server_seq: null,
    });
    expect(row("g-other", "OTHER_REQ")).toEqual({
      acceptance_status: "PENDING",
      left_at: null,
      server_seq: 4,
    });
    expect(owedTopics()).toEqual([feed("MATE")]);
  });

  it("closes every open request of the account, each on its own group's admins' topic", () => {
    request("g-a", V);
    request("g-b", V);
    db.exec(
      `INSERT INTO event_seq (topic, next_seq) VALUES ('conversation/g-a', 4), ('conversation/g-b', 7)`,
    );
    vanish();
    expect(closes().map(c => [c.topic, c.data.server_seq])).toEqual([
      ["group/g-a/admins", 5],
      ["group/g-b/admins", 8],
    ]);
  });
});

// A block is one row per pair, and the memory of who decided it last is one
// decision row per pair. A vanish erases the memory, with the budget the account spent on blocks.
// (A person's block is the account's sealed record; group and calls blocks remain.)
describe("a vanish erases the blocks' memory", () => {
  const decision = (owner: string, kind: string, entity: string) =>
    db
      .prepare(
        `INSERT INTO state_decisions (topic, kind, entity, field, user_id, device, server_seq)
         VALUES (?, ?, ?, '', ?, 'dev', 1)`,
      )
      .run(`user/${owner}/blocks`, kind, entity, owner);
  beforeEach(() => {
    for (const id of [V, "BLOCKED", "BLOCKER"]) user(id);
  });

  it("ends the decisions the account made, and those that name it as the target", () => {
    decision(V, "block-call", "BLOCKED");
    decision("BLOCKER", "block-call", V);
    decision("BLOCKER", "block-call", "BLOCKED"); // another pair of the same owner: stays
    vanish();
    // MUTATION: only the account's own decisions erased — the owner's memory of a pair with an
    // account that is gone stays on their topic for ever.
    expect(
      db.prepare(`SELECT user_id, kind, entity FROM state_decisions ORDER BY 1, 2, 3`).all(),
    ).toEqual([{ user_id: "BLOCKER", kind: "block-call", entity: "BLOCKED" }]);
  });

  it("ends every relay budget the account spent: Helius, Alchemy, Esplora", () => {
    for (const p of ["solana-relay", "relay-alchemy", "relay-esplora"]) {
      for (const key of [`${p}:${V}`, `${p}:OTHER`]) {
        db.prepare(`INSERT INTO user_lookups (caller_user_id, looked_up_at) VALUES (?, 1)`).run(
          key,
        );
      }
    }
    vanish();
    // MUTATION: only the Helius key in the vanish — the Alchemy and Esplora rows of an account
    // that is gone stay.
    expect(
      db.prepare(`SELECT caller_user_id FROM user_lookups ORDER BY caller_user_id`).all(),
    ).toEqual([
      { caller_user_id: "relay-alchemy:OTHER" },
      { caller_user_id: "relay-esplora:OTHER" },
      { caller_user_id: "solana-relay:OTHER" },
    ]);
  });

  it("ends the block budget the account spent", () => {
    for (const key of [`block:${V}`, `block:BLOCKER`]) {
      db.prepare(`INSERT INTO user_lookups (caller_user_id, looked_up_at) VALUES (?, 1)`).run(key);
    }
    vanish();
    // MUTATION: the key left out of the vanish — rows of an account that is gone.
    expect(db.prepare(`SELECT caller_user_id FROM user_lookups`).all()).toEqual([
      { caller_user_id: "block:BLOCKER" },
    ]);
  });
});
