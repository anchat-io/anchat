/**
 * The budget engine of `user_lookups`, EXECUTED (kept when
 * `user.lookup` went).
 *
 * Every per-key budget of the table (a self-removal, a gift attempt, a block, a
 * door's deposits …) runs on one engine, oramahost/userlookups.go `spendBudget`.
 * Its exact statements — written to tests/vectors/user-lookups-budget-ops.json
 * by oramahost's TestBudget_vectors, which fails when the code stops producing
 * them, through a budget of 30 an hour and 200 a day — run here against a real
 * SQLite with db/schema.server.sql: counting and recording are ONE statement, the
 * windows slide, rows older than a day are pruned in the same commit, only the
 * key's own rows count, and the table keeps nothing but who and when.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
interface Op {
  kind: "query" | "exec";
  sql: string;
  args: unknown[];
}
const VECTORS = Object.fromEntries(
  (
    JSON.parse(
      readFileSync(join(ROOT, "tests", "vectors", "user-lookups-budget-ops.json"), "utf8"),
    ) as { name: string; ops: Op[] }[]
  ).map(v => [v.name, v.ops]),
);

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

describe("the budget engine", () => {
  const [PRUNE, SPEND] = VECTORS["the budget"];
  const NOW = SPEND.args[1] as number;
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;

  const rows = (who = "caller") =>
    (
      db.prepare(`SELECT COUNT(*) AS n FROM user_lookups WHERE caller_user_id = ?`).get(who) as {
        n: number;
      }
    ).n;
  /** n rows of `who`, each at `at` plus its index (ms), oldest first. */
  function stamps(n: number, at: number, who = "caller") {
    const ins = db.prepare(`INSERT INTO user_lookups (caller_user_id, looked_up_at) VALUES (?, ?)`);
    for (let i = 0; i < n; i++) ins.run(who, at + i);
  }
  /** The commit the engine sends: prune, then spend. True when a unit was recorded. */
  function spend(): boolean {
    db.prepare(PRUNE.sql).run(...(PRUNE.args as never[]));
    return Number(db.prepare(SPEND.sql).run(...(SPEND.args as never[])).changes) === 1;
  }

  it("keeps who and when, nothing else", () => {
    // MUTATION: a `query` column would make a budget hold what it counts.
    const cols = (
      db.prepare(`PRAGMA table_info(user_lookups)`).all() as Array<{ name: string }>
    ).map(c => c.name);
    expect(cols).toEqual(["lookup_id", "caller_user_id", "looked_up_at"]);
  });

  it("takes the 30th unit of the hour and refuses the 31st, recording nothing for it", () => {
    stamps(29, NOW - 10 * 60_000);
    // MUTATION: a `<=` for the count lets a 31st through.
    expect(spend()).toBe(true);
    expect(rows()).toBe(30);
    expect(spend()).toBe(false);
    expect(rows()).toBe(30);
  });

  it("reads no account: a key with no user row is charged like any other", () => {
    // MUTATION: a subselect of `users` in the hourly figure.
    expect(SPEND.sql).not.toMatch(/\busers\b/);
    stamps(5, NOW - 10 * 60_000);
    expect(spend()).toBe(true);
    expect(rows()).toBe(6);
  });

  it("spends 200 a day however the hour looks", () => {
    for (let i = 0; i < 199; i++) stamps(1, NOW - 2 * HOUR - i * 5 * 60_000);
    // MUTATION: dropping the day term lets a key spend 30 an hour all day.
    expect(spend()).toBe(true);
    expect(rows()).toBe(200);
    expect(spend()).toBe(false);
    expect(rows()).toBe(200);
  });

  it("slides: a unit a full hour old no longer counts, one a millisecond younger does", () => {
    for (let i = 0; i < 30; i++) stamps(1, NOW - HOUR);
    // MUTATION: `>=` instead of `>` keeps a unit counted after it has left the window.
    expect(spend()).toBe(true);
    db.prepare(`DELETE FROM user_lookups`).run();
    for (let i = 0; i < 30; i++) stamps(1, NOW - HOUR + 1);
    expect(spend()).toBe(false);
  });

  it("counts only the key's own rows", () => {
    stamps(30, NOW - 60_000, "someone-else");
    expect(spend()).toBe(true);
    expect(rows("someone-else")).toBe(30);
  });

  it("prunes the key's rows older than a day in the same commit, and no one else's", () => {
    stamps(3, NOW - DAY - 5 * HOUR);
    stamps(3, NOW - DAY - 5 * HOUR, "someone-else");
    stamps(2, NOW - HOUR / 2);
    expect(spend()).toBe(true);
    // MUTATION: no prune leaves the table to grow for good.
    expect(rows()).toBe(3);
    // MUTATION: a prune with no key term deletes every key's rows.
    expect(rows("someone-else")).toBe(3);
  });

  it("lets only one of two units take the last slot", () => {
    stamps(29, NOW - 60_000);
    // Two commits applied one after the other, as Orama applies them.
    // MUTATION: counting in one statement and recording in another lets both pass.
    expect([spend(), spend()]).toEqual([true, false]);
    expect(rows()).toBe(30);
  });

  it("reads what a refusal needs: the day's rows oldest first, and the hourly figure", () => {
    const [STAMPS, LIMIT] = VECTORS["the refusal reads"];
    stamps(2, NOW - 3 * HOUR);
    stamps(2, NOW - 2 * DAY); // outside the day
    stamps(2, NOW - 10 * 60_000);
    const at = (
      db.prepare(STAMPS.sql).all(...(STAMPS.args as never[])) as Array<{ looked_up_at: number }>
    ).map(r => r.looked_up_at);
    // MUTATION: no ORDER BY, or the wrong window, makes retry_after name the wrong row.
    expect(at).toEqual([
      NOW - 3 * HOUR,
      NOW - 3 * HOUR + 1,
      NOW - 10 * 60_000,
      NOW - 10 * 60_000 + 1,
    ]);
    expect(db.prepare(LIMIT.sql).all(...(LIMIT.args as never[]))).toEqual([{ hour_limit: 30 }]);
  });
});
