/**
 * reaction.remove's commit, EXECUTED.
 *
 * The exact statements serverless/reaction-remove commits — written to
 * tests/vectors/reaction-remove-ops.json by its vectors_test.go — run against
 * a real SQLite with db/schema.server.sql, after and before reaction.add's own.
 *
 * What each case holds is the rule: a removal keeps the row, removed, at the
 * seq of its own event — so the snapshot and the history page, which carry the
 * rows as they are, tell a device that missed the event that the reaction is
 * gone — and a later add sets it back, at its own.
 *
 * And across two devices of one account: a user holds ONE
 * reaction per message, so an add and a remove overwrite it — each is taken
 * only from a device that knew the last add or remove of that user's reaction
 * there, or that made it. A stale one is refused `stale_write` and writes
 * nothing. A change of emoji on one device (a remove and an add, one base) is
 * that device's own next word, and applies.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
/** The reactions' ids as the vectors send them — UUIDs (reaction-add). */
const R1 = "00000000-0000-4000-8000-000000000001";
const R2 = "00000000-0000-4000-8000-000000000002";

interface Op {
  kind: "exec" | "query";
  sql: string;
  args?: unknown[];
}
const vectors = (file: string) =>
  Object.fromEntries(
    (
      JSON.parse(readFileSync(join(ROOT, "tests", "vectors", file), "utf8")) as {
        name: string;
        ops: Op[];
      }[]
    ).map(v => [v.name, v.ops]),
  );
const ADD = vectors("reaction-add-ops.json");
const REMOVE = vectors("reaction-remove-ops.json");

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, content_type, sent_at)
           VALUES ('m-1', 'c-1', 'user-2', 'x', 'TEXT', 't'), ('m-own', 'c-1', 'user-1', 'x', 'TEXT', 't')`);
  // The conversation and its members: every write here is an accepted,
  // current member's, judged in the commit.
  db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status)
           VALUES ('c-1', 'GROUP', 'user-1', 't', 't', 'ACTIVE');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
           VALUES ('c-1:user-1', 'c-1', 'user-1', 'ADMIN', 't', 'ACCEPTED'),
                  ('c-1:user-2', 'c-1', 'user-2', 'MEMBER', 't', 'ACCEPTED');`);
});
afterEach(() => db.close());

type Rows = Record<string, unknown>[];

/** One commit, as the host runs it: every statement in one transaction, rolled
 *  back whole when one fails — and then the index of the one that failed, and
 *  whether it broke a constraint (Orama's CONSTRAINT_VIOLATION). */
function run(ops: Op[]): { reads: Rows[] } | { failedAt: number; constraint: boolean } {
  const reads: Rows[] = [];
  db.exec("BEGIN");
  for (const [i, op] of ops.entries()) {
    try {
      const st = db.prepare(op.sql);
      const args = (op.args ?? []) as never[];
      if (op.kind === "query") reads.push(st.all(...args) as Rows);
      else st.run(...args);
    } catch (e) {
      db.exec("ROLLBACK");
      return { failedAt: i, constraint: /constraint failed/.test(String(e)) };
    }
  }
  db.exec("COMMIT");
  return { reads };
}

const committed = (ops: Op[]) => {
  const r = run(ops);
  if ("failedAt" in r) throw new Error(`statement ${r.failedAt} failed`);
  return r.reads;
};
const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...(args as never[])) as Rows;
const one = (sql: string, ...args: unknown[]) => all(sql, ...args)[0];
const json = (v: unknown) => JSON.parse(String(v)) as Record<string, unknown>;

const reaction = () =>
  one(
    `SELECT reaction_id, emoji, removed, server_seq FROM message_reactions WHERE message_id = 'm-1' AND user_id = 'user-1'`,
  );
const lastEvent = (type: string) =>
  one(
    `SELECT seq, data FROM events WHERE topic = 'conversation/c-1' AND type = ? ORDER BY seq DESC LIMIT 1`,
    type,
  );

