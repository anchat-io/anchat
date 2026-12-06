/**
 * group.ban's and group.unban's commits, EXECUTED.
 *
 * The exact statements serverless/group-ban and serverless/group-unban commit —
 * written to tests/vectors/group-ban-ops.json and group-unban-ops.json by their
 * vectors_test.go, which fail when the code stops producing them — run against a
 * real SQLite with db/schema.server.sql. What each case holds is the rule:
 *
 *  - a ban is ONE row per (group, person), set with the seq it is announced at;
 *  - a member is removed in the same commit as participant-remove removes one
 *    (the row, the room rows, the copies); a pending join request is closed
 *    DECLINED as join-request-reject closes it; a person who is in neither is
 *    only banned, and no departure is announced for them;
 *  - the ban is told on the group's ADMINS' topic alone, and so is the decline of
 *    a pending request (a request is admins-only data); the banned
 *    person's own feed hears only the removal, and a requester only the decline;
 *  - the ban and the unban are one value: taken only from a device that knew the
 *    last word on the person, refused `stale_write` and nothing else
 *    written otherwise; the commit asks again who may ban whom.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");

interface Op {
  kind: "exec" | "query";
  sql: string;
  args?: unknown[];
}
const vectorsOf = (file: string) =>
  Object.fromEntries(
    (
      JSON.parse(readFileSync(join(ROOT, "tests", "vectors", file), "utf8")) as {
        name: string;
        ops: Op[];
      }[]
    ).map(v => [v.name, v.ops]),
  );
const BAN = vectorsOf("group-ban-ops.json");
const UNBAN = vectorsOf("group-unban-ops.json");

let db: DatabaseSync;
type Rows = Record<string, unknown>[];

/** One commit, as the host runs it: every statement in one transaction, rolled
 *  back whole when one fails. */
function run(ops: Op[]): { failedAt: number; constraint: boolean } | null {
  db.exec("BEGIN");
  for (const [i, op] of ops.entries()) {
    try {
      const st = db.prepare(op.sql);
      const args = (op.args ?? []) as never[];
      if (op.kind === "query") st.all(...args);
      else st.run(...args);
    } catch (e) {
      db.exec("ROLLBACK");
      return { failedAt: i, constraint: /constraint failed/.test(String(e)) };
    }
  }
  db.exec("COMMIT");
  return null;
}
const committed = (ops: Op[]) => {
  const r = run(ops);
  if (r) throw new Error(`statement ${r.failedAt} failed: ${ops[r.failedAt].sql}`);
};
const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...(args as never[])) as Rows;
const one = (sql: string, ...args: unknown[]) => all(sql, ...args)[0];
const json = (v: unknown) => JSON.parse(String(v)) as Record<string, unknown>;
const record = (n = 0) => json(all(`SELECT answer FROM idempotency_log ORDER BY rowid`)[n]?.answer);
const applied = (n = 0) =>
  Number(all(`SELECT applied FROM idempotency_log ORDER BY rowid`)[n]?.applied);
/** [topic, type] of every event appended off the group's own topic. */
const copies = () =>
  all(
    `SELECT topic, type FROM events WHERE topic != 'conversation/g1' AND topic != ? ORDER BY topic, type`,
    ADMINS,
  ).map(r => [r.topic, r.type]);
const bans = () =>
  all(`SELECT conversation_id, user_id, banned_by, banned_at, server_seq FROM group_bans`);
const row = (user: string) =>
  one(
    `SELECT role, acceptance_status, left_at, server_seq FROM conversation_participants
      WHERE conversation_id = 'g1' AND user_id = ?`,
    user,
  );

