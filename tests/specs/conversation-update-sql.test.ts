/**
 * conversation.update's commit, EXECUTED.
 *
 * The exact statements serverless/conversation-update commits — written to
 * tests/vectors/conversation-update-ops.json by its vectors_test.go, which fails
 * when the code stops producing them — run against a real SQLite with
 * db/schema.server.sql. What each case holds is the rule: an edit writes the
 * row, its event and every participant's copy — the whole row as the commit
 * wrote it, at the edit's seq — only while what its tier gates judged still
 * stands; refused, its record and nothing else, no unpin among it.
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
      readFileSync(join(ROOT, "tests", "vectors", "conversation-update-ops.json"), "utf8"),
    ) as {
      name: string;
      ops: Op[];
    }[]
  ).map(v => [v.name, v.ops]),
);

const RESTORE_READ = (
  JSON.parse(
    readFileSync(join(ROOT, "tests", "vectors", "conversation-update-restore-read.json"), "utf8"),
  ) as { ops: Op[] }[]
)[0].ops[0];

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
/** The feed copies an edit appended in its own commit. */
const copyTopics = (type?: string) =>
  all(
    `SELECT topic FROM events WHERE topic LIKE 'user/%' ${type ? "AND type = ?" : ""} ORDER BY topic`,
    ...(type ? [type] : []),
  ).map(r => r.topic);

