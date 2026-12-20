/**
 * conversation.create-group's commit, EXECUTED.
 *
 * Since migration 0212 the function makes public groups only and refuses
 * a private one by name before it writes; the schema's triggers hold what a
 * statement that skipped it would try (tests/specs/no-private-membership.test.ts).
 *
 * The exact statements serverless/conversation-create-group commits — written
 * to tests/vectors/conversation-create-group-ops.json by its vectors_test.go,
 * which fails when the code stops producing them — run against a real SQLite
 * with db/schema.server.sql, a commit failing as the host fails it: whole, at
 * the statement that failed.
 *
 * What each case holds is the rule: the group, its owner and its genesis land
 * in one commit, at the group's seq, and nobody else — a group is born with its
 * creator alone, the members chosen with it are its first admission (participant-add); conversation.created and the creator's copy are
 * the group as the commit wrote it, and no invitation push is owed; nobody's
 * block decides whether it is born; an id or a slug another row holds fails the
 * write at the change — the slug at its own statement — never at its record,
 * and writes nothing.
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
      readFileSync(join(ROOT, "tests", "vectors", "conversation-create-group-ops.json"), "utf8"),
    ) as {
      name: string;
      ops: Op[];
    }[]
  ).map(v => [v.name, v.ops]),
);

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO users (user_id, created_at, updated_at)
           VALUES ('user-1', 't', 't'), ('user-2', 't', 't'), ('user-3', 't', 't');
           INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status, slug, is_public)
           VALUES ('dm-1', 'DIRECT', 'user-1', 't', 't', 'ACTIVE', NULL, 0),
                  ('theirs', 'GROUP', 'user-9', 't', 't', 'ACTIVE', 'taken-slug', 1);
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
           VALUES ('dm-1:user-1', 'dm-1', 'user-1', 'MEMBER', 't', 'ACCEPTED'), ('dm-1:user-9', 'dm-1', 'user-9', 'MEMBER', 't', 'ACCEPTED');`);
});
afterEach(() => db.close());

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
  if ("failedAt" in r) throw new Error(`statement ${r.failedAt} failed`);
  return r;
};
const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...(args as never[])) as Rows;
const one = (sql: string, ...args: unknown[]) => all(sql, ...args)[0];
const recordIndex = (ops: Op[]) =>
  ops.findIndex(o => o.sql.includes("INSERT INTO idempotency_log"));
const json = (v: unknown) => JSON.parse(String(v)) as Record<string, unknown>;

const changeIndex = (ops: Op[], fragment: string) => ops.findIndex(o => o.sql.includes(fragment));

describe("conversation.create-group", () => {
  test("the group, its owner and its genesis, at the group's seq — and nobody invited", () => {
    committed(VECTORS["a public group"]);

    expect(
      one(
        `SELECT conversation_type, crypto_model, slug, created_by FROM conversations WHERE conversation_id = 'conv-1'`,
      ),
    ).toEqual({
      conversation_type: "GROUP",
      crypto_model: "archive",
      slug: "a-group",
      created_by: "user-1",
    });
    // MUTATION: the invitation insert put back — a member the genesis does not name.
    expect(
      all(`SELECT participant_id, user_id, role, acceptance_status, invited_by, server_seq FROM conversation_participants
           WHERE conversation_id = 'conv-1' ORDER BY user_id`),
    ).toEqual([
      {
        participant_id: "conv-1:user-1",
        user_id: "user-1",
        role: "OWNER",
        acceptance_status: "ACCEPTED",
        invited_by: null,
        server_seq: 1,
      },
    ]);
    expect(
      all(`SELECT seq, author_user_id FROM group_state_links WHERE conversation_id = 'conv-1'`),
    ).toEqual([{ seq: 0, author_user_id: "user-1" }]);
    expect(one(`SELECT applied, server_seq FROM idempotency_log`)).toEqual({
      applied: 1,
      server_seq: 1,
    });
  });

  test("conversation.created is the group as written, its creator and their profile, at its seq — and the creator's feed is owed it", () => {
    committed(VECTORS["a public group"]);

    const ev = all(`SELECT seq, type, data FROM events WHERE topic = 'conversation/conv-1'`);
    expect(ev.map(e => [e.seq, e.type])).toEqual([[1, "conversation.created"]]);
    const created = json(ev[0].data);
    expect(created).toMatchObject({
      conversation_id: "conv-1",
      conversation_type: "GROUP",
      crypto_model: "archive",
      server_seq: 1,
    });
    expect(
      (created.participants as Record<string, unknown>[]).map(p => [
        p.user_id,
        p.acceptance_status,
      ]),
    ).toEqual([["user-1", "ACCEPTED"]]);
    // No profile rides an event: a name reaches a device as a pulled, encrypted blob.
    expect(created.user_profiles).toBeUndefined();

    // The feed copy is appended in the group's own commit, at
    // the feed's next seq; the owed row is left as the wake sent after it.
    const feeds = all(
      `SELECT topic, seq, type, data FROM events WHERE topic LIKE 'user/%' ORDER BY topic`,
    );
    expect(feeds.map(f => [f.topic, f.seq, f.type])).toEqual([
      ["user/user-1/feed", 1, "conversation.created"],
    ]);
    expect(json(feeds[0].data)).toMatchObject({ conversation_id: "conv-1", server_seq: 1 });
    expect(
      all(`SELECT topic, kind, data FROM fanout_owed WHERE topic LIKE 'user/%' ORDER BY topic`),
    ).toEqual([{ topic: "user/user-1/feed", kind: "wake", data: "" }]);
    // The commit owes the group's own topic its wake, sent by the same drain.
    expect(
      all(`SELECT part, topic, kind, event_type, data FROM fanout_owed WHERE part = '#home'`),
    ).toEqual([
      {
        part: "#home",
        topic: "conversation/conv-1",
        kind: "wake",
        event_type: "conversation.created",
        data: "",
      },
    ]);
    // MUTATION: the invitation push trigger put back on a creation that invites nobody.
    expect(all(`SELECT * FROM fanout_owed WHERE kind = 'publish'`)).toEqual([]);
  });

  test("a public group is archived and holds its slug", () => {
    committed(VECTORS["a public group with its slug"]);

    expect(
      one(
        `SELECT crypto_model, slug, is_public FROM conversations WHERE conversation_id = 'conv-2'`,
      ),
    ).toEqual({
      crypto_model: "archive",
      slug: "a-group",
      is_public: 1,
    });
    expect(all(`SELECT * FROM fanout_owed WHERE kind = 'publish'`)).toEqual([]);
    expect(all(`SELECT part, topic FROM fanout_owed ORDER BY topic`)).toEqual([
      { part: "#home", topic: "conversation/conv-2" },
      { part: expect.any(String), topic: "user/user-1/feed" },
    ]);
  });

  test("a slug another live group holds fails at the slug's own statement, and writes nothing", () => {
    const ops = VECTORS["a slug another live group holds"];

    const r = run(ops);

    expect(r).toEqual({
      failedAt: changeIndex(ops, "UPDATE conversations SET slug"),
      constraint: true,
    });
    expect(all(`SELECT * FROM conversations WHERE conversation_id = 'conv-3'`)).toEqual([]);
    expect(all(`SELECT * FROM idempotency_log`)).toEqual([]);
    expect(all(`SELECT * FROM events`)).toEqual([]);
  });

  test("an id another row holds fails at the conversation's insert — never at its record — and adds nobody to it", () => {
    const ops = VECTORS["an id another row holds"];

    const r = run(ops);

    expect(r).toEqual({
      failedAt: changeIndex(ops, "INSERT INTO conversations"),
      constraint: true,
    });
    expect("failedAt" in r && r.failedAt).toBeGreaterThan(recordIndex(ops));
    expect(
      all(
        `SELECT user_id FROM conversation_participants WHERE conversation_id = 'dm-1' ORDER BY user_id`,
      ),
    ).toEqual([{ user_id: "user-1" }, { user_id: "user-9" }]);
    expect(all(`SELECT * FROM idempotency_log`)).toEqual([]);
    expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
  });

  test("sent again over the first, it fails whole at its record", () => {
    committed(VECTORS["a public group"]);
    const written = all(`SELECT * FROM events`).length;

    expect(run(VECTORS["a public group"])).toEqual({
      failedAt: recordIndex(VECTORS["a public group"]),
      constraint: true,
    });
    // The first send's event and its feed copy, and nothing more.
    expect(written).toBe(2);
    expect(all(`SELECT * FROM events`)).toHaveLength(written);
    expect(all(`SELECT * FROM events WHERE topic = 'conversation/conv-1'`)).toHaveLength(1);
  });
});

/**
 * Whether the group is born is nobody's block. It used to be refused
 * whole when one invitee had blocked the creator, because its genesis
 * named every initial member; it names the creator alone now, and who may be
 * invited is the first admission's question (participant-add). A
 * person's block is the blocker's own sealed record: the server holds no
 * table of them, so no block can reach the creation at all.
 */
