/**
 * A client write's statements, EXECUTED.
 *
 * The Go tests hold the shape of each commit; text cannot show what the SQL
 * does. These run the exact statements oramahost's ClientWrite commits and its
 * owed copies deliver — written to tests/vectors/client-write-ops.json by
 * serverless/oramahost/clientwrite_vectors_test.go, which fails when the code
 * stops producing them — against a real SQLite with db/schema.server.sql, a
 * commit failing as the host fails it: whole, at the statement that failed.
 *
 * What each case holds is the rule, not the mechanism: a request sent twice
 * commits once; a guard that refuses writes the refusal and nothing else; an
 * id another row holds fails the write at the change, never at its record; a
 * delivery run twice delivers once.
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
    JSON.parse(readFileSync(join(ROOT, "tests", "vectors", "client-write-ops.json"), "utf8")) as {
      name: string;
      ops: Op[];
    }[]
  ).map(v => [v.name, v.ops]),
);

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status)
           VALUES ('c1', 'GROUP', 'U', 't', 't', 'ACTIVE'),
                  ('g1', 'GROUP', 'U', 't', 't', 'ACTIVE'),
                  ('room-1', 'CHANNEL', 'U', 't', 't', 'ACTIVE'),
                  ('room-2', 'CHANNEL', 'U', 't', 't', 'ACTIVE'),
                  ('room-3', 'CHANNEL', 'U', 't', 't', 'ACTIVE');
           INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
           VALUES ('r1', 'room-1', 'g1', 'one', 'U', 't'), ('r2', 'room-2', 'g1', 'two', 'U', 't'),
                  ('r3', 'room-3', 'g1', 'three', 'U', 't');
           INSERT INTO users (user_id, created_at, updated_at)
           VALUES ('U', 't', 't'), ('X', 't', 't');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
           VALUES ('g1:U', 'g1', 'U', 'OWNER', 't', 'ACCEPTED'), ('g1:X', 'g1', 'X', 'MEMBER', 't', 'PENDING'),
                  ('room-1:U', 'room-1', 'U', 'OWNER', 't', 'ACCEPTED'),
                  -- X holds a current row in room-2 from this membership, and left room-3 once.
                  ('room-2:X', 'room-2', 'X', 'MEMBER', '2026-10-23T10:00:00.000Z', 'ACCEPTED');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status)
           VALUES ('room-3:X', 'room-3', 'X', 'MEMBER', 'old', 'old', 'ACCEPTED');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at)
           VALUES ('c1:U', 'c1', 'U', 'OWNER', 't'), ('c1:M', 'c1', 'M', 'MEMBER', 't');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, left_at)
           VALUES ('c1:GONE', 'c1', 'GONE', 'MEMBER', 't', 't');`);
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

describe("a client write commits once", () => {
  test("its change, its event at its seq, its record holding that seq, and every copy it owes", () => {
    const { reads } = committed(VECTORS.rename);

    expect(one(`SELECT name FROM conversations WHERE conversation_id = 'c1'`)?.name).toBe(
      "renamed",
    );
    const ev = all(`SELECT seq, type, data FROM events WHERE topic = 'conversation/c1'`);
    expect(ev).toHaveLength(1);
    expect(ev[0].seq).toBe(1);
    expect(json(ev[0].data).server_seq).toBe(1);

    const rec = one(`SELECT applied, server_seq, answer FROM idempotency_log`);
    expect(rec?.applied).toBe(1);
    expect(rec?.server_seq).toBe(1);
    expect(json(rec?.answer)).toEqual({ result: { conversation_id: "c1", server_seq: 1 } });
    // The commit's own read of its record, the row the function answers from.
    expect(reads[reads.length - 1][0]?.server_seq).toBe(1);

    // Every copy in the commit, each at its feed's seq, carrying the write's.
    const copies = all(`SELECT topic, data FROM events WHERE topic LIKE 'user/%' ORDER BY topic`);
    expect(copies.map(c => c.topic)).toEqual([
      "user/A/feed", // named twice, appended once
      "user/B/feed",
      "user/M/feed", // the members the commit found, not one who left
      "user/U/feed",
    ]);
    for (const c of copies) expect(json(c.data).server_seq).toBe(1);
    // What leaves the database is owed: a wake a feed, and the trigger.
    const owed = all(`SELECT part, topic, kind, data FROM fanout_owed ORDER BY part, topic`);
    expect(owed.map(o => `${o.part}|${o.topic}|${o.kind}`)).toEqual([
      "|messages:new|publish",
      "|user/A/feed|wake",
      "|user/B/feed|wake",
      "#home|conversation/c1|wake", // the event's own topic, woken after the commit
      "members|user/M/feed|wake",
      "members|user/U/feed|wake",
    ]);
    expect(json(owed[0].data).server_seq).toBe(1);
  });

  test("sent again over the first, it fails whole at its record — the key the first committed", () => {
    committed(VECTORS.rename);
    const before = all(`SELECT * FROM events`).length;

    const again = run(VECTORS.rename);

    expect(again).toEqual({ failedAt: recordIndex(VECTORS.rename), constraint: true });
    expect(all(`SELECT * FROM events`)).toHaveLength(before);
    expect(one(`SELECT next_seq FROM event_seq WHERE topic = 'conversation/c1'`)?.next_seq).toBe(1);
    expect(one(`SELECT next_seq FROM event_seq WHERE topic = 'user/A/feed'`)?.next_seq).toBe(1);
    expect(all(`SELECT * FROM fanout_owed`)).toHaveLength(6);
  });
});

describe("a guarded write", () => {
  test("whose guard holds applies, at its seq", () => {
    committed(VECTORS.close);

    expect(one(`SELECT status FROM conversations WHERE conversation_id = 'c1'`)?.status).toBe(
      "CLOSED",
    );
    expect(one(`SELECT applied, server_seq FROM idempotency_log`)).toEqual({
      applied: 1,
      server_seq: 1,
    });
    expect(all(`SELECT type FROM events WHERE topic = 'conversation/c1'`)).toEqual([
      { type: "conversation.closed" },
    ]);
    expect(all(`SELECT part, topic FROM fanout_owed ORDER BY part`)).toEqual([
      { part: "", topic: "user/A/feed" },
      { part: "#home", topic: "conversation/c1" },
    ]);
  });

  test("whose guard is refused commits its refusal and nothing else: no change, no seq, no event, no copy", () => {
    db.exec(`UPDATE conversations SET status = 'ARCHIVED' WHERE conversation_id = 'c1'`);

    committed(VECTORS.close);

    expect(one(`SELECT status FROM conversations WHERE conversation_id = 'c1'`)?.status).toBe(
      "ARCHIVED",
    );
    const rec = one(`SELECT applied, server_seq, answer FROM idempotency_log`);
    expect(rec?.applied).toBe(0);
    expect(rec?.server_seq).toBeNull();
    expect(json(rec?.answer)).toMatchObject({
      error: { code: "CONFLICT", details: { reason: "not_active" } },
    });
    expect(all(`SELECT * FROM event_seq`)).toEqual([]);
    expect(all(`SELECT * FROM events`)).toEqual([]);
    expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
  });
});

describe("a create on an id the client chose", () => {
  test("lands when the id is free", () => {
    committed(VECTORS["create c2"]);
    expect(
      one(`SELECT created_by FROM conversations WHERE conversation_id = 'c2'`)?.created_by,
    ).toBe("U");
  });

  test("fails at the change, never at its record, when another row holds the id — and writes nothing", () => {
    db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
             VALUES ('c2', 'GROUP', 'SOMEONE', 't', 't')`);
    const ops = VECTORS["create c2"];

    const r = run(ops);

    expect("failedAt" in r && r.constraint).toBe(true);
    expect("failedAt" in r && r.failedAt).toBeGreaterThan(recordIndex(ops));
    expect(
      one(`SELECT created_by FROM conversations WHERE conversation_id = 'c2'`)?.created_by,
    ).toBe("SOMEONE");
    expect(all(`SELECT * FROM idempotency_log`)).toEqual([]);
    expect(all(`SELECT * FROM events`)).toEqual([]);
  });
});

describe("what a write owes", () => {
  test("its copies are appended in its commit, each at its topic's own seq, their rows left as wakes", () => {
    db.exec(`INSERT INTO event_seq (topic, next_seq) VALUES ('user/B/feed', 6)`);

    committed(VECTORS.rename);

    const feed = all(
      `SELECT topic, seq, type, data FROM events WHERE topic IN ('user/A/feed', 'user/B/feed') ORDER BY topic`,
    );
    expect(feed.map(e => [e.topic, e.seq, e.type])).toEqual([
      ["user/A/feed", 1, "conversation.updated"],
      ["user/B/feed", 7, "conversation.updated"],
    ]);
    for (const e of feed) expect(json(e.data).server_seq).toBe(1);
    // The members the commit found, each told once.
    expect(
      all(
        `SELECT topic FROM events WHERE topic IN ('user/U/feed', 'user/M/feed', 'user/GONE/feed') ORDER BY topic`,
      ),
    ).toEqual([{ topic: "user/M/feed" }, { topic: "user/U/feed" }]);
    expect(all(`SELECT kind FROM fanout_owed WHERE kind = 'event'`)).toEqual([]);
    expect(
      all(
        `SELECT topic, kind FROM fanout_owed WHERE topic IN ('user/A/feed', 'user/B/feed') ORDER BY topic`,
      ),
    ).toEqual([
      { topic: "user/A/feed", kind: "wake" },
      { topic: "user/B/feed", kind: "wake" },
    ]);
  });

  test("a topic's events stand in the order of the commits that wrote them", () => {
    committed(VECTORS.rename);
    committed(VECTORS["rename again"]);

    // MUTATION: a copy appended after its commit (a retry, the sweep) — the
    // older rename lands last on the feed, and undoes the newer one.
    const feed = all(`SELECT seq, data FROM events WHERE topic = 'user/A/feed' ORDER BY seq`);
    expect(feed.map(e => json(e.data).server_seq)).toEqual([1, 2]);
  });

  test("a refused write appends nothing and owes nothing", () => {
    db.exec(`UPDATE conversations SET status = 'CLOSED' WHERE conversation_id = 'c1'`);

    committed(VECTORS.close);

    expect(all(`SELECT * FROM events WHERE topic LIKE 'user/%'`)).toEqual([]);
    expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
  });

  test("the event's own topic is woken first, whatever else the change owes", () => {
    committed(VECTORS.rename);

    // MUTATION: the home wake read in no particular place — behind a big
    // group's thousands of wakes it waits for the sweep.
    const read = VECTORS["read what is owed"][0];
    const rows = all(read.sql, ...((read.args ?? []) as unknown[]));
    expect(rows[0]).toMatchObject({ part: "#home", topic: "conversation/c1", kind: "wake" });
    expect(rows.length).toBeGreaterThan(1);
  });

  test("a wake or a trigger is claimed by one run only", () => {
    committed(VECTORS.rename);

    const first = committed(VECTORS["claim rename sends"]).affected;
    expect(first.filter(n => n === 1).length).toBeGreaterThan(0);
    expect(committed(VECTORS["claim rename sends"]).affected.every(n => n === 0)).toBe(true);
  });
});

describe("a part added to a change takes the change's count", () => {
  // A change commits in parts under one change_key (the groups of a vanish, each
  // its own commit). The sweep counts and backs off per change, so a
  // part added after the change was tried must start where the change stands:
  // one count, one wait. These run the real statements of the
  // four writers of owed rows behind a client write against a change that was tried five times.
  const HOUR = 3600000;
  const nowMs = () => Number(one(`SELECT unixepoch('now') * 1000 AS n`)?.n);
  const keyOf = (ops: Op[]) =>
    String(ops.find(o => o.sql.includes("INSERT INTO fanout_owed"))!.args![0]);
  /** Which writer of owed rows a statement is. */
  const writerOf = (sql: string) =>
    !sql.includes("INSERT INTO fanout_owed")
      ? null
      : sql.includes("'wake', ?, '{}'")
        ? "across"
        : sql.includes("SELECT ?, ?, ?, 'wake'")
          ? "home"
          : sql.includes("t.part")
            ? "rows"
            : "to";
  const earlierPart = (key: string, attempts: number, nextAt: number) =>
    db
      .prepare(
        `INSERT INTO fanout_owed (change_key, part, topic, kind, event_type, data, ids, armed_at, attempts, next_attempt_at)
         VALUES (?, 'earlier', 'earlier', 'wake', 'x', '', '{}', ?, ?, ?)`,
      )
      .run(key, nowMs() - 3 * HOUR, attempts, nextAt);
  const laterParts = () =>
    all(
      `SELECT part, topic, attempts, next_attempt_at FROM fanout_owed WHERE part != 'earlier' ORDER BY part, topic`,
    );

  test.each(["rename", "admit X"])(
    "%s: every row it adds under a change already tried five times starts at five, with the change's wait",
    name => {
      const ops = VECTORS[name];
      const waitsUntil = nowMs() + HOUR;
      earlierPart(keyOf(ops), 5, waitsUntil);

      committed(ops);

      // MUTATION: a writer that does not carry the count (attempts 0, due at
      // once): that part reaches the long wait later than the rest of its change.
      const added = laterParts();
      expect(added.length).toBeGreaterThan(3);
      for (const r of added) {
        expect([r.part, r.topic, r.attempts, r.next_attempt_at]).toEqual([
          r.part,
          r.topic,
          5,
          waitsUntil,
        ]);
      }
    },
  );

  test("between them the vectors run the four writers behind a client write (the fifth, a prekey wake, is prekey-low-wake-sql's)", () => {
    const writers = new Set(
      ["rename", "admit X"].flatMap(n => VECTORS[n].map(o => writerOf(o.sql)).filter(Boolean)),
    );

    expect([...writers].sort()).toEqual(["across", "home", "rows", "to"]);
  });

  test("a change with no rows yet starts at no attempts and is due at once", () => {
    committed(VECTORS["admit X"]);

    const added = laterParts();
    expect(added.length).toBeGreaterThan(3);
    for (const r of added) expect([r.attempts, r.next_attempt_at]).toEqual([0, 0]);
  });

  test("a part added to a change takes the count of the rows at the moment of its commit, not an older one", () => {
    const ops = VECTORS.rename;
    earlierPart(keyOf(ops), 2, 0);
    // The sweep counts once more before the part commits.
    db.exec(
      `UPDATE fanout_owed SET attempts = 3, next_attempt_at = (unixepoch('now') * 1000) + 120000`,
    );

    committed(ops);

    const added = laterParts();
    expect(new Set(added.map(r => r.attempts))).toEqual(new Set([3]));
    expect(Math.min(...added.map(r => Number(r.next_attempt_at)))).toBeGreaterThan(nowMs());
  });
});