describe("reaction.remove", () => {
  test("keeps the row, removed and blank, at the seq of its own event", () => {
    committed(ADD["react r-1"]);
    committed(REMOVE["unreact r-1"]);

    // MUTATION: the row deleted (the old removal) — nothing left for the
    // snapshot to say; or its seq left at the add's — a device holding the
    // add at that seq takes the removal for no newer. Or the emoji kept — the
    // server holds, and every page serves, what a user took back.
    const removal = lastEvent("reaction.removed");
    expect(reaction()).toEqual({
      reaction_id: R1,
      emoji: "",
      removed: 1,
      server_seq: removal?.seq,
    });
    expect(json(removal?.data).server_seq).toBe(removal?.seq);
  });

  test("a later add sets it back, at its own seq", () => {
    committed(ADD["react r-1"]);
    committed(REMOVE["unreact r-1"]);
    committed(ADD["react r-2"]);

    // MUTATION: the add's conflict update without `removed = 0` — the new
    // reaction stays hidden as removed, on the server and in every snapshot.
    const added = lastEvent("reaction.added");
    expect(reaction()).toEqual({
      reaction_id: R2,
      emoji: "🔥",
      removed: 0,
      server_seq: added?.seq,
    });
  });

  test("a removal with no reaction to remove writes no row", () => {
    committed(REMOVE["unreact r-1"]);

    expect(all(`SELECT * FROM message_reactions`)).toEqual([]);
    expect(lastEvent("reaction.removed")).toBeDefined();
  });

  test("the catch-up pages' read hands back the removed row", () => {
    committed(ADD["react r-1"]);
    committed(REMOVE["unreact r-1"]);

    const [read] = REMOVE["pages read m-1"];
    const rows = db.prepare(read.sql).all(...((read.args ?? []) as never[])) as Rows;

    // MUTATION: the pages' read filtering `removed = 0` — a device that missed
    // the removal and catches up from the snapshot keeps the reaction for good.
    expect(rows.map(r => [r.reaction_id, r.removed])).toEqual([[R1, 1]]);
  });
});

describe("a user's reaction across two devices", () => {
  const recordOf = (reads: Rows[]) => reads[reads.length - 1][0];
  const decision = () =>
    all(
      `SELECT kind, entity, field, device, server_seq FROM state_decisions
        WHERE topic = 'conversation/c-1'`,
    );

  /** A reacts 👍 (seq 1) and changes it to ❤️ — a remove and an add decided
   *  together, both at base 1 (seqs 2 and 3). */
  const aChangesToHeart = () => {
    committed(ADD["A adds 👍 at base 0"]);
    committed(REMOVE["A removes at base 1"]);
    const reads = committed(ADD["A adds ❤️ at base 1"]);
    // The add, its base below the remove's seq, is A's own next word: applied.
    expect(recordOf(reads)).toMatchObject({ applied: 1 });
  };

  test("A changes 👍 to ❤️; B's remove of the 👍 it saw is refused, and the ❤️ stays", () => {
    aChangesToHeart();
    expect(reaction()).toMatchObject({ emoji: "❤️", removed: 0, server_seq: 3 });

    const reads = committed(REMOVE["B removes at base 1"]);

    expect(recordOf(reads)).toMatchObject({ applied: 0 });
    expect(json(recordOf(reads).answer)).toEqual({
      result: null,
      error: {
        code: "CONFLICT",
        message: "stale_write",
        retryable: false,
        details: {
          reason: "stale_write",
          topic: "conversation/c-1",
          base_seq: 1,
          server_seq: 3,
          restore: null,
        },
      },
    });
    // MUTATION: the decision guard dropped — the remove takes the ❤️ it never saw.
    expect(reaction()).toMatchObject({ emoji: "❤️", removed: 0, server_seq: 3 });
    expect(lastEvent("reaction.removed")?.seq).toBe(2);
    expect(all(`SELECT next_seq FROM event_seq WHERE topic = 'conversation/c-1'`)).toEqual([
      { next_seq: 3 },
    ]);
    expect(decision()).toEqual([
      { kind: "reaction", entity: "m-1", field: "user-1", device: "did-A", server_seq: 3 },
    ]);
  });

  test("an add is judged the same way: B's 🔥, decided on the 👍, is refused", () => {
    aChangesToHeart();

    const reads = committed(ADD["B adds 🔥 at base 1"]);

    expect(recordOf(reads)).toMatchObject({ applied: 0 });
    expect(reaction()).toMatchObject({ emoji: "❤️" });
  });

  test("a device that had read the last decision is taken, and becomes the decision", () => {
    aChangesToHeart();

    const reads = committed(ADD["B adds 🔥 at base 3"]);

    expect(recordOf(reads)).toMatchObject({ applied: 1 });
    expect(reaction()).toMatchObject({ emoji: "🔥", removed: 0, server_seq: 4 });
    expect(decision()).toEqual([expect.objectContaining({ device: "did-B", server_seq: 4 })]);
  });
});

describe("the remover's right, judged in the commit", () => {
  test("a member removed after the early read takes nothing away and is told so", () => {
    committed(ADD["react r-1"]);
    db.exec(`UPDATE conversation_participants SET left_at = 't2' WHERE user_id = 'user-1'`);

    const reads = committed(REMOVE["unreact r-1"]);

    const error = json(reads[reads.length - 1][0]?.answer).error as { details: { reason: string } };
    expect(error.details.reason).toBe("not_a_participant");
    expect(reaction()).toMatchObject({ emoji: "👍", removed: 0 });
    expect(all(`SELECT type FROM events WHERE type = 'reaction.removed'`)).toEqual([]);
  });
});