describe("no block decides whether a group is born", () => {
  test("the group is born, with its creator alone, and no person's block is on the server", () => {
    // MUTATION: the person-block table restored — a pair at rest on the server.
    expect(all(`SELECT name FROM sqlite_master WHERE name = 'user_blocks'`)).toEqual([]);

    committed(VECTORS["a public group"]);

    // MUTATION: the invitee guard put back — the record says refused.
    expect(one(`SELECT applied FROM idempotency_log`)).toEqual({ applied: 1 });
    expect(
      all(`SELECT user_id FROM conversation_participants WHERE conversation_id = 'conv-1'`),
    ).toEqual([{ user_id: "user-1" }]);
  });
});

/**
 * A group's avatar is measured (storage_stat, before
 * the commit) and COUNTED — charged to its creator at the measured size, and
 * refused in the claim's own commit, at its bound statement, when the group
 * photos charged to the creator would pass oh.GroupAvatarBudgetBytes. One file
 * shown by several of one account's groups is counted once.
 */
describe("a group's avatar is charged to its creator", () => {
  const CID = "QmZr4QqKSbyx7CESSPNhroj32CwYAX7kZ3P43ffxBQbntU";
  const ops = () => VECTORS["a public group with its avatar"];
  const boundIndex = () => changeIndex(ops(), "AND charged_to = ?");
  const budget = () => {
    const args = ops()[boundIndex()].args as number[];
    return Number(args[args.length - 1]);
  };
  const charged = () => {
    const claim = ops().find(o => o.sql.includes("size_bytes, charged_to"));
    return Number((claim?.args as unknown[])[2]);
  };
  // Another group photo, charged to `to`.
  const photo = (bytes: number, to = "user-1") =>
    db
      .prepare(
        `INSERT INTO avatar_files (cid, owner, size_bytes, charged_to) VALUES ('QmOther', 'conversation:theirs', ?, ?)`,
      )
      .run(bytes, to);

  test("claimed once, at its measured size, charged to the creator", () => {
    committed(ops());
    expect(all(`SELECT cid, owner, size_bytes, charged_to FROM avatar_files`)).toEqual([
      { cid: CID, owner: "conversation:conv-4", size_bytes: charged(), charged_to: "user-1" },
    ]);
  });

  test("within the group photos' bound with it, the group is born", () => {
    photo(budget() - charged());
    committed(ops());
    expect(one(`SELECT COUNT(*) AS n FROM conversations WHERE conversation_id = 'conv-4'`)).toEqual(
      {
        n: 1,
      },
    );
  });

  test("one byte past the bound fails at the bound's statement, on a key, and writes nothing", () => {
    photo(budget() - charged() + 1);
    // MUTATION: the bound's statement dropped.
    expect(run(ops())).toEqual({ failedAt: boundIndex(), constraint: true });
    expect(all(`SELECT * FROM avatar_files WHERE cid != 'QmOther'`)).toEqual([]);
    expect(all(`SELECT * FROM conversations WHERE conversation_id = 'conv-4'`)).toEqual([]);
  });

  test("a file another group of the creator already shows is counted once", () => {
    db.prepare(
      `INSERT INTO avatar_files (cid, owner, size_bytes, charged_to) VALUES (?, 'conversation:mine', ?, 'user-1')`,
    ).run(CID, charged());
    photo(budget() - charged());
    // MUTATION: the sum counting each group's row — the same file twice, past the bound.
    committed(ops());
  });

  test("a photo charged to another account is not this creator's", () => {
    photo(budget(), "user-2");
    committed(ops());
  });

  test("a full storage quota does not refuse a group photo: it is not the account's storage", () => {
    db.prepare(
      `INSERT INTO attachment_reservations (attachment_id, user_id, sealed_bytes, expires_at, created_at)
       VALUES ('r-1', 'user-1', ?, ?, 0)`,
    ).run(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    db.prepare(
      `INSERT INTO file_claims (file_id, user_id, attachment_id, size_bytes, claimed_min, expires_min)
       VALUES ('f-1', 'user-1', 'a-1', ?, 0, 0)`,
    ).run(Number.MAX_SAFE_INTEGER);
    // MUTATION: the bound read from the storage quota again.
    committed(ops());
  });
});

describe("the public groups an account owns are held to its plan in the creation's commit", () => {
  const ops = () => VECTORS["a public group"];
  const boundIndex = () => changeIndex(ops(), "is_public = 1");
  const limit = () => {
    const args = ops()[boundIndex()].args as number[];
    return Number(args[args.length - 1]);
  };
  /** `n` live public groups user-1 created, and some that must not count. */
  const owned = (n: number) => {
    const add = db.prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status, is_public)
       VALUES (?, 'GROUP', ?, 't', 't', ?, ?)`,
    );
    for (let i = 0; i < n; i++) add.run(`owned-${i}`, "user-1", "ACTIVE", 1);
    // Not counted: a deleted group, someone else's.
    add.run("deleted-1", "user-1", "DELETED", 1);
    add.run("theirs-2", "user-9", "ACTIVE", 1);
    db.exec(`UPDATE conversations SET deleted_at = 't' WHERE conversation_id = 'deleted-1'`);
  };

  test("the last place is taken; one past it fails at the limit's statement, on a key, writing nothing", () => {
    expect(limit()).toBe(50);
    owned(limit() - 1);
    committed(ops());
  });

  test("one past the plan's limit is refused, and nothing of the group is written", () => {
    owned(limit());
    // MUTATION: the statement dropped — a paid account creates without end.
    // MUTATION: deleted or other accounts' groups counted — refused before the limit.
    expect(run(ops())).toEqual({ failedAt: boundIndex(), constraint: true });
    expect(
      all(`SELECT conversation_id FROM conversations WHERE conversation_id = 'conv-1'`),
    ).toEqual([]);
  });
});
