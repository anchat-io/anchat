/**
 * The server migration runner's statement sequence, EXECUTED.
 *
 * serverless/migrate applies each migration in ONE transaction with its
 * schema_migrations row, and tolerates no error: the first statement that
 * fails rolls the migration back and fails the run. That is only livable if
 * every migration applies cleanly on an empty namespace — the old runner
 * logged and passed "already exists" and "no such table", which is how drift
 * went unseen. The Go tests hold the runner's shape; text cannot show what the
 * SQL does.
 *
 * So this runs the exact sequence the runner sends the host for an empty
 * namespace — asked fresh from `go test -run TestMigrate_sequence`, because a
 * committed copy would go stale with every migration anyone adds — against a
 * real SQLite that already holds the gateway's own tables (a namespace has them
 * before the first migration), each transaction as the host runs it: whole, at
 * the statement that failed.
 */
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");

interface Op {
  sql: string;
  args?: unknown[];
}
interface Migration {
  version: number;
  name: string;
  transactions: Op[][];
}
interface Sequence {
  ensure: string[];
  migrations: Migration[];
}

const MAX_OPS = 100; // what Orama refuses to run in one transaction
const MARKER = "INSERT INTO schema_migrations";

let seq: Sequence;
beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), "migrate-seq-"));
  try {
    const out = join(dir, "sequence.json");
    execFileSync("go", ["test", "-count=1", "-run", "^TestMigrate_sequence$", "."], {
      cwd: join(ROOT, "serverless", "migrate"),
      env: { ...process.env, MIGRATE_SEQUENCE_OUT: out },
      stdio: "pipe",
      timeout: 240_000,
    });
    seq = JSON.parse(readFileSync(out, "utf8")) as Sequence;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 300_000);

/** A namespace before its first migration: the gateway's tables, nothing else. */
function namespace(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(join(ROOT, "scripts", "db-lint-server.platform.sql"), "utf8"));
  for (const stmt of seq.ensure) db.exec(stmt);
  return db;
}

/** One transaction as the host runs it: every op, rolled back whole at the
 *  first that fails — and then the index of the one that failed. */
function transaction(db: DatabaseSync, ops: Op[]): { failedAt: number; error: string } | null {
  db.exec("BEGIN");
  for (const [i, op] of ops.entries()) {
    try {
      db.prepare(op.sql).run(...((op.args ?? []) as never[]));
    } catch (e) {
      db.exec("ROLLBACK");
      return { failedAt: i, error: String(e) };
    }
  }
  db.exec("COMMIT");
  return null;
}

/** A whole migration: its transactions in order, stopping at the first failure. */
function applyMigration(db: DatabaseSync, m: Migration) {
  for (const tx of m.transactions) {
    const failed = transaction(db, tx);
    if (failed) return failed;
  }
  return null;
}

const objects = (db: DatabaseSync) =>
  (
    db
      .prepare(
        "SELECT type, name, tbl_name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
      )
      .all() as { type: string; name: string; tbl_name: string }[]
  ).map(o => `${o.type} ${o.name} on ${o.tbl_name}`);

const columns = (db: DatabaseSync) =>
  (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[]
  ).map(
    t =>
      `${t.name}(${(
        db.prepare(`PRAGMA table_info("${t.name}")`).all() as {
          name: string;
          type: string;
          notnull: number;
          dflt_value: unknown;
          pk: number;
        }[]
      )
        .map(c => `${c.name} ${c.type} ${c.notnull} ${c.dflt_value ?? ""} ${c.pk}`)
        .join(", ")})`,
  );

