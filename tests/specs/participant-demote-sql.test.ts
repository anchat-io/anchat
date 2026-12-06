/**
 * participant.demote's commit, EXECUTED.
 *
 * The exact statements serverless/participant-demote commits — written to
 * tests/vectors/participant-demote-ops.json by its vectors_test.go, which fails when the
 * code stops producing them — run against a real SQLite with
 * db/schema.server.sql. What each case holds is the rule: the role changes
 * only while the target is still an ADMIN, stamped with the seq it is announced
 * at; every participant's feed — never a pending requester, never someone gone —
 * is owed the row as the commit wrote it; a refusal writes its record and
 * nothing else.
 *
 * A demotion is a decision on the member's role: taken only
 * from a device that knew the role's last change; a stale one is refused
 * `stale_write` and writes nothing.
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
const VECTORS = Object.fromEntries(
  (
    JSON.parse(
      readFileSync(join(ROOT, "tests", "vectors", "participant-demote-ops.json"), "utf8"),
    ) as {
      name: string;
      ops: Op[];
    }[]
  ).map(v => [v.name, v.ops]),
);

let db: DatabaseSync;
type Rows = Record<string, unknown>[];

/** One commit, as the host runs it: every statement in one transaction, rolled
 *  back whole when one fails — and then the index of the one that failed, and
 *  whether it broke a constraint (Orama's CONSTRAINT_VIOLATION). */
function run(
  ops: Op[],
): { reads: Rows[]; affected: number[] } | { failedAt: number; constraint: boolean } {
  const reads: Rows[] = [];
  const affected: number[] = [];
  db.exec("BEGIN");
  for (const [i, op] of ops.entries()) {
    try {
      const st = db.prepare(op.sql);
      const args = (op.args ?? []) as never[];
      if (op.kind === "query") reads.push(st.all(...args) as Rows);
      else affected.push(Number(st.run(...args).changes));
    } catch (e) {
      db.exec("ROLLBACK");
      return { failedAt: i, constraint: /constraint failed/.test(String(e)) };
    }
  }
  db.exec("COMMIT");
  return { reads, affected };
}

const committed = (ops: Op[]) => {
  const r = run(ops);
  if ("failedAt" in r) throw new Error(`statement ${r.failedAt} failed: ${ops[r.failedAt].sql}`);
  return r;
};
const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...(args as never[])) as Rows;
const one = (sql: string, ...args: unknown[]) => all(sql, ...args)[0];
const indexOf = (ops: Op[], fragment: string) => ops.findIndex(o => o.sql.includes(fragment));
const json = (v: unknown) => JSON.parse(String(v)) as Record<string, unknown>;
/** The copies the commit appended besides the home event: every event off conversation/g1. */
const copies = () =>
  all(`SELECT topic, seq, type, data FROM events WHERE topic != 'conversation/g1' ORDER BY topic`);

afterEach(() => db.close());