afterEach(() => db.close());

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO conversations (conversation_id, conversation_type, name, created_by, created_at, updated_at,
                                      join_allowed_tiers, is_public, avatar_url)
           VALUES ('conv-1', 'GROUP', 'Old', 'owner', 't', 't', 'VIP', 0, 'ipfs://QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ');
           INSERT INTO conversation_participants
             (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, invited_by, requested_by, left_at)
           VALUES ('c:o', 'conv-1', 'owner', 'OWNER', 't', 'ACCEPTED', NULL, NULL, NULL),
                  ('c:1', 'conv-1', 'user-1', 'ADMIN', 't', 'ACCEPTED', NULL, NULL, NULL),
                  ('c:i', 'conv-1', 'invitee', 'MEMBER', 't', 'PENDING', 'owner', NULL, NULL),
                  ('c:a', 'conv-1', 'asker', 'MEMBER', 't', 'PENDING', NULL, 'asker', NULL),
                  ('c:g', 'conv-1', 'gone', 'MEMBER', 't', 'ACCEPTED', NULL, NULL, 't');`);
});

const row = () =>
  one(`SELECT name, join_allowed_tiers, last_seq, updated_at, avatar_url FROM conversations`);

const refusedWithNothingElse = (before: unknown) => {
  expect(row()).toEqual(before);
  const rec = one(`SELECT applied, server_seq, answer FROM idempotency_log`);
  expect([rec?.applied, rec?.server_seq]).toEqual([0, null]);
  // The refusal hands the group back as the server holds it,
  // shaped as a stale refusal's restore, stamped with the topic's tip.
  // MUTATION: the restore dropped from groupChanged — the device keeps the value
  // it laid over the row.
  expect(json(rec?.answer)).toMatchObject({
    error: {
      code: "TIER_GATE",
      details: {
        reason: "group_changed",
        topic: "conversation/conv-1",
        server_seq: 0,
        restore: { type: "conversation.updated", data: { conversation_id: "conv-1", name: "Old" } },
      },
    },
  });
  for (const t of ["event_seq", "events", "fanout_owed"])
    expect(all(`SELECT * FROM ${t}`)).toEqual([]);
};

describe("an edit", () => {
  test("writes the row at its seq, and announces the whole row as written to every participant", () => {
    committed(VECTORS.rename);

    expect(row()).toMatchObject({
      name: "New",
      join_allowed_tiers: "VIP",
      last_seq: 1,
      updated_at: "2026-09-23T10:00:00.000Z",
    });
    const ev = all(`SELECT seq, type, data FROM events WHERE topic = 'conversation/conv-1'`);
    expect(ev.map(e => [e.seq, e.type])).toEqual([[1, "conversation.updated"]]);
    // Every column, not only the one the edit named.
    expect(json(ev[0].data)).toMatchObject({
      name: "New",
      join_allowed_tiers: "VIP",
      last_seq: 1,
      server_seq: 1,
    });
    expect(copyTopics()).toEqual(["user/invitee/feed", "user/owner/feed", "user/user-1/feed"]);
    for (const o of all(`SELECT seq, data FROM events WHERE topic LIKE 'user/%'`)) {
      expect(o.seq).toBe(1);
      expect(json(o.data)).toMatchObject({ name: "New", join_allowed_tiers: "VIP", server_seq: 1 });
    }
    // Each copy's owed row is left as the wake sent after the commit, and the
    // conversation, the edit's home, is owed its own.
    expect(all(`SELECT topic, kind, data FROM fanout_owed ORDER BY topic`)).toEqual([
      { topic: "conversation/conv-1", kind: "wake", data: "" },
      { topic: "user/invitee/feed", kind: "wake", data: "" },
      { topic: "user/owner/feed", kind: "wake", data: "" },
      { topic: "user/user-1/feed", kind: "wake", data: "" },
    ]);
    expect(
      all(`SELECT part, topic, kind, event_type, data FROM fanout_owed WHERE part = '#home'`),
    ).toEqual([
      {
        part: "#home",
        topic: "conversation/conv-1",
        kind: "wake",
        event_type: "conversation.updated",
        data: "",
      },
    ]);
    expect(one(`SELECT applied, server_seq FROM idempotency_log`)).toEqual({
      applied: 1,
      server_seq: 1,
    });
  });

  test("sent again over itself, fails whole at its record", () => {
    committed(VECTORS.rename);

    expect(run(VECTORS.rename)).toEqual({
      failedAt: indexOf(VECTORS.rename, "INSERT INTO idempotency_log"),
      constraint: true,
    });
    expect(row()?.name).toBe("New");
  });
});

describe("an edit a tier gate let through on the state it found", () => {
  test("a Premium admin's unchanged VIP list lands while the list stands", () => {
    committed(VECTORS["premium keeps the VIP list"]);

    expect(row()).toMatchObject({ name: "New", join_allowed_tiers: "VIP", last_seq: 1 });
  });

  test("…and is refused, writing nothing, once a VIP admin opened the group in between", () => {
    db.exec(`UPDATE conversations SET join_allowed_tiers = ''`);
    const before = row();

    committed(VECTORS["premium keeps the VIP list"]);

    refusedWithNothingElse(before);
  });

  test("a FREE admin's edit lands while the group is private, and is refused once it is public", () => {
    committed(VECTORS["free admin renames"]);
    expect(row()?.name).toBe("New");

    db.close();
    db = new DatabaseSync(":memory:");
    db.exec(serverSchemaSql());
    db.exec(`INSERT INTO conversations (conversation_id, conversation_type, name, created_by, created_at, updated_at, is_public)
             VALUES ('conv-1', 'GROUP', 'Old', 'owner', 't', 't', 1);
             -- Still an admin: the group's state is what refuses it.
             INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
             VALUES ('c:1', 'conv-1', 'user-1', 'ADMIN', 't', 'ACCEPTED')`);
    const before = row();

    committed(VECTORS["free admin renames"]);

    refusedWithNothingElse(before);
  });
});

describe("a new avatar", () => {
  test("owes the unpin of the one it replaced, in the edit's own commit", () => {
    committed(VECTORS["new avatar"]);

    expect(row()?.avatar_url).toBe("ipfs://QmZr4QqKSbyx7CESSPNhroj32CwYAX7kZ3P43ffxBQbntU");
    const jobs = all(`SELECT part, kind, event_type, data FROM fanout_owed WHERE kind != 'wake'`);
    expect(jobs).toHaveLength(1);
    // The job names the group, never a file: it releases, when it runs, what
    // the group claimed and no longer shows.
    expect(jobs[0]).toMatchObject({
      part: "conversation:conv-1",
      event_type: "storage.unpin-superseded",
    });
    expect(json(jobs[0].data)).toEqual({ owner: "conversation:conv-1" });
  });

  test("held to the group photos' bound: within it lands, one byte past it fails at the bound, on a key, writing nothing", () => {
    const ops = VECTORS["new avatar"];
    const at = indexOf(ops, "AND charged_to = ?");
    const args = ops[at].args as number[];
    const budget = Number(args[args.length - 1]);
    const charged = Number(
      (ops.find(o => o.sql.includes("size_bytes, charged_to"))?.args as unknown[])[2],
    );
    const other = db.prepare(
      `INSERT INTO avatar_files (cid, owner, size_bytes, charged_to) VALUES ('QmOther', 'conversation:theirs', ?, 'user-1')`,
    );
    other.run(budget - charged + 1);
    const before = row();
    // MUTATION: the bound's statement dropped.
    expect(run(ops)).toEqual({ failedAt: at, constraint: true });
    expect(row()).toEqual(before);
    expect(all(`SELECT cid FROM avatar_files WHERE cid != 'QmOther'`)).toEqual([]);
    db.exec(`UPDATE avatar_files SET size_bytes = ${budget - charged} WHERE cid = 'QmOther'`);
    committed(ops);
  });

  test("refused, owes no unpin: the blob the row still names stays pinned", () => {
    db.exec(`UPDATE conversations SET is_public = 1, join_allowed_tiers = ''`);
    const before = row();

    committed(VECTORS["free admin's new avatar"]);

    refusedWithNothingElse(before);
    expect(row()?.avatar_url).toBe("ipfs://QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ");
  });
});

describe("an edit across two admins", () => {
  const conv = () => one(`SELECT name, description, last_seq FROM conversations`);
  const answers = () =>
    all(`SELECT applied, answer FROM idempotency_log ORDER BY rowid`).map(r => ({
      applied: r.applied,
      answer: json(r.answer),
    }));
  const decisions = () =>
    all(
      `SELECT field, user_id, device, server_seq FROM state_decisions
        WHERE topic = 'conversation/conv-1' AND kind = 'conversation' AND entity = '' ORDER BY field`,
    );

  test("the owner's rename, decided before it read user-1's (base 0 < 1), is refused: no event, no feed copy, the name stays, the group handed back", () => {
    committed(VECTORS.rename); // user-1 at seq 1
    const events = all(`SELECT topic, seq FROM events ORDER BY topic, seq`);
    const owed = all(`SELECT * FROM fanout_owed ORDER BY rowid`);

    committed(VECTORS["owner renames at base 0"]);

    expect(answers()[1]).toEqual({
      applied: 0,
      answer: {
        result: null,
        error: {
          code: "CONFLICT",
          message: "stale_write",
          retryable: false,
          details: {
            reason: "stale_write",
            topic: "conversation/conv-1",
            base_seq: 0,
            server_seq: 1,
            // The group as it stands: the owner's phone may
            // already show user-1's rename under its own pending one, at seq 1.
            restore: {
              type: "conversation.updated",
              data: expect.objectContaining({
                conversation_id: "conv-1",
                conversation_type: "GROUP",
                name: "New",
                description: null,
                join_allowed_tiers: "VIP",
                status: "ACTIVE",
                deleted_at: null,
                crypto_model: "archive",
                last_seq: 1,
                server_seq: 1,
              }),
            },
          },
        },
      },
    });
    expect(conv()).toEqual({ name: "New", description: null, last_seq: 1 });
    expect(all(`SELECT topic, seq FROM events ORDER BY topic, seq`)).toEqual(events);
    expect(all(`SELECT * FROM fanout_owed ORDER BY rowid`)).toEqual(owed);
    expect(decisions()).toEqual([
      { field: "name", user_id: "user-1", device: "did-test", server_seq: 1 },
    ]);
  });

  test("the group handed back is stamped with the topic's tip, above the refusal's seq when another field moved since", () => {
    committed(VECTORS.rename); // user-1's name at seq 1
    committed(VECTORS["owner describes at base 0"]); // the owner's description at seq 2

    committed(VECTORS["owner renames at base 0"]);

    // The name was last decided at 1; the row read reflects seq 2, which the
    // owner's phone may already hold under its pending name. A
    // restore at 1 would lose to it there.
    const details = (answers()[2].answer.error as { details: Record<string, unknown> }).details;
    expect(details).toMatchObject({ reason: "stale_write", base_seq: 0, server_seq: 1 });
    expect(details.restore).toMatchObject({
      type: "conversation.updated",
      data: { name: "New", description: "About", last_seq: 2, server_seq: 2 },
    });
    expect(conv()).toEqual({ name: "New", description: "About", last_seq: 2 });
  });

  test("two admins changing different fields both land, each the decision on its own field", () => {
    committed(VECTORS.rename);

    committed(VECTORS["owner describes at base 0"]);

    expect(conv()).toEqual({ name: "New", description: "About", last_seq: 2 });
    expect(decisions().map(d => [d.field, d.user_id, d.device, d.server_seq])).toEqual([
      ["description", "owner", "did-O", 2],
      ["name", "user-1", "did-test", 1],
    ]);
    // Announced as any edit is: the whole row, to every participant's feed.
    expect(copyTopics()).toEqual([
      "user/invitee/feed",
      "user/invitee/feed",
      "user/owner/feed",
      "user/owner/feed",
      "user/user-1/feed",
      "user/user-1/feed",
    ]);
  });

  test("a rename that knew the last one (base 1) lands and becomes the decision", () => {
    committed(VECTORS.rename);

    committed(VECTORS["owner renames at base 1"]);

    expect(conv()).toEqual({ name: "Mine", description: null, last_seq: 2 });
    expect(decisions()).toEqual([
      { field: "name", user_id: "owner", device: "did-O", server_seq: 2 },
    ]);
  });

  test("a device's own next edit is taken whatever its base", () => {
    committed(VECTORS["owner renames at base 0"]); // did-O at seq 1

    committed(VECTORS["owner renames at base 1"]);

    expect(answers().map(a => a.applied)).toEqual([1, 1]);
  });

  describe("an edit both stale and refused by a tier gate", () => {
    /** Another admin's device decided the name at seq 9, above the edit's base 7. */
    const decidedElsewhere = () =>
      db.exec(`INSERT INTO event_seq (topic, next_seq) VALUES ('conversation/conv-1', 9);
               INSERT INTO state_decisions (topic, kind, entity, field, user_id, device, server_seq)
               VALUES ('conversation/conv-1', 'conversation', '', 'name', 'owner', 'did-O', 9)`);

    test("is told the gate first: the state it was judged on moved", () => {
      decidedElsewhere();
      db.exec(`UPDATE conversations SET join_allowed_tiers = ''`);

      committed(VECTORS["premium keeps the VIP list"]);

      expect(answers()[0].answer).toMatchObject({
        error: { code: "TIER_GATE", details: { reason: "group_changed" } },
      });
    });

    test("and with the gate still holding, is refused stale_write", () => {
      decidedElsewhere();

      committed(VECTORS["premium keeps the VIP list"]);

      expect(answers()[0]).toMatchObject({
        applied: 0,
        answer: {
          error: {
            code: "CONFLICT",
            details: { reason: "stale_write", base_seq: 7, server_seq: 9 },
          },
        },
      });
      expect(conv()?.name).toBe("Old");
    });
  });
});

describe("a refusal that hands the group back", () => {
  const read = (caller: string) =>
    db
      .prepare(RESTORE_READ.sql)
      .all(...(RESTORE_READ.args!.slice(0, 3).concat([caller]) as never[])) as Rows;

  test("a member is given the group as the server holds it, at the topic's tip", () => {
    db.exec(`INSERT INTO event_seq (topic, next_seq) VALUES ('conversation/conv-1', 12)`);

    const [r] = read("user-1");

    // MUTATION: server_seq stamped from anywhere but the topic's tip — a device
    // that already applied a later edit of another field loses the compare.
    expect(r.server_seq).toBe(12);
    expect(json(r.data)).toMatchObject({
      conversation_id: "conv-1",
      name: "Old",
      join_allowed_tiers: "VIP",
      server_seq: 12,
    });
  });

  test("someone outside the group is given nothing of it: not a stranger, not a member who left", () => {
    // MUTATION: the participant condition dropped — a refusal leaks the group.
    expect(read("stranger")).toEqual([]);
    expect(read("gone")).toEqual([]);
  });

  test("a join requester is given nothing of it; an invitee is", () => {
    // MUTATION: the NOT JoinRequestRowSQL term dropped — any edit a requester
    // sends hands it the group's row, the avatar's key among it.
    expect(read("asker")).toEqual([]);
    expect(read("invitee")).toHaveLength(1);
  });
});

// The caller is an owner or admin of the group as the commit
// starts. Demoted (or gone) since the read, the edit writes nothing and is
// refused by name, the group sent back to a caller still in it — the device laid
// the edit over its own row before sending — and nothing to one who left.
describe("the caller's role is asked in the commit", () => {
  test("an admin demoted after the read edits nothing, and gets the group back", () => {
    db.exec(`UPDATE conversation_participants SET role = 'MEMBER' WHERE user_id = 'user-1'`);
    const before = row();

    committed(VECTORS["rename"]);

    // MUTATION: the role dropped from the guard — the read is the only gate.
    expect(row()).toEqual(before);
    const rec = one(`SELECT applied, answer FROM idempotency_log`);
    expect(rec?.applied).toBe(0);
    expect(json(rec?.answer)).toMatchObject({
      result: null,
      error: {
        code: "AUTH_FORBIDDEN",
        retryable: false,
        details: {
          reason: "not_an_admin",
          topic: "conversation/conv-1",
          restore: {
            type: "conversation.updated",
            data: { conversation_id: "conv-1", name: "Old" },
          },
        },
      },
    });
    expect(all(`SELECT * FROM events`)).toEqual([]);
  });

  test("an admin removed after the read is told no, and given nothing of the group", () => {
    db.exec(`UPDATE conversation_participants SET left_at = 'g' WHERE user_id = 'user-1'`);

    committed(VECTORS["rename"]);

    expect(row()?.name).toBe("Old");
    const answer = json(one(`SELECT answer FROM idempotency_log`)?.answer);
    expect(answer).toMatchObject({ error: { details: { reason: "not_an_admin", restore: null } } });
  });

  test("an admin who left and asked again is given nothing of the group", () => {
    db.exec(`UPDATE conversation_participants SET role = 'MEMBER', acceptance_status = 'PENDING',
               requested_by = 'user-1' WHERE user_id = 'user-1'`);

    committed(VECTORS["rename"]);

    // MUTATION: the NOT JoinRequestRowSQL term dropped from notAnAdmin — a
    // requester is handed the group's row.
    const answer = json(one(`SELECT answer FROM idempotency_log`)?.answer);
    expect(answer).toMatchObject({ error: { details: { reason: "not_an_admin", restore: null } } });
  });
});