const CLOCK = 1792742400000;
/** The group's admins' topic: where the ban list lives, readable by its owner and admins alone. */
const ADMINS = "group/g1/admins";

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
           VALUES ('g1', 'GROUP', 'owner', 't', 't'), ('r1', 'CHANNEL', 'owner', 't', 't');
           INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
           VALUES ('room-1', 'r1', 'g1', 'room', 'owner', 't');
           INSERT INTO conversation_participants
             (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, invited_by, requested_by, left_at)
           VALUES ('g1:owner', 'g1', 'owner', 'OWNER', 't', 'ACCEPTED', NULL, NULL, NULL),
                  ('g1:admin-1', 'g1', 'admin-1', 'ADMIN', 't', 'ACCEPTED', NULL, NULL, NULL),
                  ('g1:admin-2', 'g1', 'admin-2', 'ADMIN', 't', 'ACCEPTED', NULL, NULL, NULL),
                  ('g1:user-2', 'g1', 'user-2', 'MEMBER', 't', 'ACCEPTED', NULL, NULL, NULL),
                  ('g1:user-3', 'g1', 'user-3', 'MEMBER', 't', 'ACCEPTED', NULL, NULL, NULL),
                  ('g1:invitee', 'g1', 'invitee', 'MEMBER', 't', 'PENDING', 'owner', NULL, NULL),
                  ('g1:asker', 'g1', 'asker', 'MEMBER', 't', 'PENDING', NULL, 'asker', NULL),
                  ('r1:user-2', 'r1', 'user-2', 'MEMBER', 't', 'ACCEPTED', NULL, NULL, NULL),
                  ('r1:user-3', 'r1', 'user-3', 'MEMBER', 't', 'ACCEPTED', NULL, NULL, NULL);`);
});
afterEach(() => db.close());

describe("group.ban of a member", () => {
  test("writes the ban at its seq and removes the member in the same commit, as participant-remove does", () => {
    committed(BAN["admin-1 bans user-2"]);

    expect(bans()).toEqual([
      {
        conversation_id: "g1",
        user_id: "user-2",
        banned_by: "admin-1",
        banned_at: CLOCK,
        server_seq: 1,
      },
    ]);
    expect(row("user-2")).toMatchObject({ acceptance_status: "ACCEPTED", server_seq: 1 });
    expect(row("user-2")?.left_at).toBe("2026-11-05T10:00:00.000Z");
    // The group's room follows the group (rooms.go): left too, on the room's axis.
    expect(
      one(
        `SELECT left_at FROM conversation_participants WHERE conversation_id = 'r1' AND user_id = 'user-2'`,
      )?.left_at,
    ).toBe("2026-11-05T10:00:00.000Z");
    expect(
      one(
        `SELECT left_at FROM conversation_participants WHERE conversation_id = 'r1' AND user_id = 'user-3'`,
      )?.left_at,
    ).toBeNull();
    expect(applied()).toBe(1);
  });

  test("the ban is told on the admins' topic ONLY; the conversation's topic carries the ordinary removal", () => {
    committed(BAN["admin-1 bans user-2"]);

    // MUTATION: the ban event on the conversation's topic — every member's device receives it.
    expect(all(`SELECT seq, type FROM events WHERE topic = ?`, ADMINS)).toEqual([
      { seq: 1, type: "group.ban_set" },
    ]);
    expect(
      all(`SELECT seq, type FROM events WHERE topic = 'conversation/g1'`).map(e => e.type),
    ).toEqual(["participant.removed"]);
    expect(
      all(`SELECT type FROM events WHERE type LIKE 'group.ban%' AND topic != ?`, ADMINS),
    ).toEqual([]);
    const removed = json(one(`SELECT data FROM events WHERE topic = 'conversation/g1'`)?.data);
    expect(removed).toMatchObject({ user_id: "user-2", server_seq: 1 });
    expect(JSON.stringify(removed)).not.toMatch(/ban/);
    const data = json(one(`SELECT data FROM events WHERE topic = ?`, ADMINS)?.data);
    expect(data).toMatchObject({
      conversation_id: "g1",
      user_id: "user-2",
      banned_by: "admin-1",
      banned_at: CLOCK,
      server_seq: 1,
    });
    const got = copies();
    // The banned member's own devices learn it as a removal, nothing more.
    expect(got).toContainEqual(["user/user-2/feed", "participant.removed-self"]);
    // (once for the group, once for the room the group's membership carried them in.)
    expect(new Set(got.filter(c => c[0] === "user/user-2/feed").map(c => c[1]))).toEqual(
      new Set(["participant.removed-self"]),
    );
    // Everyone still in the group (a pending invitee included, never a pending requester).
    for (const feed of ["owner", "admin-1", "admin-2", "user-3", "invitee"])
      expect(got).toContainEqual([`user/${feed}/feed`, "participant.removed"]);
    expect(got.some(c => c[0] === "user/asker/feed")).toBe(false);
    // The admins hear the removal on their feeds, as every member does; no admin's
    // own request inbox is owed a copy.
    expect(got.some(c => String(c[0]).endsWith("/requests"))).toBe(false);
    // The ban itself rides the group's topic alone: one stream for one value, so a
    // replay cannot bring a lifted ban back; nobody's feed or inbox carries it.
    expect(got.some(c => String(c[1]).startsWith("group.ban"))).toBe(false);
    // No decline: nobody's request was pending.
    expect(got.some(c => String(c[1]).startsWith("join-request."))).toBe(false);
  });

  test("answers with the seq of the ADMINS' topic the ban stands at (the conversation's seq is another axis)", () => {
    committed(BAN["admin-1 bans user-2"]);
    expect(record()).toEqual({ result: { admin_seq: 1 } });
  });

  test("records the decision the stale check reads", () => {
    committed(BAN["admin-1 bans user-2"]);

    expect(
      all(`SELECT topic, kind, entity, field, user_id, device, server_seq FROM state_decisions`),
    ).toEqual([
      {
        topic: ADMINS,
        kind: "group-ban",
        entity: "user-2",
        field: "",
        user_id: "admin-1",
        device: "did-test",
        server_seq: 1,
      },
    ]);
  });
});

describe("group.ban of someone who is not a member", () => {
  test("a pending join request is closed DECLINED, told as a decline and never as a removal", () => {
    committed(BAN["admin-1 bans asker"]);

    expect(bans().map(b => b.user_id)).toEqual(["asker"]);
    expect(row("asker")).toMatchObject({ acceptance_status: "DECLINED", server_seq: 1 });
    expect(row("asker")?.left_at).toBe("2026-11-05T10:00:00.000Z");
    const got = copies();
    expect(got).toContainEqual(["user/asker/requests", "join-request.rejected-self"]);
    // The decline rides the admins' topic, after the ban, as the row the
    // commit declined at the conversation's seq — never the conversation's topic,
    // never an admin's own inbox. It was the one close of a request that reached
    // only the admins of the moment, so a member promoted later showed it open.
    const admins = all(`SELECT seq, type, data FROM events WHERE topic = ? ORDER BY seq`, ADMINS);
    expect(admins.map(e => [e.seq, e.type])).toEqual([
      [1, "group.ban_set"],
      [2, "join-request.rejected"],
    ]);
    expect(json(admins[1].data)).toMatchObject({
      user_id: "asker",
      acceptance_status: "DECLINED",
      left_at: "2026-11-05T10:00:00.000Z",
      server_seq: 1,
    });
    expect(all(`SELECT * FROM events WHERE topic = 'conversation/g1'`)).toEqual([]);
    // Nor a wake of it: a wake names its type and the person (HomeEventWhereAppended).
    expect(all(`SELECT * FROM fanout_owed WHERE topic = 'conversation/g1'`)).toEqual([]);
    expect(
      got.some(c => String(c[0]).endsWith("/requests") && c[0] !== "user/asker/requests"),
    ).toBe(false);
    expect(got.some(c => String(c[1]).startsWith("participant.removed"))).toBe(false);
    // The requester is told only what a plain decline tells.
    expect(got.filter(c => String(c[0]).startsWith("user/asker/"))).toEqual([
      ["user/asker/requests", "join-request.rejected-self"],
    ]);
    // And the decline carries the participant id, which the device keys its row on.
    const rejected = one(
      `SELECT ids FROM fanout_owed WHERE topic = 'user/asker/requests' AND event_type = 'join-request.rejected-self'`,
    );
    expect(json(rejected?.ids)).toEqual({ conversation_id: "g1", participant_id: "g1:asker" });
  });

  test("a pending invitation is taken back as a removal", () => {
    committed(BAN["admin-1 bans invitee"]);

    expect(row("invitee")?.left_at).toBe("2026-11-05T10:00:00.000Z");
    expect(row("invitee")?.acceptance_status).toBe("PENDING");
    expect(copies()).toContainEqual(["user/invitee/feed", "participant.removed-self"]);
  });

  test("a stranger is only banned: no row is made for them and no departure is announced", () => {
    committed(BAN["admin-1 bans stranger"]);

    expect(bans().map(b => b.user_id)).toEqual(["stranger"]);
    expect(
      one(`SELECT 1 AS n FROM conversation_participants WHERE user_id = 'stranger'`),
    ).toBeUndefined();
    expect(
      all(`SELECT topic, type FROM events ORDER BY topic`).map(e => [e.topic, e.type]),
    ).toEqual([[ADMINS, "group.ban_set"]]);
    expect(all(`SELECT * FROM fanout_owed WHERE topic = 'conversation/g1'`)).toEqual([]);
  });
});

describe("group.ban sent again, or by someone who may not", () => {
  test("a ban sent again over itself fails whole at its record", () => {
    committed(BAN["admin-1 bans user-2"]);
    const before = all(`SELECT * FROM events ORDER BY topic, seq`);

    const failed = run(BAN["admin-1 bans user-2"]);

    expect(failed?.constraint).toBe(true);
    expect(all(`SELECT * FROM events ORDER BY topic, seq`)).toEqual(before);
  });

  test("an admin who is no admin any more when the commit starts bans nobody", () => {
    db.exec(`UPDATE conversation_participants SET role = 'MEMBER' WHERE user_id = 'admin-1'`);
    const rows = bans();

    committed(BAN["admin-1 bans user-2"]);

    expect(applied()).toBe(0);
    expect(record()).toMatchObject({
      error: { code: "AUTH_FORBIDDEN", message: "ban_not_permitted" },
    });
    expect(bans()).toEqual(rows);
    expect(row("user-2")?.left_at).toBeNull();
    expect(all(`SELECT * FROM events`)).toEqual([]);
    expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
  });

  test("an admin cannot ban an admin the early reads did not see; the owner can", () => {
    // A promotion that landed between the early reads and the commit.
    db.exec(`UPDATE conversation_participants SET role = 'ADMIN' WHERE user_id = 'user-2'`);

    committed(BAN["admin-1 bans user-2"]);

    expect(applied()).toBe(0);
    expect(record()).toMatchObject({ error: { message: "ban_not_permitted" } });
    expect(bans()).toEqual([]);

    // The same statements, run by the owner: allowed.
    db.exec(`DELETE FROM idempotency_log; UPDATE conversation_participants SET role = 'OWNER'
             WHERE user_id = 'admin-1'; UPDATE conversations SET created_by = 'admin-1'`);
    committed(BAN["admin-1 bans user-2"]);
    expect(applied()).toBe(0 + 1);
    expect(bans().map(b => b.user_id)).toEqual(["user-2"]);
  });

  test("the group's owner is never banned, whoever asks", () => {
    // The early read refuses; this is the commit's own ask. Make user-2 the owner by created_by.
    db.exec(`UPDATE conversations SET created_by = 'user-2'`);

    committed(BAN["admin-1 bans user-2"]);

    expect(applied()).toBe(0);
    expect(bans()).toEqual([]);
    expect(row("user-2")?.left_at).toBeNull();
  });
});

describe("a group's ban list across the admins' devices", () => {
  test("B bans offline, A bans and unbans, B comes online: B's ban is refused stale and writes nothing", () => {
    committed(BAN["admin-1 bans user-2"]); // did-test, seq 1
    committed(UNBAN["admin-1 unbans user-2"]); // did-test, its own next word, seq 2
    expect(bans()).toEqual([]);
    const events = all(`SELECT topic, seq FROM events ORDER BY topic, seq`);

    committed(BAN["admin-1 bans user-2 from did-B at base 0"]);

    expect(applied(2)).toBe(0);
    expect(record(2)).toEqual({
      result: null,
      error: {
        code: "CONFLICT",
        message: "stale_write",
        retryable: false,
        details: {
          reason: "stale_write",
          topic: ADMINS,
          base_seq: 0,
          server_seq: 2,
          restore: null,
        },
      },
    });
    expect(bans()).toEqual([]);
    expect(all(`SELECT topic, seq FROM events ORDER BY topic, seq`)).toEqual(events);
  });

  test("a device that had read the last word is taken, and becomes the decision", () => {
    committed(BAN["admin-1 bans user-2"]);
    committed(UNBAN["admin-1 unbans user-2"]);

    committed(BAN["admin-1 bans user-2 from did-B at base 2"]);

    expect(bans().map(b => b.user_id)).toEqual(["user-2"]);
    expect(all(`SELECT device, server_seq FROM state_decisions WHERE kind = 'group-ban'`)).toEqual([
      { device: "did-B", server_seq: 3 },
    ]);
  });

  test("an unban from another device that never saw the ban is refused stale and the ban stands", () => {
    committed(BAN["admin-1 bans user-2"]);

    committed(UNBAN["admin-1 unbans user-2 from did-B at base 0"]);

    expect(applied(1)).toBe(0);
    expect(record(1)).toMatchObject({ error: { message: "stale_write" } });
    expect(bans().map(b => b.user_id)).toEqual(["user-2"]);
  });
});

describe("group.unban", () => {
  test("deletes the ban, announces it on the group's topic alone, and keeps the decision", () => {
    committed(BAN["admin-1 bans stranger"]); // a ban that stays beside the one lifted
    committed(BAN["admin-1 bans user-2"]);
    committed(UNBAN["admin-1 unbans user-2"]);

    expect(bans().map(b => b.user_id)).toEqual(["stranger"]);
    expect(
      all(`SELECT type FROM events WHERE topic = ? ORDER BY seq`, ADMINS).map(e => e.type),
    ).toEqual(["group.ban_set", "group.ban_set", "group.ban_lifted"]);
    // No other stream carries the lifting, and nobody who was banned is told of it or brought back.
    expect(copies().some(c => String(c[1]).startsWith("group.ban"))).toBe(false);
    expect(row("user-2")?.left_at).toBe("2026-11-05T10:00:00.000Z");
    expect(
      one(`SELECT user_id FROM state_decisions WHERE kind = 'group-ban' AND entity = 'user-2'`),
    ).toEqual({ user_id: "admin-1" });
  });

  test("a person who is not banned is done with no event, no seq and no decision", () => {
    committed(UNBAN["admin-1 unbans user-2"]);

    expect(applied()).toBe(0);
    expect(record()).toEqual({ result: {} });
    expect(all(`SELECT * FROM events`)).toEqual([]);
    expect(all(`SELECT * FROM event_seq`)).toEqual([]);
    expect(all(`SELECT * FROM state_decisions`)).toEqual([]);
  });

  test("an admin demoted before the commit lifts nothing and is told so by name", () => {
    committed(BAN["admin-1 bans user-2"]);
    db.exec(`UPDATE conversation_participants SET role = 'MEMBER' WHERE user_id = 'admin-1'`);

    committed(UNBAN["admin-1 unbans user-2 from did-B at base 2"]);

    expect(applied(1)).toBe(0);
    expect(record(1)).toMatchObject({
      error: { code: "AUTH_FORBIDDEN", message: "ban_not_permitted" },
    });
    expect(bans().map(b => b.user_id)).toEqual(["user-2"]);
  });
});
