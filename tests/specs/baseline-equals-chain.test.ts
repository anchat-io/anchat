/**
 * The baselines ARE the chain they replace (the baseline squash).
 *
 * 0001_baseline_local.sql and 0002_baseline_server.sql were generated from the
 * end state of migrations 0001-0337 and those files were retired. Replaying the
 * old chain gave the sqlite_master recorded in tests/fixtures/baseline-chain-0337.json
 * (every object's type, name, table and the SHA-256 of its exact SQL, and the
 * rows the chain left: its two seeds), computed once, from git, while the change
 * was written. This holds the files as the runners apply them today to that
 * record: the local migrations the app runs (the generated module), and the server
 * migrations in order on a namespace that holds the gateway's tables.
 *
 * A NEW migration after 0338 changes the schema on purpose and is not this file's
 * business: only the migrations up to the squash are applied here. A failure means a
 * baseline or the seed file was edited, which README rule 1 forbids.
 */
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { LOCAL_MIGRATIONS, SCHEMA_MIGRATIONS_DDL } from "../../db/migrations/_generated/local";

const ROOT = join(__dirname, "..", "..");
const MIGRATIONS = join(ROOT, "db", "migrations");
/** The migrations that stand for the retired chain: the baselines and the seeds. */
const SQUASH = 338;
const SEED_TIME = "<the time the seed ran>";

interface Expected {
  migrations: number;
  objects: { type: string; name: string; tbl_name: string; sql_sha256: string | null }[];
  rows: Record<string, Record<string, unknown>[]>;
}
const FIXTURE = JSON.parse(
  readFileSync(join(ROOT, "tests", "fixtures", "baseline-chain-0337.json"), "utf8"),
) as { local: Expected; server: Expected };

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

function endState(db: DatabaseSync, platform: Set<string>) {
  const objects = (
    db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all() as {
      type: string;
      name: string;
      tbl_name: string;
      sql: string | null;
    }[]
  )
    .filter(o => !platform.has(o.name))
    .map(o => ({
      type: o.type,
      name: o.name,
      tbl_name: o.tbl_name,
      sql_sha256: o.sql === null ? null : sha(o.sql),
    }));
  const rows: Record<string, Record<string, unknown>[]> = {};
  for (const { name } of db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'schema_migrations' ORDER BY name",
    )
    .all() as { name: string }[]) {
    if (platform.has(name)) continue;
    const r = (db.prepare(`SELECT * FROM "${name}"`).all() as Record<string, unknown>[]).map(x => ({
      ...x,
    }));
    if (r.length) rows[name] = r;
  }
  return { objects, rows };
}

describe("the baselines are the chain 0001-0337 they replace", () => {
  it("local: the app's migrations up to the squash give the chain's sqlite_master, and no row", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(SCHEMA_MIGRATIONS_DDL);
    const applied = LOCAL_MIGRATIONS.filter(m => m.version <= SQUASH);
    // The baseline alone: the local target has no seed.
    expect(applied.map(m => m.version)).toEqual([1]);
    for (const m of applied) db.exec(m.sql);
    const got = endState(db, new Set());
    // MUTATION: a column, an index or a CHECK of the baseline edited — one object's digest moves.
    expect(got.objects).toEqual(FIXTURE.local.objects);
    expect(got.rows).toEqual(FIXTURE.local.rows);
    db.close();
  });

  it("server: the migrations up to the squash, on a namespace, give the chain's sqlite_master and seed rows", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(readFileSync(join(MIGRATIONS, "_meta", "schema_migrations.sql"), "utf8"));
    const before = new Set(
      (db.prepare("SELECT name FROM sqlite_master").all() as { name: string }[]).map(r => r.name),
    );
    db.exec(readFileSync(join(ROOT, "scripts", "db-lint-server.platform.sql"), "utf8"));
    const platform = new Set(
      (db.prepare("SELECT name FROM sqlite_master").all() as { name: string }[])
        .map(r => r.name)
        .filter(n => !before.has(n)),
    );
    const files = readdirSync(MIGRATIONS)
      .filter(f => /^\d{4}_.*\.sql$/.test(f) && Number(f.slice(0, 4)) <= SQUASH)
      .sort()
      .filter(f => {
        const target = /--\s*@target:\s*([^\n\r]+)/i.exec(readFileSync(join(MIGRATIONS, f), "utf8"));
        return !target || target[1].split(",").some(t => t.trim() === "server");
      });
    expect(files).toEqual(["0002_baseline_server.sql", "0338_seed_namespace_config.sql"]);
    for (const f of files) db.exec(readFileSync(join(MIGRATIONS, f), "utf8"));
    const got = endState(db, platform);
    for (const r of got.rows.trial_offer ?? []) {
      // Written by the seed at its own time, as the chain's 0144 did.
      expect(typeof r.updated_at).toBe("string");
      r.updated_at = SEED_TIME;
    }
    // MUTATION: a seed row left out of 0338, or a value of it changed.
    expect(got.rows).toEqual(FIXTURE.server.rows);
    expect(got.objects).toEqual(FIXTURE.server.objects);
    db.close();
  });

  it("server: the seeds keep a namespace's own rows (a namespace that applied the chain)", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(readFileSync(join(ROOT, "scripts", "db-lint-server.platform.sql"), "utf8"));
    db.exec(readFileSync(join(MIGRATIONS, "0002_baseline_server.sql"), "utf8"));
    // An operator's settings, as devnet holds them.
    db.exec(`INSERT INTO app_min_builds (platform, min_build, updated_at) VALUES ('ios', 120, 'x')`);
    db.exec(
      `INSERT INTO trial_offer (id, enabled, tier, days, updated_at, one_per_device) VALUES (1, 0, 'VIP', 3, 'x', 0)`,
    );
    db.exec(readFileSync(join(MIGRATIONS, "0338_seed_namespace_config.sql"), "utf8"));
    // MUTATION: an INSERT OR REPLACE — the seed overwrites what the operator set.
    expect(db.prepare(`SELECT * FROM app_min_builds ORDER BY platform`).all()).toEqual([
      { platform: "android", min_build: 0, updated_at: "2026-10-25T00:00:00.000Z" },
      { platform: "ios", min_build: 120, updated_at: "x" },
    ]);
    expect(db.prepare(`SELECT enabled, tier, days, one_per_device FROM trial_offer`).all()).toEqual([
      { enabled: 0, tier: "VIP", days: 3, one_per_device: 0 },
    ]);
    db.close();
  });
});
