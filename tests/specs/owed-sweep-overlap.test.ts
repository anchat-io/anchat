/**
 * Two fanout sweeps that overlap on one change, EXECUTED.
 *
 * The sweep counts an attempt at a change before it makes it (`backOff`) and
 * hands it back when the change sent its share without failing (`giveBack`).
 * If two runs take the same change, one's give-back cancels the other's
 * back-off, and a failing change is retried at once instead of after its wait.
 * The statements are the exact ones `SweepOwed` commits, written by
 * serverless/oramahost/clientwrite_vectors_test.go to
 * tests/vectors/client-write-ops.json; each run here does what `SweepOwed`
 * does with them (read the change, count from the count it read, skip the
 * change when it lost the count, give back only the attempt it counted), on a
 * real SQLite with db/schema.server.sql. Go's mock cannot interleave two runs;
 * this does, in every order.
 *
 * What is held is the rule, not the mechanism: a change is in the hands of one
 * run at a time, and a back-off a run left stands until its wait is over.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync, statSync } from "node:fs";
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

const KEY = "k";
const DAY = 86400000;
// The shortest wait a counted attempt buys is a minute (seconds-resolution
// clock in the statement, so a margin).
const STILL_WAITING_MS = 50 * 1000;

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  // One change owing three copies: a feed wake, a room wake and a job.
  const arm = db.prepare(
    `INSERT INTO fanout_owed (change_key, part, topic, kind, event_type, data, ids, armed_at)
     VALUES (?, ?, ?, ?, 'x', '{}', '{}', ?)`,
  );
  const armed = nowMs() - 3 * DAY;
  arm.run(KEY, "", "user/M/feed", "wake", armed);
  arm.run(KEY, "a", "conversation/room-1", "wake", armed);
  arm.run(KEY, "b", "job", "job", armed);
});
afterEach(() => db.close());

type Row = Record<string, unknown>;
const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...(args as never[])) as Row[];
const nowMs = (): number =>
  Number((db.prepare(`SELECT unixepoch('now') * 1000 AS n`).get() as Row).n);
const state = () => {
  const rows = all(`SELECT attempts, next_attempt_at FROM fanout_owed WHERE change_key = ?`, KEY);
  return {
    rows: rows.length,
    attempts: new Set(rows.map(r => Number(r.attempts))),
    waitsMs: Math.max(0, ...rows.map(r => Number(r.next_attempt_at))) - nowMs(),
  };
};

// The statements, as `SweepOwed` binds them. A statement is bound by the
// placeholders it has, so a mutated copy of one runs too.
const exec = (name: string, ...args: unknown[]) => {
  const sql = VECTORS[name][0].sql;
  const slots = (sql.match(/\?/g) ?? []).length;
  return Number(db.prepare(sql).run(...(args.slice(0, slots) as never[])).changes);
};
// The sweep's two reads (dueChanges): the changes owing a wake or a trigger,
// then those owing only jobs, each with its own limit.
const sweepSelect = (limit: number): Row[] => [
  ...(db.prepare(VECTORS["sweep select"][0].sql).all(30000, 0, limit) as Row[]),
  ...(db.prepare(VECTORS["sweep select"][0].sql).all(30000, 1, limit) as Row[]),
];
const readDue = (): { attempts: number } | null => {
  const found = sweepSelect(25).find(r => r.change_key === KEY);
  return found ? { attempts: Number(found.attempts) } : null;
};

type Outcome = "fails" | "stops";

/** One sweep run's three moments on the change: it reads what is due, counts
 *  from the count it read, and ends — a failed send leaves the back-off, a
 *  send that stopped at its budget gives the attempt back (`SweepOwed`). */
class Run {
  seen: number | null = null;
  holds = false;
  finished = false;
  constructor(
    readonly name: string,
    readonly outcome: Outcome,
  ) {}

