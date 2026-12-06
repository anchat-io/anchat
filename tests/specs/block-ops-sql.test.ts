/**
 * The server's block statements, EXECUTED (tickets 3173, 3179).
 *
 * The Go tests hold the shape of each commit; text cannot show what the SQL
 * does. These run the exact statements the functions commit — written to
 * tests/vectors/ by serverless/oramahost/blocks_vectors_test.go and
 * serverless/block-group/vectors_test.go, which fail when the code stops
 * producing them — against a real SQLite with db/schema.server.sql, in the
 * orders and repetitions the transport really produces.
 *
 * The one kind the server still holds is a GROUP block: a person's own block is
 * the blocker's account record, and a person's CALLS block is the record `call-block` and the
 * door flag `rings`, so the pair cases here are group blocks.
 *
 * A block is ONE row per (owner, target) and its memory one decision row per
 * pair, judged by `base_seq` like a mute (decisions.go): a late block of a pair
 * another device unblocked since is refused `stale_write`, whatever the age of
 * the op — which is why no tombstone is kept, and why the table is bounded by
 * pairs, not by cycles.
 */
import { createHash } from "node:crypto";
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
const load = (file: string): Record<string, Op[]> =>
  Object.fromEntries(
    (
      JSON.parse(readFileSync(join(ROOT, "tests", "vectors", file), "utf8")) as {
        name: string;
        ops: Op[];
      }[]
    ).map(v => [v.name, v.ops]),
  );
const BLOCK = load("block-ops.json");
const GROUP = load("block-group-ops.json");

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  for (const u of ["V", "B", "X", "C"]) {
    db.prepare(`INSERT INTO users (user_id, created_at, updated_at) VALUES (?, 't', 't')`).run(u);
  }
  db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
           VALUES ('conv-1', 'GROUP', 'X', 't', 't'), ('conv-dead', 'GROUP', 'X', 't', 't');
           UPDATE conversations SET status = 'DELETED' WHERE conversation_id = 'conv-dead';`);
});
afterEach(() => db.close());

/** What a block change answers: its record's answer, as the commit built it
 *  (oramahost.BlockAnswer) — or, for a send of a request made already, the
 *  answer its record holds (`replayed`). */
interface Answer {
  result: Record<string, unknown> | null;
  error?: { code: string; message: string; details: Record<string, unknown> };
  replayed?: true;
}

/** Run one commit, as the host does: every statement, in one transaction,
 *  rolled back whole when one fails. A commit that fails at its record's insert
 *  is a request made already: nothing of it is written, and
 *  it is answered from the record it raced into. */
function run(ops: Op[]): Answer {
  const reads: Record<string, unknown>[][] = [];
  db.exec("BEGIN");
  for (const op of ops) {
    const st = db.prepare(op.sql);
    const args = (op.args ?? []) as never[];
    try {
      if (op.kind === "query") reads.push(st.all(...args) as Record<string, unknown>[]);
      else st.run(...args);
    } catch (e) {
      db.exec("ROLLBACK");
      if (!op.sql.includes("INSERT INTO idempotency_log") || !/constraint failed/.test(String(e)))
        throw e;
      const rec = db.prepare(`SELECT answer FROM idempotency_log WHERE key = ?`).get(args[0]) as {
        answer: string;
      };
      return { ...(JSON.parse(rec.answer) as Answer), replayed: true };
    }
  }
  db.exec("COMMIT");
  const record = reads[reads.length - 1][0] as { answer: string };
  return JSON.parse(record.answer) as Answer;
}

/** The same commit under another request key — one more cycle of a pair. */
function again(ops: Op[], suffix: string): Op[] {
  const key = ops.find(o => o.sql.includes("INSERT INTO idempotency_log"))!.args![0];
  return ops.map(o => ({
    ...o,
    args: o.args?.map(a => (a === key ? `${String(key)}#${suffix}` : a)),
  }));
}

/** block.group's own word on the member, as its commit built it. */
const groupBlock = (name: string) => run(GROUP[name]).result?.membership;
const block = (name: string) => run(BLOCK[name]);

const standing = () =>
  db
    .prepare(`SELECT user_id AS o, conversation_id AS t FROM group_blocks ORDER BY 1, 2`)
    .all()
    .map(r => `${r.o}>${r.t}`);