describe("the runner's sequence, on an empty namespace", () => {
  test("every server migration applies, each transaction whole, no statement failing", () => {
    // The baseline and the seeds after it (the baseline squash), at the least.
    expect(seq.migrations.map(m => m.version)).toEqual(expect.arrayContaining([2, 338]));
    const db = namespace();
    for (const m of seq.migrations) {
      // No error is tolerated by the runner, so none may occur here.
      const failed = applyMigration(db, m);
      expect(
        failed && `${String(m.version).padStart(4, "0")}_${m.name}: ${failed.error}`,
      ).toBeNull();
    }
    const recorded = db
      .prepare("SELECT version, name FROM schema_migrations ORDER BY version")
      .all();
    expect(recorded).toEqual(seq.migrations.map(m => ({ version: m.version, name: m.name })));
    db.close();
  });

  test("it ends in the schema the migration files build, object for object and column for column", () => {
    const run = namespace();
    for (const m of seq.migrations) expect(applyMigration(run, m)).toBeNull();

    // The other way: every server migration file, exec'd whole, as the lint does.
    const direct = namespace();
    const dir = join(ROOT, "db", "migrations");
    for (const f of readdirSync(dir)
      .filter(n => n.endsWith(".sql"))
      .sort()) {
      const sql = readFileSync(join(dir, f), "utf8");
      const target = /--\s*@target:\s*([^\n\r]+)/i.exec(sql)?.[1] ?? "server,local";
      if (
        !target
          .split(",")
          .map(t => t.trim())
          .includes("server")
      )
        continue;
      direct.exec(sql);
    }
    expect(objects(run)).toEqual(objects(direct));
    expect(columns(run)).toEqual(columns(direct));
    run.close();
    direct.close();
  });

  test("a transaction holds what Orama allows, and no op is a comment on its own", () => {
    for (const m of seq.migrations) {
      for (const tx of m.transactions) {
        expect(tx.length).toBeLessThanOrEqual(MAX_OPS);
        for (const op of tx) {
          const code = op.sql
            .replace(/--[^\n]*/g, "")
            .replace(/\/\*[\s\S]*?\*\//g, "")
            .trim();
          expect(code).not.toBe("");
        }
      }
      // The row is in the migration's LAST transaction and nowhere else.
      m.transactions.forEach((tx, i) => {
        const rows = tx.filter(op => op.sql.startsWith(MARKER));
        expect(rows).toHaveLength(i === m.transactions.length - 1 ? 1 : 0);
      });
    }
  });
});

describe("a migration is applied whole or not at all", () => {
  test("one that fits is one transaction, and a statement failing in it leaves nothing, its row included", () => {
    // 0338 (the seeds) is the first migration after the baseline: one transaction.
    const m = seq.migrations.find(x => x.version === 338)!;
    expect(m.transactions).toHaveLength(1);
    const db = namespace();
    for (const before of seq.migrations.filter(x => x.version < 338))
      expect(applyMigration(db, before)).toBeNull();
    const had = objects(db);

    // The runner's own ops, plus one that fails at the end: the migration's
    // statements and its row all ran before it, and all go.
    const failing: Op[] = [
      ...m.transactions[0],
      { sql: "INSERT INTO migrate_no_such_table VALUES (1)" },
    ];
    const failed = transaction(db, failing);
    expect(failed?.failedAt).toBe(failing.length - 1);
    expect(objects(db)).toEqual(had);
    expect(db.prepare("SELECT 1 FROM schema_migrations WHERE version = 338").get()).toBeUndefined();
    // 0338 writes rows, not objects: the rollback is seen in them.
    // MUTATION: each op its own transaction — the seeds stay with the row gone.
    for (const table of ["app_min_builds", "trial_offer"])
      expect({ table, rows: db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() }).toEqual({
        table,
        rows: { n: 0 },
      });

    // And the same migration, unbroken, applies.
    expect(applyMigration(db, m)).toBeNull();
    expect(db.prepare("SELECT 1 FROM schema_migrations WHERE version = 338").get()).toBeDefined();
    expect(db.prepare("SELECT COUNT(*) AS n FROM app_min_builds").get()).toEqual({ n: 2 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM trial_offer").get()).toEqual({ n: 1 });
    db.close();
  });

  test("a second runner applying a migration the first already recorded loses at its row, and changes nothing", () => {
    const db = namespace();
    for (const m of seq.migrations) expect(applyMigration(db, m)).toBeNull();
    const had = objects(db);
    const m = seq.migrations.find(x => x.version === 338)!;

    const failed = transaction(db, m.transactions[0]);
    expect(failed).not.toBeNull();
    expect(objects(db)).toEqual(had);
    db.close();
  });

  test("a baseline too long for one transaction is repeatable: a failure part-way, then the whole run again", () => {
    const baseline = seq.migrations.find(x => x.transactions.length > 1)!;
    expect(baseline.version).toBe(2);
    const db = namespace();

    // First transaction commits, the second fails at its last statement
    // before the row: the namespace holds a part of the baseline, unrecorded.
    expect(transaction(db, baseline.transactions[0])).toBeNull();
    const second = baseline.transactions[1];
    const broken: Op[] = [
      ...second.slice(0, -1),
      { sql: "INSERT INTO migrate_no_such_table VALUES (1)" },
    ];
    expect(transaction(db, broken)?.failedAt).toBe(broken.length - 1);
    expect(db.prepare("SELECT 1 FROM schema_migrations WHERE version = 2").get()).toBeUndefined();

    // The next run starts the migration from its first statement and finishes it.
    expect(applyMigration(db, baseline)).toBeNull();
    for (const m of seq.migrations.filter(x => x.version > 2))
      expect(applyMigration(db, m)).toBeNull();

    const whole = namespace();
    for (const m of seq.migrations) expect(applyMigration(whole, m)).toBeNull();
    expect(objects(db)).toEqual(objects(whole));
    expect(columns(db)).toEqual(columns(whole));
    db.close();
    whole.close();
  });
});