const OPS = VECTORS["demote user-2"];

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
           VALUES ('g1', 'GROUP', 'owner', 't', 't');
           INSERT INTO conversation_participants
             (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, invited_by, requested_by, left_at)
           VALUES ('g1:owner', 'g1', 'owner', 'OWNER', 't', 'ACCEPTED', NULL, NULL, NULL),
                  ('g1:user-2', 'g1', 'user-2', 'ADMIN', 't', 'ACCEPTED', NULL, NULL, NULL),
                  ('g1:invitee', 'g1', 'invitee', 'MEMBER', 't', 'PENDING', 'owner', NULL, NULL),
                  ('g1:asker', 'g1', 'asker', 'MEMBER', 't', 'PENDING', NULL, 'asker', NULL),
                  ('g1:gone', 'g1', 'gone', 'MEMBER', 't', 'ACCEPTED', NULL, NULL, 't');`);
});

describe("participant.demote", () => {
  test("changes the role at its seq, announces the row as written, and owes every participant's feed", () => {
    committed(OPS);

    expect(
      one(`SELECT role, server_seq FROM conversation_participants WHERE user_id = 'user-2'`),
    ).toEqual({
      role: "MEMBER",
      server_seq: 1,
    });
    const ev = all(`SELECT seq, type, data FROM events WHERE topic = 'conversation/g1'`);
    expect(ev.map(e => [e.seq, e.type])).toEqual([[1, "participant.role-changed"]]);
    expect(json(ev[0].data)).toMatchObject({ user_id: "user-2", role: "MEMBER", server_seq: 1 });
    const feeds = ["user/invitee/feed", "user/owner/feed", "user/user-2/feed"];
    const roleCopies = copies().filter(c => c.type === "participant.role-changed");
    expect(roleCopies.map(c => [c.topic, c.seq])).toEqual(feeds.map(t => [t, 1]));
    for (const c of roleCopies)
      expect(json(c.data)).toMatchObject({ user_id: "user-2", role: "MEMBER", server_seq: 1 });
    // The chain moved with the role: every accepted member is owed the pull,
    // never the invitee still pending.
    // MUTATION: the chain's move not owed — members keep binding keys to the old head.
    expect(
      copies()
        .filter(c => c.type === "group-state.changed")
        .map(c => [c.topic, c.seq]),
    ).toEqual([
      ["user/owner/feed", 2],
      ["user/user-2/feed", 2],
    ]);
    expect(
      all(`SELECT part, topic, kind, event_type, data FROM fanout_owed WHERE part = '#home'`),
    ).toEqual([
      {
        part: "#home",
        topic: "conversation/g1",
        kind: "wake",
        event_type: "participant.role-changed",
        data: "",
      },
    ]);
    expect(
      all(
        `SELECT DISTINCT topic, kind, data FROM fanout_owed WHERE part != '#home' ORDER BY topic`,
      ),
    ).toEqual(feeds.map(topic => ({ topic, kind: "wake", data: "" })));
    expect(one(`SELECT applied, server_seq FROM idempotency_log`)).toEqual({
      applied: 1,
      server_seq: 1,
    });
  });

  test("sent again over itself, fails whole at its record", () => {
    committed(OPS);
    const before = all(`SELECT * FROM events ORDER BY topic, seq`);
    // The event, three role copies, and the chain's move to the two accepted members.
    expect(before).toHaveLength(6);

    expect(run(OPS)).toEqual({
      failedAt: indexOf(OPS, "INSERT INTO idempotency_log"),
      constraint: true,
    });
    expect(all(`SELECT * FROM events ORDER BY topic, seq`)).toEqual(before);
  });

  for (const [name, setup] of [
    [
      "MEMBER already",
      `UPDATE conversation_participants SET role = 'MEMBER' WHERE user_id = 'user-2'`,
    ],
    ["gone since", `UPDATE conversation_participants SET left_at = 't2' WHERE user_id = 'user-2'`],
  ]) {
    test(`refused when the target is ${name}: done, and nothing but its record`, () => {
      db.exec(setup);
      const before = one(
        `SELECT role, left_at, server_seq FROM conversation_participants WHERE user_id = 'user-2'`,
      );

      committed(OPS);

      expect(
        one(
          `SELECT role, left_at, server_seq FROM conversation_participants WHERE user_id = 'user-2'`,
        ),
      ).toEqual(before);
      const rec = one(`SELECT applied, server_seq, answer FROM idempotency_log`);
      expect(rec?.applied).toBe(0);
      expect(rec?.server_seq).toBeNull();
      expect(json(rec?.answer)).toEqual({ result: {} });
      expect(all(`SELECT * FROM event_seq`)).toEqual([]);
      expect(all(`SELECT * FROM events`)).toEqual([]);
      expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
    });
  }
});

describe("a demotion from a device that never saw the role's last change", () => {
  /** The owner's device did-test decided the role at seq 1: user-2 made an admin. */
  const decidedElsewhere = () =>
    db.exec(`INSERT INTO event_seq (topic, next_seq) VALUES ('conversation/g1', 1);
             INSERT INTO state_decisions (topic, kind, entity, field, user_id, device, server_seq)
             VALUES ('conversation/g1', 'member-role', 'user-2', '', 'owner', 'did-test', 1);
             UPDATE conversation_participants SET server_seq = 1 WHERE user_id = 'user-2'`);

  test("is refused stale_write and writes nothing", () => {
    decidedElsewhere();

    committed(VECTORS["demote user-2 from did-B at base 0"]);

    const rec = one(`SELECT applied, answer FROM idempotency_log`);
    expect(rec?.applied).toBe(0);
    expect((json(rec?.answer).error as { details: unknown }).details).toMatchObject({
      reason: "stale_write",
      topic: "conversation/g1",
      base_seq: 0,
      server_seq: 1,
    });
    expect(
      one(`SELECT role, server_seq FROM conversation_participants WHERE user_id = 'user-2'`),
    ).toEqual({ role: "ADMIN", server_seq: 1 });
    expect(all(`SELECT * FROM events`)).toEqual([]);
    expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
  });

  test("the deciding device's own next word is taken whatever its base", () => {
    decidedElsewhere();

    committed(OPS); // did-test, base 7 — and its own anyway

    expect(
      one(`SELECT role, server_seq FROM conversation_participants WHERE user_id = 'user-2'`),
    ).toEqual({ role: "MEMBER", server_seq: 2 });
    expect(all(`SELECT device, server_seq FROM state_decisions`)).toEqual([
      { device: "did-test", server_seq: 2 },
    ]);
  });

  test("one that knew it is taken", () => {
    decidedElsewhere();

    committed(VECTORS["demote user-2 from did-B at base 2"]);

    expect(one(`SELECT role FROM conversation_participants WHERE user_id = 'user-2'`)).toEqual({
      role: "MEMBER",
    });
  });
});

// The caller is the group's owner as the commit starts, not only
// at the read before it — a hand-over (or the owner's own departure) landing in
// between changes no role, and the miss is refused by name.
describe("the owner is asked in the commit", () => {
  const refused = () => {
    committed(OPS);

    expect(one(`SELECT applied, answer FROM idempotency_log`)?.applied).toBe(0);
    expect(json(one(`SELECT answer FROM idempotency_log`)?.answer)).toMatchObject({
      result: null,
      error: { code: "AUTH_FORBIDDEN", retryable: false, details: { reason: "not_the_owner" } },
    });
    expect(all(`SELECT * FROM events`)).toEqual([]);
  };

  test("an owner who handed the group over (now an admin) changes no role", () => {
    db.exec(`UPDATE conversation_participants SET role = 'ADMIN' WHERE user_id = 'owner'`);

    // MUTATION: the owner dropped from the guard — the read is the only gate.
    refused();
  });

  test("an owner who left changes no role", () => {
    db.exec(`UPDATE conversation_participants SET left_at = 'gone' WHERE user_id = 'owner'`);

    refused();
  });
});

// A group avatar's charge follows the group. The demoted admin's
// charge moves to the owner in the demotion's commit; another's stays.
describe("The demoted admin's group avatar charge", () => {
  test("moves to the owner in the commit", () => {
    db.exec(`INSERT INTO avatar_files (cid, owner, size_bytes, charged_to)
             VALUES ('cid-a', 'conversation:g1', 1000, 'user-2'), ('cid-b', 'conversation:g1', 1000, 'owner')`);

    committed(OPS);

    expect(all(`SELECT cid, charged_to FROM avatar_files ORDER BY cid`)).toEqual([
      { cid: "cid-a", charged_to: "owner" },
      { cid: "cid-b", charged_to: "owner" },
    ]);
  });
});
