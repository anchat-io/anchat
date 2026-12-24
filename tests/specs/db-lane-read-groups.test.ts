/**
 * Reads on the write connection stop paying one JS round trip each while they hold the lane.
 *
 * A return's catch-up put 60-80 turns on the one write lane, most of them single reads, and
 * each held the lane for a JS round trip of its own while the thread was busy (300-800 ms a
 * turn): a tap's write waited 30 s. Now consecutive reads are granted together, an identical
 * read queued with only reads between joins the first, and the order between reads and writes
 * is what it was: a read sees every write queued ahead of it and none queued after it.
 * A lane that queued 20 turns or more says so in one `db.lane_burst` line when it drains.
 *
 * REAL LocalDb over real SQLite (node:sqlite). The adapter counts the reads it is asked for
 * and how many are in flight at once, and can hold a read's answer after it was taken, as a
 * native call answers later than it reads.
 *
 * MUTATIONS (each makes the named case fail):
 *   - no groups (`next` grants one waiter)          → "granted together, in ask order"
 *   - a group taken across a queued write           → "a write between two reads splits them"
 *   - a join across a queued write                  → "with a write between them, two"
 *   - joined callers handed the shared rows          → "its own rows"
 *   - a join of a granted read                      → "never joins a read already granted"
 *   - a lone SELECT read through a transaction again     → "rides in the group"
 *   - a fresh `load` inside a transaction that also writes → "never inside a transaction"
 *   - group members not waiting for the owed ROLLBACK  → "waits for the owed ROLLBACK"
 *   - `db.lane_burst` said per turn                 → "one line for a burst of 25"
 *   - the burst threshold dropped                   → "nothing below 20"
 */
import { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";
import { LocalDb } from "@/infrastructure/db/LocalDb";
import { ChangeEmitter } from "@/infrastructure/db/changeEmitter";
import { logger } from "@/infrastructure/logger";
import { AccountRecordRepository } from "@/data/repositories/AccountRecordRepository";
import { GroupLogStore } from "@/infrastructure/grouplog/GroupLogStore";
import { AccountRecordSync } from "@/infrastructure/records/AccountRecordSync";
import { nodeSqliteAdapter } from "../helpers/localDb";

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

/** The adapter's reads, counted: each statement asked for, and the most in flight at once. */
interface ReadCount {
  asked: string[];
  inFlight: number;
  maxInFlight: number;
  /** While set, a read's rows are taken when asked and answered only when this opens. */
  hold: Promise<void> | null;
  /** The next ROLLBACK the adapter is asked for fails (a transaction left open). */
  failRollback: boolean;
  /** Every ROLLBACK the adapter ran. */
  rollbacks: number;
  /** Every BEGIN the adapter ran. */
  begins: number;
}

async function openDb(): Promise<{ db: LocalDb; raw: DatabaseSync; reads: ReadCount }> {
  const raw = new DatabaseSync(":memory:");
  const base = nodeSqliteAdapter(raw, []);
  const reads: ReadCount = {
    asked: [],
    inFlight: 0,
    maxInFlight: 0,
    hold: null,
    failRollback: false,
    rollbacks: 0,
    begins: 0,
  };
  const counted =
    <R>(read: (sql: string, ...args: unknown[]) => Promise<R>) =>
    async (sql: string, ...args: unknown[]): Promise<R> => {
      reads.asked.push(`${sql} ${JSON.stringify(args)}`);
      reads.inFlight += 1;
      reads.maxInFlight = Math.max(reads.maxInFlight, reads.inFlight);
      const rows = await read(sql, ...args);
      // A native answer arrives on a later turn of the loop.
      await new Promise<void>(r => setImmediate(r));
      if (reads.hold) await reads.hold;
      reads.inFlight -= 1;
      return rows;
    };
  // BEGIN and ROLLBACK are counted on either call that could carry them.
  const control = (sql: string) => {
    if (sql === "BEGIN") reads.begins += 1;
    if (sql === "ROLLBACK") {
      if (reads.failRollback) {
        reads.failRollback = false;
        throw new Error("the ROLLBACK was refused");
      }
      reads.rollbacks += 1;
    }
  };
  const adapter = {
    ...base,
    runAsync: async (sql: string, ...args: unknown[]) => {
      control(sql);
      return base.runAsync(sql, ...args);
    },
    execAsync: async (sql: string) => {
      control(sql);
      return base.execAsync(sql);
    },
    getFirstAsync: counted(base.getFirstAsync),
    getAllAsync: counted(base.getAllAsync),
  };
  const db = new LocalDb(new ChangeEmitter(), { openFn: async () => adapter });
  await db.initialize();
  raw.exec(`CREATE TABLE probe (id TEXT PRIMARY KEY)`);
  reads.asked.length = 0;
  reads.maxInFlight = 0;
  return { db, raw, reads };
}

/** A transaction that wrote `A` and waits before its COMMIT. */
async function holdOpen(db: LocalDb) {
  const reached = gate();
  const release = gate();
  const done = db.runInTransaction(async tx => {
    await tx.execute(`INSERT INTO probe (id) VALUES ('A')`);
    reached.open();
    await release.passed;
  });
  await reached.passed;
  return {
    commit: async () => {
      release.open();
      await done;
    },
  };
}

const IDS = `SELECT id FROM probe ORDER BY id`;
const ids = (rows: Array<{ id: string }>) => rows.map(r => r.id);
const asked = (reads: ReadCount, sql: string) => reads.asked.filter(a => a.startsWith(sql)).length;

let f: { db: LocalDb; raw: DatabaseSync; reads: ReadCount };
let info: jest.SpyInstance;
beforeEach(async () => {
  f = await openDb();
  info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
});
afterEach(async () => {
  info.mockRestore();
  await f.db.close();
});

describe("reads queued behind a write", () => {
  it("are granted together after it, in ask order", async () => {
    const held = await holdOpen(f.db);
    const order: number[] = [];
    const reads = Array.from({ length: 10 }, (_, i) =>
      f.db.getFresh<{ n: number }>(`SELECT COUNT(*) + ? AS n FROM probe`, [i]).then(row => {
        order.push(i);
        return row?.n;
      }),
    );
    await settle();
    expect(f.reads.asked).toEqual([]);
    await held.commit();
    const answers = await Promise.all(reads);
    // MUTATION (one waiter per grant): one read in flight at a time.
    expect(f.reads.maxInFlight).toBe(10);
    expect(order).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(f.reads.asked.map(a => a.slice(-4))).toEqual(
      Array.from({ length: 10 }, (_, i) => `[[${i}]]`.slice(-4)),
    );
    // Each sees the transaction queued ahead of it.
    expect(answers).toEqual(Array.from({ length: 10 }, (_, i) => 1 + i));
  });

  it("a write between two reads splits them: the first does not see it, the second does", async () => {
    const held = await holdOpen(f.db);
    const first = f.db.getAllFresh<{ id: string }>(IDS);
    const write = f.db.execute(`INSERT INTO probe (id) VALUES ('B')`);
    const second = f.db.getAllFresh<{ id: string }>(`SELECT id FROM probe ORDER BY id DESC`);
    await settle();
    await held.commit();
    await write;
    // A read never sees a write queued after it.
    expect(ids(await first)).toEqual(["A"]);
    // MUTATION (group across the write): ["A"] — the second ran beside the first.
    expect(ids(await second)).toEqual(["B", "A"]);
  });
});

describe("a group of reads after a transaction left open", () => {
  it("waits for the owed ROLLBACK, paid once, and none sees the rolled-back row", async () => {
    const reached = gate();
    const fail = gate();
    f.reads.failRollback = true;
    const failed = f.db
      .runInTransaction(async tx => {
        await tx.execute(`INSERT INTO probe (id) VALUES ('A')`);
        reached.open();
        await fail.passed;
        throw new Error("the transaction fails");
      })
      .catch(() => undefined);
    await reached.passed;
    const reads = [
      f.db.getAllFresh<{ id: string }>(IDS),
      f.db.getFresh<{ n: number }>(`SELECT COUNT(*) AS n FROM probe`),
      f.db.getAllFresh<{ id: string }>(`SELECT id FROM probe WHERE id = 'A'`),
    ];
    await settle();
    fail.open();
    await failed;
    const [all, count, a] = await Promise.all(reads);
    expect(f.reads.maxInFlight).toBe(3);
    expect(f.reads.rollbacks).toBe(1);
    // MUTATION (members after the first do not wait for the payment): they read the open
    // transaction's 'A'.
    expect(ids(all as Array<{ id: string }>)).toEqual([]);
    expect((count as { n: number } | null)?.n).toBe(0);
    expect(a).toEqual([]);
  });
});

describe("an identical read", () => {
  it("with only reads between them, issues one statement", async () => {
    const held = await holdOpen(f.db);
    const first = f.db.getAllFresh<{ id: string }>(IDS);
    const other = f.db.getFresh<{ n: number }>(`SELECT COUNT(*) AS n FROM probe`);
    const again = f.db.getAllFresh<{ id: string }>(IDS);
    await settle();
    await held.commit();
    const [a, , b] = await Promise.all([first, other, again]);
    expect(asked(f.reads, IDS)).toBe(1);
    expect(ids(a)).toEqual(["A"]);
    expect(ids(b)).toEqual(["A"]);
    // Each caller its own array.
    expect(a).not.toBe(b);
  });

  it("hands each joined caller its own rows: one changing a row never changes another's", async () => {
    const held = await holdOpen(f.db);
    const ROW = `SELECT id FROM probe WHERE id = 'A'`;
    const list = [f.db.getAllFresh<{ id: string }>(IDS), f.db.getAllFresh<{ id: string }>(IDS)];
    const one = [f.db.getFresh<{ id: string }>(ROW), f.db.getFresh<{ id: string }>(ROW)];
    await settle();
    await held.commit();
    const [listA, listB] = await Promise.all(list);
    const [oneA, oneB] = await Promise.all(one);
    expect(asked(f.reads, IDS)).toBe(1);
    expect(asked(f.reads, ROW)).toBe(1);
    listA[0].id = "changed";
    oneA!.id = "changed";
    // MUTATION (the shared row handed to both): "changed" in the other caller's answer too.
    expect(ids(listB)).toEqual(["A"]);
    expect(oneB).toEqual({ id: "A" });
  });

  it("with a write between them, two: the second sees the write", async () => {
    const held = await holdOpen(f.db);
    const first = f.db.getAllFresh<{ id: string }>(IDS);
    const write = f.db.execute(`INSERT INTO probe (id) VALUES ('B')`);
    const again = f.db.getAllFresh<{ id: string }>(IDS);
    await settle();
    await held.commit();
    await write;
    expect(ids(await first)).toEqual(["A"]);
    // MUTATION (join across the write): ["A"], one statement.
    expect(ids(await again)).toEqual(["A", "B"]);
    expect(asked(f.reads, IDS)).toBe(2);
  });

  it("never joins a read already granted: a commit may land after it ran", async () => {
    const answer = gate();
    f.reads.hold = answer.passed;
    // Granted at once (the lane is idle) and read, its answer not back yet.
    const first = f.db.getAllFresh<{ id: string }>(IDS);
    await settle();
    expect(asked(f.reads, IDS)).toBe(1);
    // Committed after the first read ran (another connection's write, as far as it knows).
    f.raw.exec(`INSERT INTO probe (id) VALUES ('C')`);
    const again = f.db.getAllFresh<{ id: string }>(IDS);
    f.reads.hold = null;
    answer.open();
    expect(ids(await first)).toEqual([]);
    // MUTATION (join a granted read): [] — the answer from before the commit.
    expect(ids(await again)).toEqual(["C"]);
  });
});

describe("db.lane_burst", () => {
  const bursts = () => info.mock.calls.filter(c => c[0] === "db.lane_burst").map(c => c[1]);

  it("one line for a burst of 25, with its counts, when the lane drains", async () => {
    const held = await holdOpen(f.db);
    const turns: Array<Promise<unknown>> = [];
    for (let i = 0; i < 12; i++) {
      turns.push(f.db.execute(`INSERT INTO probe (id) VALUES (?)`, [`w${i}`]));
      turns.push(f.db.getFresh(`SELECT COUNT(*) + ? AS n FROM probe`, [i]));
    }
    await settle();
    await held.commit();
    await Promise.all(turns);
    await settle();
    // MUTATION (said per turn): 25 lines.
    expect(bursts()).toHaveLength(1);
    const [burst] = bursts();
    expect(burst).toMatchObject({ turns: 25, max_ahead: 24, reads: 12, writes: 13 });
    expect(burst.top).toEqual([
      { name: "INSERT INTO probe (id) VALUES (?)", turns: 12 },
      { name: "SELECT COUNT(*) + ? AS n FROM probe", turns: 12 },
      { name: "INSERT INTO probe (id) VALUES ('A')", turns: 1 },
    ]);
    expect(typeof burst.ms).toBe("number");
  });

  it("nothing below 20 turns ahead", async () => {
    const held = await holdOpen(f.db);
    const turns = Array.from({ length: 15 }, (_, i) =>
      f.db.execute(`INSERT INTO probe (id) VALUES (?)`, [`w${i}`]),
    );
    await settle();
    await held.commit();
    await Promise.all(turns);
    await settle();
    // MUTATION (threshold dropped): one line.
    expect(bursts()).toEqual([]);
  });
});

describe("a lone SELECT that opened a transaction of its own is a fresh read", () => {
  /** A read queued behind the open transaction beside `lone`: both ride in one group. */
  async function besideARead(lone: () => Promise<unknown>) {
    const held = await holdOpen(f.db);
    const begins = f.reads.begins;
    const reads = [f.db.getFresh(`SELECT COUNT(*) AS n FROM probe`), lone()];
    await settle();
    await held.commit();
    const [, answer] = await Promise.all(reads);
    return { answer, begins: f.reads.begins - begins };
  }

  it("the group log's row, read by a caller holding no transaction, rides in the group", async () => {
    const { answer, begins } = await besideARead(() => new GroupLogStore().load("conv-1", f.db));
    expect(answer).toBeNull();
    // MUTATION (`runInTransaction(tx => store.load(conv, tx))`): a BEGIN, and a turn of its own.
    expect(begins).toBe(0);
    expect(f.reads.maxInFlight).toBe(2);
  });

  it("the intro record read fresh rides in the group and sees what committed", async () => {
    await f.db.execute(
      `INSERT INTO account_records_local (record_id, kind, key, epoch, version, set_at, body, deleted)
       VALUES ('r-intro', 'intro', 'self', 1, 1, 1, '{"door":"d-1"}', 0)`,
    );
    f.reads.maxInFlight = 0;
    const records = new AccountRecordSync({
      repo: new AccountRecordRepository(f.db),
    } as never);
    const { answer, begins } = await besideARead(() => records.read("intro", "self", "fresh"));
    expect(answer).toEqual({ door: "d-1" });
    expect(begins).toBe(0);
    expect(f.reads.maxInFlight).toBe(2);
  });
});

describe("the group log's row, at its call sites", () => {
  const DIR = path.join(__dirname, "../../src/infrastructure/grouplog");
  /** Every `<store>.load(conv, via)` in the group log's files, and whether a transaction's callback holds it. */
  function loads() {
    const found: Array<{ at: string; via: string; inTransaction: boolean; alone: boolean }> = [];
    for (const file of fs.readdirSync(DIR).filter(n => n.endsWith(".ts"))) {
      const text = fs.readFileSync(path.join(DIR, file), "utf8");
      const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node) => {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "load" &&
          /(store|st)$/.test(node.expression.expression.getText(sf)) &&
          node.arguments.length === 2
        ) {
          let callback: ts.Node | undefined;
          for (let up: ts.Node | undefined = node.parent; up; up = up.parent) {
            if (
              (ts.isArrowFunction(up) || ts.isFunctionExpression(up)) &&
              ts.isCallExpression(up.parent) &&
              up.parent.expression.getText(sf).endsWith("runInTransaction")
            ) {
              callback = up;
              break;
            }
          }
          const body = callback && (callback as ts.ArrowFunction).body;
          const alone =
            !!body &&
            (body === node ||
              (ts.isParenthesizedExpression(body) && body.expression === node) ||
              (ts.isBlock(body) &&
                body.statements.length === 1 &&
                body.statements[0].getText(sf).includes(node.getText(sf))));
          found.push({
            at: `${file}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}`,
            via: node.arguments[1].getText(sf),
            inTransaction: callback !== undefined,
            alone,
          });
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
    return found;
  }

  it("is never read fresh inside a transaction: a turn the transaction holds would wait for it", () => {
    // MUTATION (a writing transaction's `load(conv, tx)` made `load(conv, db)`): listed here.
    expect(loads().filter(l => l.inTransaction && l.via !== "tx")).toEqual([]);
  });

  it("is never the one statement of a transaction opened for it", () => {
    // MUTATION (a converted site back to `runInTransaction(tx => store.load(conv, tx))`).
    expect(loads().filter(l => l.inTransaction && l.alone)).toEqual([]);
  });
});
