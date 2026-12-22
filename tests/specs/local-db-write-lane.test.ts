/**
 * A statement on the write connection never runs inside a
 * transaction it does not belong to.
 *
 * SQLite transactions belong to a connection. The FIFO that LocalDb keeps for
 * `runInTransaction` used to be the only thing taking turns on the write handle:
 * a bare `execute`, `getFresh` or `getAllFresh` issued while another caller sat
 * between BEGIN and COMMIT ran INSIDE that transaction — saw its uncommitted
 * rows, and was rolled back with it.
 *
 * Two halves:
 *
 *   1. REAL LocalDb, REAL SQLite (node:sqlite, one connection, so it has exactly
 *      the semantics that made this a bug: a connection sees its own
 *      uncommitted writes). Each case holds a transaction open, issues the bare
 *      statement beside it, then lets the transaction FAIL or COMMIT and asks
 *      what the statement did.
 *   2. A SCAN of `src/`. A bare call from inside a `runInTransaction` callback
 *      now waits for a turn that callback holds, and the callback waits for it:
 *      it never settles. Before this change such a call "worked" by silently
 *      joining the transaction, which is the defect, so the direct form is a
 *      finding. (A repository method with an optional `tx` called without one
 *      is the indirect form; a scan cannot see it — see LocalDb.execute.)
 *
 * MUTATIONS (each makes the named cases fail):
 *   - `execute` / `getFresh` / `getAllFresh` straight on the handle, not through
 *     `onWriteConnection`            → the "waits" and "rolled back" cases
 *   - one lane per LocalDb instead of per native handle → "two instances"
 *   - `takeTurn` not given back on a failed `requireDb` → "released while queued"
 */
import { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";
import { BACKGROUND_ORIGINS, LocalDb } from "@/infrastructure/db/LocalDb";
import { labelledDb } from "@/infrastructure/db/labelledDb";
import { startupMark } from "@/infrastructure/startup/startupMark";
import { MAILBOX_ORIGIN } from "@/infrastructure/delivery/mailboxCatchUp";
import { logger } from "@/infrastructure/logger";
import { ChangeEmitter, SYNC_APPLY_ORIGIN } from "@/infrastructure/db/changeEmitter";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { makeLocalDb, nodeSqliteAdapter } from "../helpers/localDb";

const DbClass = LocalDb;

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

/** Let every queued microtask and the adapter's own setImmediate hop run. */
async function settle(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>(r => setImmediate(r));
}

function gate() {
  let open!: () => void;
  const passed = new Promise<void>(r => {
    open = r;
  });
  return { passed, open };
}

interface Fixture {
  db: LocalDb;
  raw: DatabaseSync;
  adapter: ReturnType<typeof nodeSqliteAdapter>;
  rows: () => string[];
}

async function open(): Promise<Fixture> {
  const raw = new DatabaseSync(":memory:");
  const adapter = nodeSqliteAdapter(raw, []);
  const db = new DbClass(new ChangeEmitter(), { openFn: async () => adapter });
  await db.initialize();
  raw.exec(`CREATE TABLE lane_probe (id TEXT PRIMARY KEY, note TEXT)`);
  return {
    db,
    raw,
    adapter,
    rows: () =>
      (raw.prepare(`SELECT id FROM lane_probe ORDER BY id`).all() as Array<{ id: string }>).map(
        r => r.id,
      ),
  };
}

/**
 * A transaction that has written row A and is now waiting between its last
 * statement and its COMMIT — the window the bare statements used to fall into.
 */
async function holdOpen(db: LocalDb) {
  const reached = gate();
  const release = gate();
  let outcome: "commit" | "rollback" = "commit";
  const settled = db
    .runInTransaction(async tx => {
      await tx.execute(`INSERT INTO lane_probe (id, note) VALUES ('A', 'uncommitted')`);
      reached.open();
      await release.passed;
      if (outcome === "rollback") throw new Error("the transaction fails");
    })
    .then(
      () => "committed" as const,
      () => "rolled back" as const,
    );
  await reached.passed;
  return {
    /** End the transaction as asked and say how it ended. */
    finish: (how: "commit" | "rollback") => {
      outcome = how;
      release.open();
      return settled;
    },
  };
}

let f: Fixture;
beforeEach(async () => {
  f = await open();
});
afterEach(() => f.db.close());

// ---------------------------------------------------------------------------
// 1. Real LocalDb
// ---------------------------------------------------------------------------

describe("a bare write waits for the transaction that is open", () => {
  it("is not rolled back with it, and does not run until it is over", async () => {
    const held = await holdOpen(f.db);

    const write = f.db.execute(`INSERT INTO lane_probe (id, note) VALUES ('B', 'bare')`);
    await settle();
    // MUTATION: execute on the handle directly — B is inserted inside the open
    // transaction here, and the rollback below takes it away again.
    expect(f.rows()).toEqual(["A"]);

    expect(await held.finish("rollback")).toBe("rolled back");
    const result = await write;

    expect(result.rowsAffected).toBe(1);
    expect(f.rows()).toEqual(["B"]);
  });

  it("does not see the rows the transaction has not committed", async () => {
    const held = await holdOpen(f.db);

    const update = f.db.execute(`UPDATE lane_probe SET note = 'seen' WHERE id = 'A'`);
    await settle();
    await held.finish("rollback");

    // The row A never committed, so there was nothing for the statement to find.
    expect((await update).rowsAffected).toBe(0);
    expect(f.rows()).toEqual([]);
  });

  it("finds what the transaction committed, once it has", async () => {
    const held = await holdOpen(f.db);

    const update = f.db.execute(`UPDATE lane_probe SET note = 'seen' WHERE id = 'A'`);
    await settle();
    await held.finish("commit");

    expect((await update).rowsAffected).toBe(1);
    expect(f.raw.prepare(`SELECT note FROM lane_probe WHERE id = 'A'`).get()).toEqual({
      note: "seen",
    });
  });
});

describe("a fresh read waits for the transaction that is open", () => {
  it("getAllFresh never answers with a row that rolled back", async () => {
    const held = await holdOpen(f.db);

    const read = f.db.getAllFresh<{ id: string }>(`SELECT id FROM lane_probe`);
    await settle();
    await held.finish("rollback");

    // MUTATION: getAllFresh straight on the handle — [{ id: "A" }], a row the
    // outbox flusher would have sent and the server would have kept.
    expect(await read).toEqual([]);
  });

  it("getFresh never answers with a row that rolled back", async () => {
    const held = await holdOpen(f.db);

    const read = f.db.getFresh<{ id: string }>(`SELECT id FROM lane_probe WHERE id = 'A'`);
    await settle();
    await held.finish("rollback");

    expect(await read).toBeNull();
  });

  it("answers with the row once the transaction has committed it", async () => {
    const held = await holdOpen(f.db);

    const all = f.db.getAllFresh<{ id: string }>(`SELECT id FROM lane_probe`);
    const one = f.db.getFresh<{ id: string }>(`SELECT id FROM lane_probe WHERE id = 'A'`);
    await settle();
    await held.finish("commit");

    expect(await all).toEqual([{ id: "A" }]);
    expect(await one).toEqual({ id: "A" });
  });
});

describe("without a read connection, get and getAll are reads on the write connection", () => {
  // Tests, and the moment before the read connection opens. The same lane: such a
  // read must not see a transaction it does not belong to either.
  it("getAll never answers with a row that rolled back", async () => {
    const held = await holdOpen(f.db);

    const read = f.db.getAll<{ id: string }>(`SELECT id FROM lane_probe`);
    await settle();
    await held.finish("rollback");

    expect(await read).toEqual([]);
  });

  it("get never answers with a row that rolled back", async () => {
    const held = await holdOpen(f.db);

    const read = f.db.get<{ id: string }>(`SELECT id FROM lane_probe WHERE id = 'A'`);
    await settle();
    await held.finish("rollback");

    expect(await read).toBeNull();
  });
});

describe("the other users of the write handle take their turn too", () => {
  it("checkpointTruncate waits for the open transaction", async () => {
    const held = await holdOpen(f.db);
    let done = false;
    const checkpoint = f.db.checkpointTruncate().then(row => {
      done = true;
      return row;
    });
    await settle();
    expect(done).toBe(false);

    await held.finish("commit");
    await checkpoint;
    expect(done).toBe(true);
  });

  it("a transaction waits for a bare statement's turn, and the other way round", async () => {
    const order: string[] = [];
    const held = await holdOpen(f.db);

    const a = f.db.execute(`INSERT INTO lane_probe (id) VALUES ('B')`).then(() => order.push("B"));
    const b = f.db
      .runInTransaction(async tx => {
        // Inside this turn, B has already committed: it is first in the queue.
        order.push(`tx sees ${(await tx.getAll(`SELECT id FROM lane_probe`)).length}`);
        await tx.execute(`INSERT INTO lane_probe (id) VALUES ('C')`);
      })
      .then(() => order.push("C"));
    const c = f.db
      .getAllFresh(`SELECT id FROM lane_probe`)
      .then(r => order.push(`fresh ${r.length}`));

    await settle();
    expect(order).toEqual([]);
    await held.finish("commit");
    await Promise.all([a, b, c]);

    // FIFO: the held transaction (A), then B, then the transaction (A + B, adds
    // C), then the read (A + B + C).
    expect(order).toEqual(["B", "tx sees 2", "C", "fresh 3"]);
  });
});

describe("a turn is always given back", () => {
  it("a bare statement that fails does not stop the ones queued behind it", async () => {
    const held = await holdOpen(f.db);
    const bad = f.db.execute(`INSERT INTO no_such_table (x) VALUES (1)`);
    const good = f.db.execute(`INSERT INTO lane_probe (id) VALUES ('B')`);
    const bad_ = expect(bad).rejects.toThrow();

    await held.finish("commit");
    await bad_;
    expect((await good).rowsAffected).toBe(1);
  });

  it("a transaction that fails does not stop the bare statements queued behind it", async () => {
    const held = await holdOpen(f.db);
    const write = f.db.execute(`INSERT INTO lane_probe (id) VALUES ('B')`);

    expect(await held.finish("rollback")).toBe("rolled back");
    expect((await write).rowsAffected).toBe(1);
  });

  it("a caller queued when the instance is released is refused, and the turns behind it run", async () => {
    // The Forget path releases the handles while callers are still queued. The
    // refused one must hand its turn on, or everything after it waits forever.
    const held = await holdOpen(f.db);
    const refused = f.db.execute(`INSERT INTO lane_probe (id) VALUES ('B')`);
    const refusal = expect(refused).rejects.toThrow(/not initialized/);

    await f.db.close();
    await held.finish("commit");
    await refusal;

    // The native handle is still there (close() releases references only). A new
    // instance over it must get a turn at once.
    const next = new DbClass(new ChangeEmitter(), { openFn: async () => f.adapter });
    await next.initialize();
    expect((await next.execute(`INSERT INTO lane_probe (id) VALUES ('C')`)).rowsAffected).toBe(1);
    await next.close();
  });
});

describe("the lane belongs to the native handle", () => {
  it("two instances over one handle take turns instead of colliding", async () => {
    // The account cache hands the same native handle to a later instance. A queue
    // per instance let the second BEGIN reach a connection with a transaction
    // open ("cannot start a transaction within a transaction").
    const second = new DbClass(new ChangeEmitter(), { openFn: async () => f.adapter });
    await second.initialize();

    const held = await holdOpen(f.db);
    // MUTATION: a lane per LocalDb — this BEGIN is issued at once and throws.
    const other = second.runInTransaction(async tx => {
      await tx.execute(`INSERT INTO lane_probe (id) VALUES ('B')`);
    });
    const bare = second.execute(`INSERT INTO lane_probe (id) VALUES ('C')`);
    await settle();
    expect(f.rows()).toEqual(["A"]);

    expect(await held.finish("rollback")).toBe("rolled back");
    await other;
    await bare;
    expect(f.rows()).toEqual(["B", "C"]);
    await second.close();
  });
});

describe("a repository read made inside a transaction goes through its tx", () => {
  // The indirect form of the hang: `find(c, u)` without a `tx` reads the
  // database handle, which now waits for the transaction the caller is inside.
  // Each of these returned for a caller inside a transaction only because the
  // read used to join it (or, in production, because it ran on the read
  // connection and saw a view that could not include the transaction's own
  // writes). They take the `tx` now, and see what the transaction wrote.
  it("participants: find and findOtherForEncryption see the row this transaction wrote", async () => {
    const g = await makeLocalDb();
    try {
      const repo = new ConversationParticipantRepository(g.db as never);
      const seen = await g.db.runInTransaction(async tx => {
        await tx.execute(
          `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
           VALUES ('c1', 'DIRECT', 'ACTIVE', 'me', 't', 't')`,
        );
        await tx.execute(
          `INSERT INTO conversation_participants
             (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
           VALUES ('c1:peer', 'c1', 'peer', 'MEMBER', 't', 'ACCEPTED')`,
        );
        return {
          found: await repo.find("c1", "peer", tx),
          other: await repo.findOtherForEncryption("c1", "me", tx),
        };
      });
      expect(seen.found?.user_id).toBe("peer");
      expect(seen.other?.user_id).toBe("peer");
    } finally {
      await g.close();
    }
  });

  it("messages: findById answers inside a transaction", async () => {
    const g = await makeLocalDb();
    try {
      const repo = new MessageRepository(g.db as never);
      expect(await g.db.runInTransaction(tx => repo.findById("nothing", tx))).toBeNull();
    } finally {
      await g.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 2. The scan
// ---------------------------------------------------------------------------

const BARE_CALLS = new Set([
  "execute",
  "get",
  "getAll",
  "getFresh",
  "getAllFresh",
  "runInTransaction",
  "checkpointTruncate",
]);

/** A receiver that is a database handle, not a `tx` and not a Map. */
const DB_RECEIVER = /(^|\.)db$/;

/**
 * Calls that take a turn of their own on the write connection whatever their receiver: `claimForStart` claims and reads back in its own transaction, and inside
 * another one it would wait for the turn that transaction holds.
 */
const OWN_TURN_CALLS = new Set(["claimForStart"]);

/**
 * Every call on a database handle made from inside the literal callback of a
 * `runInTransaction(...)`, as `line: text`.
 */
export function bareCallsInTransactions(source: string, fileName: string): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "runInTransaction" &&
      n.arguments.length > 0 &&
      (ts.isArrowFunction(n.arguments[0]) || ts.isFunctionExpression(n.arguments[0]))
    ) {
      const walk = (x: ts.Node): void => {
        if (
          ts.isCallExpression(x) &&
          ts.isPropertyAccessExpression(x.expression) &&
          ((BARE_CALLS.has(x.expression.name.text) &&
            DB_RECEIVER.test(x.expression.expression.getText(sf))) ||
            OWN_TURN_CALLS.has(x.expression.name.text))
        ) {
          const line = sf.getLineAndCharacterOfPosition(x.getStart(sf)).line + 1;
          found.push(`${line}: ${x.getText(sf).replace(/\s+/g, " ").slice(0, 80)}`);
        }
        ts.forEachChild(x, walk);
      };
      walk((n.arguments[0] as ts.ArrowFunction | ts.FunctionExpression).body);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

describe("no transaction callback calls the database handle", () => {
  it("finds the calls it exists to find", () => {
    const source = `
      async function a(deps) {
        await deps.db.runInTransaction(async tx => {
          await tx.execute("INSERT 1");
          await deps.db.execute("INSERT 2");
          const r = await this.db.getFresh("SELECT 3");
          await helper(async () => infra.db.getAllFresh("SELECT 4"));
          await db.get("SELECT 5");
          await db.runInTransaction(async inner => inner.execute("INSERT 6"));
          await this.deps.outbox.claimForStart("row-7");
        });
      }`;
    // MUTATION: `claimForStart` not scanned — a start inside a transaction hangs.
    expect(bareCallsInTransactions(source, "a.ts").map(l => l.split(": ")[1])).toEqual([
      'deps.db.execute("INSERT 2")',
      'this.db.getFresh("SELECT 3")',
      'infra.db.getAllFresh("SELECT 4")',
      'db.get("SELECT 5")',
      'db.runInTransaction(async inner => inner.execute("INSERT 6"))',
      'this.deps.outbox.claimForStart("row-7")',
    ]);
  });

  it("leaves alone what is not the handle", () => {
    const source = `
      async function a(deps) {
        await deps.db.runInTransaction(async tx => {
          await tx.execute("INSERT 1");
          const row = await tx.get("SELECT 2");
          const m = seen.get("k");
          await deps.messageRepo.findById("x", tx);
        });
        await deps.db.execute("OUTSIDE a transaction");
      }`;
    expect(bareCallsInTransactions(source, "a.ts")).toEqual([]);
  });

  it("holds for every file under src/", () => {
    const SRC = path.join(__dirname, "..", "..", "src");
    const findings: string[] = [];
    const walkDir = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkDir(full);
        else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
          const text = fs.readFileSync(full, "utf8");
          if (!text.includes("runInTransaction")) continue;
          for (const hit of bareCallsInTransactions(text, full)) {
            findings.push(`${path.relative(SRC, full)}:${hit}`);
          }
        }
      }
    };
    walkDir(SRC);
    expect(findings).toEqual([]);
  });
});

describe("the start-up writers are named on the lane", () => {
  const root = fs.readFileSync(
    path.join(__dirname, "..", "..", "src", "infrastructure", "CompositionRoot.ts"),
    "utf8",
  );
  const labels = [...root.matchAll(/labelledDb\([A-Za-z]+, "([a-z-]+)"\)/g)].map(m => m[1]);

  it("every label the composition root gives is a background origin, and none is the mailbox's or the sync's", () => {
    expect(new Set(labels)).toEqual(
      new Set(["records", "doors", "profiles", "glog", "retries", "prekeys", "tokens"]),
    );
    for (const label of labels) {
      // MUTATION: a label left out of BACKGROUND_ORIGINS — its turns are measured as a person's.
      expect([label, BACKGROUND_ORIGINS.has(label)]).toEqual([label, true]);
      // A label is the second argument of every change handler: the mailbox's and the sync's
      // own changes are told apart by theirs.
      expect(label).not.toBe(MAILBOX_ORIGIN);
      expect(label).not.toBe(SYNC_APPLY_ORIGIN);
    }
  });

  it("a labelled handle names its transactions, keeps an origin given, and forwards the rest", async () => {
    const f = await open();
    const seen: Array<string | null> = [];
    const spy = jest.spyOn(f.db, "runInTransaction");
    const doors = labelledDb(f.db, "doors");
    await doors.runInTransaction(async tx => {
      await tx.execute(`INSERT INTO lane_probe (id, note) VALUES ('L', 'labelled')`);
    });
    await doors.runInTransaction(async () => undefined, { origin: "mailbox" });
    for (const call of spy.mock.calls) seen.push(call[1]?.origin ?? null);
    // MUTATION: the origin overwritten — the mailbox's own changes told as the doors'.
    expect(seen).toEqual(["doors", "mailbox"]);
    expect(await doors.getFresh<{ id: string }>(`SELECT id FROM lane_probe`)).toEqual({ id: "L" });
    // MUTATION: bound on every access — every statement through the handle allocates a closure.
    expect(doors.getFresh).toBe(doors.getFresh);
  });

  it("where the write connection's time goes: per turn name, never an argument", async () => {
    const f = await open();
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    f.db.summaryBegin();
    await f.db.runInTransaction(
      async tx => {
        await tx.execute(`INSERT INTO lane_probe (id, note) VALUES (?, ?)`, ["S", "secret-note"]);
      },
      { origin: "doors" },
    );
    f.db.summaryEnd("pull_at_tip", true);
    const lines = info.mock.calls.filter(([m]) => m === "db.lane_summary");
    expect(lines).toHaveLength(1);
    const line = lines[0][1] as { label: string; turns: number; top: Array<{ name: string }> };
    expect(line.label).toBe("pull_at_tip");
    expect(line.top.map(t => t.name)).toContain("doors");
    expect(JSON.stringify(line)).not.toContain("secret-note");
    // Closed: nothing more is said.
    f.db.summaryEnd("later");
    expect(info.mock.calls.filter(([m]) => m === "db.lane_summary")).toHaveLength(1);
  });
});

describe("the start-up measurement costs a release build nothing", () => {
  const g = globalThis as unknown as { __DEV__: boolean };
  afterEach(() => {
    g.__DEV__ = true;
    jest.restoreAllMocks();
  });

  /** The clock reads one transaction of `n` statements makes. */
  async function clockReads(f: Fixture, n: number): Promise<number> {
    const now = jest.spyOn(performance, "now");
    const before = now.mock.calls.length;
    await f.db.runInTransaction(
      async tx => {
        for (let i = 0; i < n; i++) await tx.get(`SELECT COUNT(*) AS n FROM lane_probe`);
      },
      { origin: "doors" },
    );
    const reads = now.mock.calls.length - before;
    now.mockRestore();
    return reads;
  }

  it("a release build wraps no statement: a transaction's clock reads do not grow with its statements", async () => {
    const f = await open();
    g.__DEV__ = false;
    const one = await clockReads(f, 1);
    const six = await clockReads(f, 6);
    // MUTATION: wrapped in every build — every statement of a release build pays an extra hop.
    expect(six).toBe(one);
    // A development build times each statement.
    g.__DEV__ = true;
    expect(await clockReads(f, 6)).toBeGreaterThan(await clockReads(f, 1));
  });

  it("a release build opens no window, counts no turn and says no start-up mark", async () => {
    const f = await open();
    g.__DEV__ = false;
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    f.db.summaryBegin();
    await f.db.runInTransaction(async tx => {
      await tx.execute(`INSERT INTO lane_probe (id, note) VALUES ('R', 'release')`);
    });
    f.db.summaryEnd("first_pull_ended", true);
    startupMark("live");
    const said = info.mock.calls.map(([m]) => m);
    expect(said).not.toContain("db.lane_summary");
    // MUTATION: said in every build — a release build logs a line at every step of its start.
    expect(said).not.toContain("startup.mark");
  });

  it("the composition root counts the address's calls in a development build only", () => {
    const root = fs.readFileSync(
      path.join(__dirname, "..", "..", "src", "infrastructure", "CompositionRoot.ts"),
      "utf8",
    );
    // MUTATION: counted in every build — every door and group-log call of a release build counted.
    expect(root).toMatch(
      /const planeCount = startupMeasuring\(\) \? new PlaneCount\(\) : undefined;/,
    );
    expect(root).not.toMatch(/new PlaneCount\(\);/);
  });
});