describe("the sweep", () => {
  const nowMs = () => Number(one(`SELECT unixepoch('now') * 1000 AS n`)?.n);
  const owe = (key: string, kind: string, ageMs: number) =>
    db
      .prepare(
        `INSERT INTO fanout_owed (change_key, part, topic, kind, event_type, data, ids, armed_at)
         VALUES (?, '', 'user/M/feed', ?, 'x', '{}', '{}', ?)`,
      )
      .run(key, kind, nowMs() - ageMs);
  // The sweep's two reads: the changes owing a wake or a trigger, then those
  // owing only jobs (dueChanges).
  const lane = (jobsOnly: 0 | 1, limit: number) =>
    all(VECTORS["sweep select"][0].sql, 30000, jobsOnly, limit).map(r => r.change_key);
  const select = (limit: number) => [...lane(0, limit), ...lane(1, limit)];
  const attemptsOf = (key: string) =>
    Number(one(`SELECT MAX(attempts) AS a FROM fanout_owed WHERE change_key = ?`, key)?.a);
  // A run counts from the count it read.
  const backOff = (key: string, seen = attemptsOf(key)) =>
    Number(db.prepare(VECTORS["sweep back off"][0].sql).run(key, seen).changes);
  const DAY = 86400000;

  test("jobs that keep failing never take the places of a wake or a trigger", () => {
    for (let i = 0; i < 25; i++) owe(`stuck-${String(i).padStart(2, "0")}`, "job", 3 * DAY);
    owe("fresh", "event", 60000);

    // MUTATION: one read for both — 25 old jobs fill the run and the fresh
    // change waits behind them.
    expect(lane(0, 25)).toEqual(["fresh"]);
    expect(lane(1, 25)).not.toContain("fresh");
  });

  test("jobs that keep failing are backed off, so a newer job is reached", () => {
    for (let i = 0; i < 25; i++) owe(`stuck-${String(i).padStart(2, "0")}`, "job", 3 * DAY);
    owe("fresh", "job", 60000);
    expect(lane(1, 25)).not.toContain("fresh");

    for (const key of lane(1, 25)) backOff(String(key));

    // The backed-off ones are not due; the fresh one is the run's.
    expect(lane(1, 25)).toEqual(["fresh"]);
  });

  test("a change owing a wake and a job is in the wakes' lane", () => {
    owe("both", "job", 60000);
    db.prepare(
      `INSERT INTO fanout_owed (change_key, part, topic, kind, event_type, data, ids, armed_at)
       VALUES ('both', '', 'user/N/feed', 'wake', 'x', '{}', '{}', ?)`,
    ).run(nowMs() - 60000);

    expect(lane(0, 25)).toEqual(["both"]);
    expect(lane(1, 25)).toEqual([]);
  });

  test("a change never tried goes before ones whose back-off just ran out", () => {
    for (let i = 0; i < 25; i++) owe(`stuck-${String(i).padStart(2, "0")}`, "job", 3 * DAY);
    db.exec(
      `UPDATE fanout_owed SET attempts = 3, next_attempt_at = (unixepoch('now') * 1000) - 1000`,
    );
    owe("fresh", "event", 60000);

    expect(select(25)).toContain("fresh");
  });

  test("first due, first tried: a change that sent its share goes behind the ones waiting", () => {
    // Thirty messages to a big group, each of which sent its share of wakes
    // and was given its turn back (due now), armed before a call's ring whose
    // own send failed once (due a moment ago) and a change never tried.
    for (let i = 0; i < 30; i++) owe(`msg-${String(i).padStart(2, "0")}`, "wake", 10 * 60000);
    db.exec(`UPDATE fanout_owed SET next_attempt_at = (unixepoch('now') * 1000)`);
    owe("ring", "publish", 2 * 60000);
    db.exec(`UPDATE fanout_owed SET attempts = 1, next_attempt_at = (unixepoch('now') * 1000) - 1000
             WHERE change_key = 'ring'`);
    owe("fresh", "wake", 60000);

    // MUTATION: given back as due at once (0), or ordered by attempts first —
    // a big group's remainders stay ahead of everything armed after them,
    // and a ring that failed once never comes up.
    expect(select(25).slice(0, 2)).toEqual(["fresh", "ring"]);
  });

  test("a job that keeps failing is never given up: past 48 attempts it waits six hours", () => {
    owe("k", "job", 3 * DAY);
    db.exec(`UPDATE fanout_owed SET attempts = 48`);

    backOff("k");

    // MUTATION: the give-up restored, or the long wait dropped (an hour).
    const row = one(`SELECT attempts, next_attempt_at - (unixepoch('now') * 1000) AS wait FROM fanout_owed WHERE change_key = 'k'`);
    expect(Number(row?.attempts)).toBe(49);
    expect(Math.abs(Number(row?.wait) - 6 * 3600000)).toBeLessThan(5000);
  });

  test("before 48 attempts the wait still doubles to an hour", () => {
    owe("k", "job", 3 * DAY);
    db.exec(`UPDATE fanout_owed SET attempts = 47`);

    backOff("k");

    const row = one(`SELECT next_attempt_at - (unixepoch('now') * 1000) AS wait FROM fanout_owed WHERE change_key = 'k'`);
    expect(Math.abs(Number(row?.wait) - 3600000)).toBeLessThan(5000);
  });

  test("a change never tried is due when it was armed — never ahead of one waiting since before it", () => {
    owe("waiting", "publish", 10 * 60000);
    // Due again four minutes ago; thirty changes armed since, never tried.
    db.exec(`UPDATE fanout_owed SET attempts = 1, next_attempt_at = (unixepoch('now') * 1000) - 240000
             WHERE change_key = 'waiting'`);
    for (let i = 0; i < 30; i++)
      owe(`new-${String(i).padStart(2, "0")}`, "wake", 3 * 60000 - i * 1000);

    // MUTATION: a never-tried change due at 0 — a stream of new remainders
    // takes every slot, and a ring whose send failed never comes up.
    expect(select(25)[0]).toBe("waiting");
  });

  test("a give-back returns the attempt this run counted, and the change is due now", () => {
    owe("k", "wake", 3 * DAY);
    const seen = attemptsOf("k");
    expect(backOff("k", seen)).toBe(1);

    const before = nowMs();
    db.prepare(VECTORS["sweep give back"][0].sql).run("k", seen + 1);

    const row = one(`SELECT attempts, next_attempt_at FROM fanout_owed WHERE change_key = 'k'`);
    expect(row?.attempts).toBe(seen);
    expect(Number(row?.next_attempt_at)).toBeGreaterThanOrEqual(before);
    expect(Number(row?.next_attempt_at)).toBeLessThan(before + 5000);
  });

  test("of two runs that read the same count, only the first counts the attempt", () => {
    owe("k", "wake", 3 * DAY);
    const seen = attemptsOf("k");

    // MUTATION: the count unconditioned — both sweeps take the change, and
    // one's give-back cancels the other's back-off.
    expect(backOff("k", seen)).toBe(1);
    expect(backOff("k", seen)).toBe(0);
    expect(attemptsOf("k")).toBe(1);
  });

  test("the back-off doubles from a minute, an hour at most", () => {
    owe("k", "event", 3 * DAY);
    const waits: number[] = [];
    for (let i = 0; i < 9; i++) {
      const before = nowMs();
      backOff("k");
      waits.push(
        Number(
          one(`SELECT next_attempt_at FROM fanout_owed WHERE change_key = 'k'`)?.next_attempt_at,
        ) - before,
      );
    }
    const minutes = waits.map(w => Math.round(w / 60000));
    expect(minutes).toEqual([1, 2, 4, 8, 16, 32, 60, 60, 60]);
  });

  test("a copy past the events log's retention is dropped; a job is never", () => {
    owe("old-copy", "event", 8 * DAY);
    owe("old-job", "job", 8 * DAY);
    owe("young-copy", "event", DAY);

    committed(VECTORS["sweep expire"]);

    expect(
      all(`SELECT change_key FROM fanout_owed ORDER BY change_key`).map(r => r.change_key),
    ).toEqual(["old-job", "young-copy"]);
  });
});