const decisions = () =>
  db
    .prepare(
      `SELECT kind, entity, user_id, device, server_seq FROM state_decisions ORDER BY 1, 2, 3`,
    )
    .all() as {
    kind: string;
    entity: string;
    user_id: string;
    device: string;
    server_seq: number;
  }[];
const events = () =>
  db
    .prepare(
      `SELECT topic, type, json_extract(data, '$.server_seq') AS seq FROM events ORDER BY rowid`,
    )
    .all() as { topic: string; type: string; seq: number | null }[];
const topics = () => events().map(e => e.topic);
const seqOf = (topic: string) =>
  (
    db.prepare(`SELECT next_seq FROM event_seq WHERE topic = ?`).get(topic) as
      { next_seq: number } | undefined
  )?.next_seq ?? null;

describe("a pair's block, any number of times", () => {
  it("a block, its retry, its unblock and the unblock's retry", () => {
    block("A blocks group conv-1");
    expect(block("A blocks group conv-1").replayed).toBe(true);
    expect(standing()).toEqual(["V>conv-1"]);
    expect(topics()).toEqual(["user/V/blocks"]);

    block("A unblocks group conv-1");
    expect(block("A unblocks group conv-1").replayed).toBe(true);
    expect(standing()).toEqual([]);
    expect(topics()).toEqual(["user/V/blocks", "user/V/blocks"]);
  });

  it("a hundred cycles leave one decision, and at most one row", () => {
    const blockOps = BLOCK["A blocks group conv-1"];
    const unblockOps = BLOCK["A unblocks group conv-1 before reading its own block"];
    for (let i = 0; i < 100; i++) {
      run(again(blockOps, `b${i}`));
      expect(standing()).toEqual(["V>conv-1"]);
      run(again(unblockOps, `u${i}`));
      expect(standing()).toEqual([]);
    }
    // MUTATION: a tombstone (or a decision) per cycle — the table that grew for ever.
    expect(decisions()).toEqual([
      { kind: "block-group", entity: "conv-1", user_id: "V", device: "dev-A", server_seq: 200 },
    ]);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM group_blocks`).get()).toEqual({ n: 0 });
  });

  it("the group is told nothing: only the owner's blocks topic moves", () => {
    block("A blocks group conv-1");
    block("A unblocks group conv-1");
    // MUTATION: a copy on the group's topic — its members told who blocked it.
    expect(topics()).toEqual(["user/V/blocks", "user/V/blocks"]);
    expect(seqOf("conversation/conv-1")).toBeNull();
  });

  it("another owner's block of the same group is another value", () => {
    block("A blocks group conv-1");
    block("X blocks group conv-1");
    block("X unblocks group conv-1");
    expect(standing()).toEqual(["V>conv-1"]);
    expect(decisions().map(d => `${d.user_id}>${d.entity}@${d.server_seq}`)).toEqual([
      "V>conv-1@1",
      "X>conv-1@2",
    ]);
  });
});

// The ticket's own case, executed: a decision made without knowing the pair's
// last change is refused by name, however long it was held.
describe("two devices of one account", () => {
  const staleOf = (a: Answer) => a.error?.details;

  it("B blocks offline, A had unblocked: B's block is refused stale, nothing written, no seq spent", () => {
    block("A blocks group conv-1");
    block("A unblocks group conv-1");
    const eventsBefore = events().length;
    const answer = block("device 2 blocks group conv-1, offline since before the unblock");
    // MUTATION: the guard dropped — the late block lands and the pair is blocked again.
    expect(answer.error).toMatchObject({ code: "CONFLICT", message: "stale_write" });
    expect(staleOf(answer)).toMatchObject({
      reason: "stale_write",
      topic: "user/V/blocks",
      base_seq: 0,
      server_seq: 2,
    });
    expect(standing()).toEqual([]);
    expect(events()).toHaveLength(eventsBefore);
    expect(seqOf("user/V/blocks")).toBe(2);
    // The decision still stands as A's.
    expect(decisions()).toEqual([
      { kind: "block-group", entity: "conv-1", user_id: "V", device: "dev-A", server_seq: 2 },
    ]);
    // Said once, and the same on every send.
    expect(block("device 2 blocks group conv-1, offline since before the unblock").replayed).toBe(
      true,
    );
  });

  it("B had read the unblock: its block lands", () => {
    block("A blocks group conv-1");
    block("A unblocks group conv-1");
    const answer = block("device 2 blocks group conv-1, having read the unblock");
    expect(answer.error).toBeUndefined();
    expect(answer.result).toMatchObject({ state: "active", server_seq: 3 });
    expect(standing()).toEqual(["V>conv-1"]);
    expect(decisions()[0]).toMatchObject({ device: "dev-B", server_seq: 3 });
  });

  it("B unblocks offline, A had blocked again: B's unblock is refused stale and the pair stays blocked", () => {
    block("A blocks group conv-1");
    block("A unblocks group conv-1");
    block("A blocks group conv-1 again, knowing the unblock");
    const eventsBefore = events().length;
    const answer = block("device 2 unblocks group conv-1, offline since before the re-block");
    expect(answer.error).toMatchObject({ code: "CONFLICT", message: "stale_write" });
    expect(staleOf(answer)).toMatchObject({ topic: "user/V/blocks", base_seq: 1, server_seq: 3 });
    expect(standing()).toEqual(["V>conv-1"]);
    expect(events()).toHaveLength(eventsBefore);
  });

  it("B unblocks having read the block: it lands", () => {
    block("A blocks group conv-1");
    block("A unblocks group conv-1");
    block("A blocks group conv-1 again, knowing the unblock");
    // dev-B read the block at 3.
    const answer = block("device 2 unblocks group conv-1, having read the block");
    expect(answer.result).toMatchObject({ state: "ended", server_seq: 4 });
    expect(standing()).toEqual([]);
  });

  it("a decider's own decisions are never held against it: A unblocks before reading its own block", () => {
    block("A blocks group conv-1");
    const answer = block("A unblocks group conv-1 before reading its own block");
    // MUTATION: the decider not excluded — A's second word refused as stale against its first.
    expect(answer.error).toBeUndefined();
    expect(answer.result).toMatchObject({ state: "ended", server_seq: 2 });
    expect(standing()).toEqual([]);
  });

  it("the memory is the pair's, not the instance's: a refused block is refused whenever it arrives", () => {
    block("A blocks group conv-1");
    block("A unblocks group conv-1");
    // Years pass: nothing is pruned, nothing depends on the op's age.
    db.exec(`UPDATE idempotency_log SET created_at = 0`);
    expect(
      block("device 2 blocks group conv-1, offline since before the unblock").error,
    ).toMatchObject({
      message: "stale_write",
    });
  });
});

// The conversion of devnet's instances (migration 0184) seeds the decisions; a late write that
// did not know the pair's last change is refused against a seeded one the same way.
describe("a decision seeded by the migration", () => {
  it("refuses a device that had not read the pair's last change, and admits one that had", () => {
    db.exec(`INSERT INTO state_decisions (topic, kind, entity, field, user_id, device, server_seq)
             VALUES ('user/V/blocks', 'block-group', 'conv-1', '', 'V', '', 9)`);
    expect(
      block("device 2 blocks group conv-1, offline since before the unblock").error,
    ).toMatchObject({
      message: "stale_write",
    });
    expect(standing()).toEqual([]);
    db.exec(`DELETE FROM state_decisions; INSERT INTO state_decisions
             (topic, kind, entity, field, user_id, device, server_seq)
             VALUES ('user/V/blocks', 'block-group', 'conv-1', '', 'V', '', 2)`);
    // base 2 is at the decision: it had read it.
    expect(block("device 2 blocks group conv-1, having read the unblock").error).toBeUndefined();
  });
});

describe("what a block names must exist", () => {
  it("no block of a deleted group: refused by name, no seq spent", () => {
    const group = block("V blocks deleted group conv-dead");
    expect(group.error).toMatchObject({
      code: "NOT_FOUND",
      details: { reason: "block_target_gone" },
    });
    expect(standing()).toEqual([]);
    expect(events()).toEqual([]);
    // MUTATION: the target outside the guard — a seq allocated for a block that announces nothing.
    expect(seqOf("user/V/blocks")).toBeNull();
    expect(decisions()).toEqual([]);
  });

  it("an unblock of what is gone needs no target: it applies, and tells nobody else", () => {
    const answer = block("V unblocks deleted group conv-dead");
    expect(answer.result).toMatchObject({ state: "ended", server_seq: 1 });
    expect(topics()).toEqual(["user/V/blocks"]);
  });
});

describe("a group block and its leave", () => {
  const seedMember = (rowSeq: number | null) => {
    db.exec(`INSERT INTO event_seq (topic, next_seq) VALUES ('conversation/conv-1', 10)`);
    db.prepare(
      `INSERT INTO conversation_participants
         (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, server_seq, ghost_trail_exempt)
       VALUES ('p1', 'conv-1', 'V', 'MEMBER', 'PENDING', 't', ?, 1)`,
    ).run(rowSeq);
    db.exec(`INSERT INTO conversation_privacy_exceptions (conversation_id, user_id, ghost_trail_exempt, updated_at)
             VALUES ('conv-1', 'V', 1, 't')`);
  };
  const member = () =>
    db
      .prepare(
        `SELECT left_at IS NOT NULL AS left, server_seq, ghost_trail_exempt FROM conversation_participants`,
      )
      .get() as {
      left: number;
      server_seq: number | null;
      ghost_trail_exempt: number;
    };
  const role = () =>
    db.prepare(`SELECT role, left_at IS NOT NULL AS left FROM conversation_participants`).get() as {
      role: string;
      left: number;
    };
  const exceptions = () =>
    (db.prepare(`SELECT COUNT(*) AS n FROM conversation_privacy_exceptions`).get() as { n: number })
      .n;
  // The key oramahost stores for (op, caller, request key): RecordKey,
  // `<op>:<hex sha256 of the length-prefixed caller and key>`. The
  // block's caller in the vectors is "V".
  const stored = (op: string, key: string) =>
    `${op}:${createHash("sha256").update(`1:V${key.length}:${key}`).digest("hex")}`;
  const committed = () =>
    db
      .prepare(`SELECT key FROM idempotency_log`)
      .all()
      .map(r => r.key);

  // The block records the group's name once, when it
  // is made, and only a name the person could already see — a public group's,
  // or one they had a row in. Never a rename after.
  describe("the name the block records", () => {
    const nameOf = () =>
      (
        db
          .prepare(
            `SELECT name FROM group_blocks WHERE user_id = 'V' AND conversation_id = 'conv-1'`,
          )
          .get() as {
          name: string | null;
        }
      ).name;
    const name = (n: string, isPublic = 0) =>
      db
        .prepare(
          `UPDATE conversations SET name = ?, is_public = ? WHERE conversation_id = 'conv-1'`,
        )
        .run(n, isPublic);

    it("an invitation's group: its name", () => {
      seedMember(4);
      name("Hikers");
      groupBlock("saw seq 4");
      expect(nameOf()).toBe("Hikers");
    });

    it("a private group the person had no row in: no name", () => {
      name("Secret plans");
      groupBlock("no row");
      expect(standing()).toEqual(["V>conv-1"]);
      expect(nameOf()).toBeNull();
    });

    it("a public group: its name, row or not", () => {
      name("Open hikes", 1);
      groupBlock("no row");
      expect(nameOf()).toBe("Open hikes");
    });
  });

  it("the row the device saw: it leaves, at the commit's seq, and its exceptions end", () => {
    seedMember(4);
    expect(groupBlock("saw seq 4")).toBe("left");
    expect(member()).toEqual({ left: 1, server_seq: 11, ghost_trail_exempt: 0 });
    expect(exceptions()).toBe(0);
    expect(standing()).toEqual(["V>conv-1"]);
    // One record, the request's own; the leave's mark did not outlive its commit.
    expect(committed()).toEqual([stored("block.group", "GB1")]);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM commit_marks`).get()).toEqual({ n: 0 });
  });

  // The block is a decision on the pair; a stale one leaves nobody.
  it("a group block that did not know the pair's last change is refused, and leaves nobody", () => {
    seedMember(4);
    db.exec(`INSERT INTO state_decisions (topic, kind, entity, field, user_id, device, server_seq)
             VALUES ('user/V/blocks', 'block-group', 'conv-1', '', 'V', 'dev-other', 20)`);
    const answer = run(GROUP["saw seq 4"]);
    // MUTATION: the leave not held to the commit's guard — the member leaves a group the block never blocked.
    expect(answer.error).toMatchObject({ code: "CONFLICT", message: "stale_write" });
    expect(member()).toEqual({ left: 0, server_seq: 4, ghost_trail_exempt: 1 });
    expect(exceptions()).toBe(1);
    expect(standing()).toEqual([]);
    expect(events()).toEqual([]);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM fanout_owed`).get()).toEqual({ n: 0 });
  });

  it("a row that moved since: the leave is stale and changes nothing; the block stands", () => {
    seedMember(12);
    expect(groupBlock("saw seq 4")).toBe("still_in");
    // Members read the conversation's seq: a block that left nobody moves none.
    expect(seqOf("conversation/conv-1")).toBe(10);
    expect(member()).toEqual({ left: 0, server_seq: 12, ghost_trail_exempt: 1 });
    expect(exceptions()).toBe(1);
    expect(standing()).toEqual(["V>conv-1"]);
    expect(events().filter(e => e.topic !== "user/V/blocks")).toEqual([]); // no word that it left
  });

  // "already out" is not "still in" — and not a leave of this change.
  it("a member already out: no leave, and no record that this change left", () => {
    seedMember(4);
    db.exec(`UPDATE conversation_participants SET left_at = 'before'`);
    expect(groupBlock("saw seq 4")).toBe("not_member");
    expect(member().server_seq).toBe(4);
  });

  it("its own row still pending: the leave holds", () => {
    seedMember(12);
    run(GROUP["own row pending"]);
    expect(member().left).toBe(1);
  });

  // Two deliveries of one block, both past the record check
  // before either commits; the member returns between the two commits. The
  // second fails whole on the first's record — it removes nobody again, and is
  // answered as the first was.
  it("a second delivery does not ride the first's leave", () => {
    seedMember(4);
    expect(groupBlock("saw seq 4")).toBe("left");
    db.exec(`UPDATE conversation_participants SET left_at = NULL, server_seq = 12, ghost_trail_exempt = 1;
             UPDATE event_seq SET next_seq = 12 WHERE topic = 'conversation/conv-1';
             INSERT INTO conversation_privacy_exceptions (conversation_id, user_id, ghost_trail_exempt, updated_at)
             VALUES ('conv-1', 'V', 1, 't');`);
    const again = run(GROUP["saw seq 4"]);
    expect(again.replayed).toBe(true);
    expect(again.result?.membership).toBe("left");
    expect(member()).toEqual({ left: 0, server_seq: 12, ghost_trail_exempt: 1 });
    expect(exceptions()).toBe(1);
  });

  it("an ADMIN who blocks the group leaves it a MEMBER", () => {
    seedMember(4);
    db.exec(`UPDATE conversation_participants SET role = 'ADMIN', acceptance_status = 'ACCEPTED'`);

    run(GROUP["saw seq 4"]);

    expect(role()).toEqual({ role: "MEMBER", left: 1 });
  });

  it("a block that does not leave (no row on the device) changes no role", () => {
    seedMember(12);
    db.exec(`UPDATE conversation_participants SET role = 'ADMIN', acceptance_status = 'ACCEPTED'`);

    run(GROUP["no row"]);

    expect(role()).toEqual({ role: "ADMIN", left: 0 });
  });

  it("no row on the device: there was nothing it meant to leave", () => {
    seedMember(12);
    run(GROUP["no row"]);
    expect(member().left).toBe(0);
    expect(standing()).toEqual(["V>conv-1"]);
  });
});

// The answer is built in the commit, from the seq it allocated.
describe("what a block change answers", () => {
  it("a block it applied: active, at its seq — and every send of it the same", () => {
    const first = block("A blocks group conv-1");
    expect(first.result).toMatchObject({ state: "active", server_seq: 1 });
    expect(first.result).not.toHaveProperty("block_id");
    const again = block("A blocks group conv-1");
    expect(again.replayed).toBe(true);
    expect(again.result).toEqual(first.result);
  });

  it("only what was written is woken: a block owes its two wakes, a refusal and a retry none", () => {
    const wakes = () =>
      db
        .prepare(`SELECT topic FROM fanout_owed WHERE kind = 'wake' ORDER BY topic`)
        .all()
        .map(r => r.topic);
    block("A blocks group conv-1");
    expect(wakes()).toEqual(["user/V/blocks"]);
    db.exec(`DELETE FROM fanout_owed`);
    block("A blocks group conv-1"); // a retry
    block("V blocks deleted group conv-dead");
    expect(wakes()).toEqual([]);
  });
});

describe("a group block's departure reaches everyone it must, rooms included", () => {
  it("the conversation's event at the leave's seq, a copy to every participant's feed, the admins' requests, and the rooms left", () => {
    db.exec(`INSERT INTO event_seq (topic, next_seq) VALUES ('conversation/conv-1', 10);
             INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
             VALUES ('room-1', 'CHANNEL', 'X', 't', 't');
             INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
             VALUES ('r1', 'room-1', 'conv-1', 'one', 'X', 't');
             INSERT INTO conversation_participants
               (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, server_seq)
             VALUES ('p1', 'conv-1', 'V', 'MEMBER', 'ACCEPTED', 't', 4),
                    ('p2', 'conv-1', 'X', 'OWNER', 'ACCEPTED', 't', 1),
                    ('p3', 'room-1', 'V', 'MEMBER', 'ACCEPTED', 't', 1);`);

    expect(groupBlock("saw seq 4")).toBe("left");

    expect(
      db
        .prepare(
          `SELECT topic, seq, type FROM events WHERE type = 'participant.removed' AND topic LIKE 'conversation/%' ORDER BY topic`,
        )
        .all(),
    ).toEqual([
      { topic: "conversation/conv-1", seq: 11, type: "participant.removed" },
      { topic: "conversation/room-1", seq: 1, type: "participant.removed" },
    ]);
    expect(
      db
        .prepare(
          `SELECT left_at IS NOT NULL AS left FROM conversation_participants WHERE participant_id = 'p3'`,
        )
        .get(),
    ).toEqual({ left: 1 });
    // The copies are appended in the leave's own commit: each
    // owed row is left as the wake sent after it.
    const owed = db
      .prepare(`SELECT topic, kind, event_type FROM fanout_owed ORDER BY kind, topic, event_type`)
      .all() as { topic: string; kind: string; event_type: string }[];
    expect(owed.map(o => `${o.kind}|${o.topic}|${o.event_type}`)).toEqual([
      "wake|conversation/conv-1|participant.removed",
      "wake|conversation/room-1|participant.removed",
      "wake|user/V/blocks|group.blocked",
      "wake|user/V/feed|participant.removed-self",
      "wake|user/V/feed|participant.removed-self",
      "wake|user/X/feed|participant.removed",
      "wake|user/X/requests|participant.removed",
    ]);
  });

  it("an admin whose own membership is still pending hears nothing of the leave in their requests", () => {
    db.exec(`INSERT INTO event_seq (topic, next_seq) VALUES ('conversation/conv-1', 10);
             INSERT INTO conversation_participants
               (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, server_seq)
             VALUES ('p1', 'conv-1', 'V', 'MEMBER', 'ACCEPTED', 't', 4),
                    ('p2', 'conv-1', 'X', 'OWNER', 'ACCEPTED', 't', 1),
                    ('p4', 'conv-1', 'C', 'ADMIN', 'PENDING', 't', 2);`);

    expect(groupBlock("saw seq 4")).toBe("left");

    const requests = db
      .prepare(`SELECT DISTINCT topic FROM fanout_owed WHERE topic LIKE 'user/%/requests'`)
      .all()
      .map(r => r.topic);
    expect(requests).toEqual(["user/X/requests"]);
  });

  it("another's open join request among the participants hears nothing of a member's departure", () => {
    db.exec(`INSERT INTO event_seq (topic, next_seq) VALUES ('conversation/conv-1', 10);
             INSERT INTO conversation_participants
               (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, server_seq, requested_by)
             VALUES ('p1', 'conv-1', 'V', 'MEMBER', 'ACCEPTED', 't', 4, NULL),
                    ('p2', 'conv-1', 'X', 'OWNER', 'ACCEPTED', 't', 1, NULL),
                    ('p4', 'conv-1', 'B', 'MEMBER', 'PENDING', 't', 2, 'B');`);

    expect(groupBlock("saw seq 4")).toBe("left");

    // MUTATION: every row still in (`o.left_at IS NULL` alone) — a requester
    // never admitted hears of the group's roster (oh.ParticipantFeeds).
    expect(
      db.prepare(`SELECT DISTINCT topic FROM fanout_owed WHERE topic LIKE 'user/B/%'`).all(),
    ).toEqual([]);
    expect(
      db.prepare(`SELECT COUNT(*) AS n FROM events WHERE topic = 'group/conv-1/admins'`).get(),
    ).toEqual({ n: 0 });
  });

  it("a requester who blocks the group withdraws the request on the admins' topic alone", () => {
    db.exec(`INSERT INTO event_seq (topic, next_seq) VALUES ('conversation/conv-1', 10);
             INSERT INTO conversation_participants
               (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, server_seq, requested_by)
             VALUES ('p1', 'conv-1', 'V', 'MEMBER', 'PENDING', 't', 4, 'V'),
                    ('p2', 'conv-1', 'X', 'OWNER', 'ACCEPTED', 't', 1, NULL),
                    ('p3', 'conv-1', 'C', 'ADMIN', 'ACCEPTED', 't', 2, NULL),
                    ('p4', 'conv-1', 'B', 'MEMBER', 'PENDING', 't', 3, 'B');`);

    expect(groupBlock("saw seq 4")).toBe("left");

    // The row as left, on the conversation's axis: the request's own.
    expect(
      db
        .prepare(
          `SELECT left_at, server_seq, requested_by FROM conversation_participants WHERE user_id = 'V'`,
        )
        .get(),
    ).toEqual({ left_at: "2026-10-08T10:00:00.000Z", server_seq: 11, requested_by: "V" });
    // MUTATION: the departure on the group's topic — every member hears that
    // someone who was never in left, i.e. that they had asked and then blocked.
    expect(
      db.prepare(`SELECT COUNT(*) AS n FROM events WHERE topic = 'conversation/conv-1'`).get(),
    ).toEqual({ n: 0 });
    // The admins hear the withdrawal a participant.remove would send: the same
    // event, the row as left — nothing says it was a block.
    const admins = db
      .prepare(`SELECT seq, type, data FROM events WHERE topic = 'group/conv-1/admins'`)
      .all() as { seq: number; type: string; data: string }[];
    expect(admins.map(e => [e.seq, e.type])).toEqual([[1, "join-request.closed"]]);
    const closed = JSON.parse(admins[0].data) as Record<string, unknown>;
    expect(closed).toMatchObject({
      conversation_id: "conv-1",
      user_id: "V",
      acceptance_status: "PENDING",
      requested_by: "V",
      left_at: "2026-10-08T10:00:00.000Z",
      server_seq: 11,
    });
    expect(JSON.stringify(closed)).not.toMatch(/block/i);
    // MUTATION: the wake of the group's topic, a member's feed or an admin's
    // request inbox kept: each tells a member of the request. The requester's
    // own devices still hear their own end and their block.
    const owed = db
      .prepare(`SELECT topic, kind, event_type FROM fanout_owed ORDER BY kind, topic, event_type`)
      .all() as { topic: string; kind: string; event_type: string }[];
    expect(owed.map(o => `${o.kind}|${o.topic}|${o.event_type}`)).toEqual([
      "wake|group/conv-1/admins|join-request.closed",
      "wake|user/V/blocks|group.blocked",
      "wake|user/V/feed|participant.removed-self",
    ]);
  });

  it("a request approved before the block is a member's departure, as it has become", () => {
    db.exec(`INSERT INTO event_seq (topic, next_seq) VALUES ('conversation/conv-1', 10);
             INSERT INTO conversation_participants
               (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, server_seq, requested_by)
             VALUES ('p1', 'conv-1', 'V', 'MEMBER', 'ACCEPTED', 't', 4, NULL),
                    ('p2', 'conv-1', 'X', 'OWNER', 'ACCEPTED', 't', 1, NULL);`);

    expect(groupBlock("saw seq 4")).toBe("left");

    expect(db.prepare(`SELECT type FROM events WHERE topic = 'conversation/conv-1'`).all()).toEqual(
      [{ type: "participant.removed" }],
    );
    expect(
      db.prepare(`SELECT COUNT(*) AS n FROM events WHERE topic = 'group/conv-1/admins'`).get(),
    ).toEqual({ n: 0 });
  });

  it("a stale leave reaches nobody, rooms included", () => {
    db.exec(`INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
             VALUES ('r1', 'room-1', 'conv-1', 'one', 'X', 't');
             INSERT INTO conversation_participants
               (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, server_seq)
             VALUES ('p1', 'conv-1', 'V', 'MEMBER', 'ACCEPTED', 't', 12),
                    ('p3', 'room-1', 'V', 'MEMBER', 'ACCEPTED', 't', 1);`);

    expect(groupBlock("saw seq 4")).toBe("still_in");

    expect(
      db.prepare(`SELECT COUNT(*) AS n FROM events WHERE type = 'participant.removed'`).get(),
    ).toEqual({ n: 0 });
    expect(
      db.prepare(`SELECT left_at FROM conversation_participants WHERE participant_id = 'p3'`).get(),
    ).toEqual({ left_at: null });
    expect(db.prepare(`SELECT topic FROM fanout_owed`).all()).toEqual([{ topic: "user/V/blocks" }]);
  });
});