  read() {
    this.seen = readDue()?.attempts ?? null;
  }
  claim() {
    if (this.seen === null) return;
    this.holds = exec("sweep back off", KEY, this.seen) > 0;
  }
  finish() {
    if (!this.holds) return;
    if (this.outcome === "stops") exec("sweep give back", KEY, this.seen! + 1);
    this.holds = false;
    this.finished = true;
  }
}

/** Every order of two runs' moments that keeps each run's own order. */
function interleavings(): ("a" | "b")[][] {
  const out: ("a" | "b")[][] = [];
  const go = (path: ("a" | "b")[], a: number, b: number) => {
    if (a === 3 && b === 3) out.push(path);
    if (a < 3) go([...path, "a"], a + 1, b);
    if (b < 3) go([...path, "b"], a, b + 1);
  };
  go([], 0, 0);
  return out;
}
const MOMENTS = ["read", "claim", "finish"] as const;

describe("two sweeps that overlap on one change", () => {
  const outcomes: [Outcome, Outcome][] = [
    ["fails", "fails"],
    ["fails", "stops"],
    ["stops", "fails"],
    ["stops", "stops"],
  ];

  test("there are twenty orders of the two runs' moments", () => {
    expect(interleavings()).toHaveLength(20);
  });

  test.each(outcomes)(
    "in every order, A %s and B %s: the change is in one run's hands at a time and a back-off left stands",
    (outA, outB) => {
      for (const order of interleavings()) {
        db.exec(`UPDATE fanout_owed SET attempts = 0, next_attempt_at = 0`);
        const runs = { a: new Run("A", outA), b: new Run("B", outB) };
        const step = { a: 0, b: 0 };
        let failures = 0;
        const trail: string[] = [];

        for (const who of order) {
          const run = runs[who];
          const moment = MOMENTS[step[who]++];
          trail.push(`${run.name}.${moment}`);
          const wasHolding = run.holds;
          run[moment]();
          if (moment === "finish" && wasHolding && run.outcome === "fails") failures++;

          // MUTATION: the count unconditioned (`WHERE change_key = ?` alone) —
          // both runs that read the same count take the change.
          const holders = [runs.a, runs.b].filter(r => r.holds).length;
          if (holders > 1)
            throw new Error(`the change is in two runs' hands at ${trail.join(" ")}`);
        }

        // A run that failed left a back-off, and nobody has cancelled it: no
        // other run could hold the change after it, so the wait is the one
        // the failure bought (a minute at least).
        const s = state();
        if (failures > 0 && s.waitsMs < STILL_WAITING_MS) {
          throw new Error(
            `a failed run's back-off was cancelled at ${trail.join(" ")}: waits ${s.waitsMs} ms`,
          );
        }
        // Every attempt that stands is a failed run's; a run that lost the
        // count counted nothing, and one that stopped at its budget gave its
        // own back.
        // MUTATION: a run that lost the count still counts, or still gives
        // back.
        if (s.rows !== 3 || s.attempts.size !== 1 || !s.attempts.has(failures)) {
          throw new Error(
            `${failures} failed run(s) should leave ${failures} attempt(s); got ${[...s.attempts]} at ${trail.join(" ")}`,
          );
        }
      }
    },
  );

  test("a run that read the count before the other counted it leaves the change to it", () => {
    const a = new Run("A", "fails");
    const b = new Run("B", "fails");
    a.read();
    b.read();
    a.claim();
    b.claim();

    expect([a.holds, b.holds]).toEqual([true, false]);
    // The loser touched nothing: one attempt, one wait.
    expect([...state().attempts]).toEqual([1]);
  });

  test("a read behind the leader (the count before another run's) loses the same way", () => {
    // The sweep reads its changes at a consistency that may lag; the count is
    // then claimed on the leader, and the stale count matches nothing.
    const stale = readDue()!.attempts;
    const a = new Run("A", "fails");
    a.read();
    a.claim();
    a.finish();

    expect(exec("sweep back off", KEY, stale)).toBe(0);
    expect([...state().attempts]).toEqual([1]);
  });

  test("a run that overran its wait and gives its attempt back finds another's count and leaves it", () => {
    // A is still sending when its wait (a minute) is over — the 60 s timeout
    // and the cron's lease make that near-impossible, and this is what the
    // give-back must survive if it happens. B takes the change and fails.
    const a = new Run("A", "stops");
    const b = new Run("B", "fails");
    a.read();
    a.claim();
    db.exec(`UPDATE fanout_owed SET next_attempt_at = (unixepoch('now') * 1000) - 1000`);
    b.read();
    b.claim();
    expect(b.holds).toBe(true);
    b.finish();

    a.finish();

    // MUTATION: the give-back unconditioned on the count (`WHERE change_key = ?`
    // alone) — A returns the attempt B counted and makes the change due at
    // once: the early retry this guards against.
    const s = state();
    expect([...s.attempts]).toEqual([2]);
    expect(s.waitsMs).toBeGreaterThanOrEqual(STILL_WAITING_MS);
    expect(readDue()).toBeNull();
  });

  test("a change a run delivered is not found by a run that read it before", () => {
    const a = new Run("A", "stops");
    const b = new Run("B", "fails");
    a.read();
    b.read();
    a.claim();
    db.exec(`DELETE FROM fanout_owed WHERE change_key = '${KEY}'`);
    b.claim();

    expect(b.holds).toBe(false);
    expect(state().rows).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// One attempt count a change.
//
// A change commits in parts under one change_key (the groups of a vanish). The
// sweep counts and backs off per change; a part added later used to
// start at attempts 0, reach the 48-attempt long wait later than the rest, and
// escape backOff, which counts only the rows at the count it read. Every
// writer of an owed row now takes the change's count and wait in its own
// commit (tests/specs/client-write-sql.test.ts runs the four writers); here is
// what the sweep does with a change whose parts were added at different times.

describe("a change added to after it was tried has one count and one wait", () => {
  interface NamedOps {
    name: string;
    ops: Op[];
  }
  const MARK = (
    JSON.parse(
      readFileSync(join(ROOT, "tests", "vectors", "storage-clear-ops.json"), "utf8"),
    ) as NamedOps[]
  ).find(v => v.name === "request")!.ops;
  // The key of storage.clear-attachments' change, and the eraser's kick it owes:
  // a part of its own.
  const CHANGE = String(MARK.find(o => o.sql.includes("INSERT INTO fanout_owed"))!.args![0]);

  const commit = (ops: Op[]) => {
    db.exec("BEGIN");
    for (const op of ops) {
      const st = db.prepare(op.sql);
      const args = (op.args ?? []) as never[];
      if (op.kind === "query") st.all(...args);
      else st.run(...args);
    }
    db.exec("COMMIT");
  };
  const partsOf = () =>
    all(`SELECT part, kind, attempts FROM fanout_owed WHERE change_key = ? ORDER BY part`, CHANGE);
  const sweepReads = () =>
    sweepSelect(25).find(r => r.change_key === CHANGE);

  beforeEach(() => {
    db.exec(`DELETE FROM fanout_owed`);
    // The first part of the change: a job the sweep has retried 47 times.
    db.prepare(
      `INSERT INTO fanout_owed (change_key, part, topic, kind, event_type, data, ids, armed_at, attempts, next_attempt_at)
       VALUES (?, 'first', 'job-first', 'job', 'x', '{}', '{}', ?, 47, 0)`,
    ).run(CHANGE, nowMs() - 3 * DAY);
  });

  test("a part added now starts at the change's count, so the next failed attempt counts the whole change at once and drops nothing", () => {
    commit(MARK);
    // MUTATION: the part starts at 0 — it is not counted with the rest.
    expect(partsOf().map(r => [r.part, r.kind, Number(r.attempts)])).toEqual([
      ["", "publish", 47],
      ["first", "job", 47],
    ]);

    // A sweep run reads the change and counts its 48th attempt: both parts,
    // and neither is dropped. MUTATION: a give-up — the clearing's file stays
    // stored for good.
    const seen = Number(sweepReads()!.attempts);
    expect(db.prepare(VECTORS["sweep back off"][0].sql).run(CHANGE, seen).changes).toBe(2);
    expect(partsOf().map(r => [r.part, Number(r.attempts)])).toEqual([
      ["", 48],
      ["first", 48],
    ]);
  });

  test("a part added now is counted by the run that counts the change, whichever count it read", () => {
    const seen = Number(sweepReads()!.attempts);
    // The part commits between the run's read and its count.
    commit(MARK);

    expect(db.prepare(VECTORS["sweep back off"][0].sql).run(CHANGE, seen).changes).toBe(2);
    expect(new Set(partsOf().map(r => Number(r.attempts)))).toEqual(new Set([48]));
  });

  test("a change delivered whole has no count left for a part added after it", () => {
    db.exec(`DELETE FROM fanout_owed`);

    commit(MARK);

    expect(partsOf().map(r => Number(r.attempts))).toEqual([0]);
  });
});

// Every writer of an owed row, found in the code, carries the count. A fifth
// insert into fanout_owed added without it would start its part behind the
// change; this finds it by text, wherever it is.
describe("no function adds an owed row without taking the change's count", () => {
  const SERVERLESS = join(ROOT, "serverless");
  const goFiles = (dir: string): string[] =>
    readdirSync(dir).flatMap(name => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return goFiles(path);
      return name.endsWith(".go") && !name.endsWith("_test.go") ? [path] : [];
    });

  test("every INSERT INTO fanout_owed in the functions names the carried columns", () => {
    const inserts = goFiles(SERVERLESS).flatMap(file => {
      const text = readFileSync(file, "utf8");
      return [...text.matchAll(/INTO fanout_owed \(([^)]*)\)/g)].map(m => ({
        file: file.slice(ROOT.length + 1),
        columns: m[1],
      }));
    });

    // Six writers: owedInsertOp, OweRows and HomeWakeOp (oramahost/owed.go),
    // the Across event wake (oramahost/across.go), a device's prekey wake
    // (oramahost/prekeywake.go) and a holder's want wake (oramahost/archivewantwake.go).
    expect(inserts.map(i => i.file).sort()).toEqual([
      "serverless/oramahost/across.go",
      "serverless/oramahost/archivewantwake.go",
      "serverless/oramahost/owed.go",
      "serverless/oramahost/owed.go",
      "serverless/oramahost/owed.go",
      "serverless/oramahost/prekeywake.go",
    ]);
    // MUTATION: a writer that names neither column.
    for (const i of inserts) expect(i.columns).toContain("owedCarryCols");
  });

  test("every owed insert any commit makes, in every vector, carries the change's count", () => {
    const dir = join(ROOT, "tests", "vectors");
    let seen = 0;
    for (const file of readdirSync(dir).filter(f => f.endsWith(".json"))) {
      const text = readFileSync(join(dir, file), "utf8");
      for (const m of text.matchAll(/INSERT INTO fanout_owed \(([^)]*)\)([^"]*)/g)) {
        seen++;
        const where = `${file}: ${m[0].slice(0, 120)}`;
        expect([where, m[1]]).toEqual([
          where,
          expect.stringContaining("attempts, next_attempt_at"),
        ]);
        expect([where, m[2]]).toEqual([
          where,
          expect.stringContaining("COALESCE(MAX(attempts), 0)"),
        ]);
        expect([where, m[2]]).toEqual([
          where,
          expect.stringContaining("COALESCE(MAX(next_attempt_at), 0)"),
        ]);
      }
    }
    expect(seen).toBeGreaterThan(100);
  });
});