describe("a write that carries a member into, or out of, every room of a group", () => {
  const roomRows = () =>
    all(`SELECT conversation_id, left_at, join_seq, server_seq, role FROM conversation_participants
         WHERE user_id = 'X' AND conversation_id LIKE 'room-%' ORDER BY conversation_id`);

  test("an admission mirrors the member into each room without a current row, at the room's own seq, in the same commit", () => {
    db.exec(`INSERT INTO event_seq (topic, next_seq) VALUES ('conversation/room-3', 4);
             UPDATE group_rooms SET server_seq = 7 WHERE room_id = 'r3';`);

    committed(VECTORS["admit X"]);

    expect(
      one(
        `SELECT acceptance_status FROM conversation_participants WHERE conversation_id = 'g1' AND user_id = 'X'`,
      )?.acceptance_status,
    ).toBe("ACCEPTED");
    expect(roomRows()).toEqual([
      { conversation_id: "room-1", left_at: null, join_seq: 0, server_seq: 1, role: "MEMBER" },
      // Current from this membership already: untouched, never announced.
      { conversation_id: "room-2", left_at: null, join_seq: 0, server_seq: null, role: "MEMBER" },
      // Left once: back, its floor just below the event announcing them.
      { conversation_id: "room-3", left_at: null, join_seq: 4, server_seq: 5, role: "MEMBER" },
    ]);
    const roomEvents = all(
      `SELECT topic, seq, type, data FROM events WHERE topic LIKE 'conversation/room-%' ORDER BY topic`,
    );
    expect(roomEvents.map(e => [e.topic, e.seq, e.type])).toEqual([
      ["conversation/room-1", 1, "conversation.created"],
      ["conversation/room-3", 5, "conversation.created"],
    ]);
    const created = json(roomEvents[1].data);
    expect(created.server_seq).toBe(5);
    expect(created.conversation_id).toBe("room-3");
    expect((created.participants as Record<string, unknown>[])[0]).toMatchObject({
      user_id: "X",
      server_seq: 5,
    });
    expect(all(`SELECT * FROM event_seq WHERE topic = 'conversation/room-2'`)).toEqual([]);
    expect(all(`SELECT * FROM commit_marks`)).toEqual([]);

    // The group's own event, built from the row as the commit wrote it.
    const approved = one(`SELECT seq, data FROM events WHERE topic = 'conversation/g1'`);
    expect(approved?.seq).toBe(1);
    expect(json(approved?.data)).toMatchObject({
      user_id: "X",
      acceptance_status: "ACCEPTED",
      server_seq: 1,
    });

    // X's feed, in the commit: the snapshot, then each room's conversation
    // and room, in the order of their parts, at consecutive seqs.
    const feed = all(`SELECT seq, type, data FROM events WHERE topic = 'user/X/feed' ORDER BY seq`);
    expect(feed.map(e => [e.seq, e.type])).toEqual([
      [1, "conversation.updated"],
      [2, "conversation.created"],
      [3, "room.created"],
      [4, "conversation.created"],
      [5, "room.created"],
    ]);
    const snapshot = json(feed[0].data);
    expect(snapshot.server_seq).toBe(1);
    expect((snapshot.participants as Record<string, unknown>[]).map(p => p.user_id).sort()).toEqual(
      ["U", "X"],
    );
    // No profile rides an event: a name reaches a device as a pulled, encrypted blob.
    expect(snapshot.user_profiles).toBeUndefined();
    // The room at its own version — the parent's seq it was last announced at
    // — never the room topic's (5): two axes.
    expect(json(feed[4].data)).toMatchObject({
      room_id: "r3",
      conversation_id: "room-3",
      server_seq: 7,
    });

    const owed = all(`SELECT part, topic, kind FROM fanout_owed ORDER BY kind, part, topic`);
    expect(owed.map(o => `${o.kind}|${o.part}|${o.topic}`)).toEqual([
      "wake||user/X/feed",
      "wake|#home|conversation/g1",
      "wake|rooms-joined|conversation/room-1",
      "wake|rooms-joined|conversation/room-3",
      "wake|rooms-joined/room-1/1|user/X/feed",
      "wake|rooms-joined/room-1/2|user/X/feed",
      "wake|rooms-joined/room-3/1|user/X/feed",
      "wake|rooms-joined/room-3/2|user/X/feed",
    ]);
  });

  test("a room row is a MEMBER's whatever the member's role in the group, and a stale ADMIN on a returning row is reset", () => {
    db.exec(`UPDATE conversation_participants SET role = 'ADMIN' WHERE participant_id = 'g1:X';
             UPDATE conversation_participants SET role = 'ADMIN' WHERE participant_id = 'room-3:X'`);

    committed(VECTORS["admit X"]);

    // The right is the group's row, read by IsAdmin; the room rows carry none.
    expect(roomRows().map(r => [r.conversation_id, r.role])).toEqual([
      ["room-1", "MEMBER"],
      ["room-2", "MEMBER"],
      ["room-3", "MEMBER"],
    ]);
  });

  test("an admission its guard refuses touches no room", () => {
    db.exec(
      `UPDATE conversation_participants SET acceptance_status = 'ACCEPTED' WHERE conversation_id = 'g1' AND user_id = 'X'`,
    );

    committed(VECTORS["admit X"]);

    expect(roomRows().map(r => r.server_seq)).toEqual([null, null]);
    expect(all(`SELECT * FROM events`)).toEqual([]);
    expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
    expect(all(`SELECT * FROM commit_marks`)).toEqual([]);
  });

  test("a departure leaves every room the member is still in, each at its own seq, and owes their feed each", () => {
    committed(VECTORS["admit X"]);
    db.exec(`DELETE FROM fanout_owed`);

    committed(VECTORS["X leaves"]);

    const rows = roomRows();
    expect(rows.map(r => [r.conversation_id, r.left_at, r.server_seq])).toEqual([
      ["room-1", "2026-10-23T11:00:00.000Z", 2],
      ["room-2", "2026-10-23T11:00:00.000Z", 1],
      ["room-3", "2026-10-23T11:00:00.000Z", 2],
    ]);
    expect(
      all(`SELECT topic, seq FROM events WHERE type = 'participant.removed' ORDER BY topic`),
    ).toEqual([
      { topic: "conversation/g1", seq: 2 },
      { topic: "conversation/room-1", seq: 2 },
      { topic: "conversation/room-2", seq: 1 },
      { topic: "conversation/room-3", seq: 2 },
    ]);
    expect(
      all(
        `SELECT type FROM events WHERE topic = 'user/X/feed' AND type = 'participant.removed-self'`,
      ),
    ).toHaveLength(3);
    expect(
      all(
        `SELECT part FROM fanout_owed WHERE kind = 'wake' AND topic = 'user/X/feed' ORDER BY part`,
      ).map(o => o.part),
    ).toEqual(["rooms-left/room-1/1", "rooms-left/room-2/1", "rooms-left/room-3/1"]);
  });
});
