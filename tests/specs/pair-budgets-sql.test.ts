/**
 * The pair budgets — EXECUTED (migration 0202).
 *
 * The statements are the server's own, written to tests/vectors/pair-budget-ops.json
 * by serverless/oramahost/pairbudget_test.go, run here against db/schema.server.sql.
 * What is asserted is what a caller may spend of someone else's: one-time
 * prekeys per caller on an account and per device pool — each spend counted
 * and recorded in one statement. (The ring kind left, migration
 * 0247: a ring is charged to the door it comes through and the mailbox it
 * rings.)
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

type Op = { kind: "exec" | "query"; sql: string; args?: unknown[] };
const ROOT = join(__dirname, "..", "..");
const VECTORS = new Map(
  (
    JSON.parse(
      readFileSync(join(ROOT, "tests", "vectors", "pair-budget-ops.json"), "utf8"),
    ) as Array<{
      name: string;
      op: Op;
    }>
  ).map(v => [v.name, v.op]),
);
const opOf = (name: string): Op => {
  const op = VECTORS.get(name);
  if (!op) throw new Error(`no vector ${name}`);
  return op;
};

// The figures, as oramahost states them (prekeybudget.go).
const PREKEY_PAIR_HOUR = 30;
const PREKEY_MSG_POOL_HOUR = 80;

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

const run = (name: string): number =>
  Number(db.prepare(opOf(name).sql).run(...((opOf(name).args ?? []) as never[])).changes);
const times = (name: string, n: number): number[] => Array.from({ length: n }, () => run(name));

it("a caller claims at most its hourly figure on one account, across the account's devices", () => {
  expect(times("prekey A on T d1 msg", 20).every(c => c === 1)).toBe(true);
  expect(times("prekey A on T d2 msg", PREKEY_PAIR_HOUR - 20).every(c => c === 1)).toBe(true);
  // MUTATION: the pair keyed by device — a caller drains every device of the account in turn.
  expect(run("prekey A on T d2 msg")).toBe(0);
  expect(run("prekey A on T d1 msg")).toBe(0);
});

it("a device pool loses at most its hourly figure, whoever claims", () => {
  // Three callers' worth (each under its own pair figure) on one pool. A
  // fourth caller is B again here: the pool, not the caller, is what refuses.
  db.exec(`INSERT INTO pair_budgets (kind, actor_user_id, target_user_id, target_part, spent_at)
           SELECT 'prekey', 'X' || value, 'T', 'd1/msg', 1790000000000 - 1000
             FROM json_each('[${Array.from({ length: PREKEY_MSG_POOL_HOUR - 1 }, (_, i) => i).join(",")}]')`);
  expect(run("prekey B on T d1 msg")).toBe(1);
  // MUTATION: no pool window — accounts in turn empty one device's pool.
  expect(run("prekey B on T d1 msg")).toBe(0);
  // The other pool of the same device is its own.
  expect(run("prekey B on T d1 call")).toBe(1);
});

it("the vanish ends every row that names the account, as caller or as target; the prune ends the old", () => {
  run("prekey A on T d1 msg");
  run("prekey B on T d1 msg");
  db.exec(`INSERT INTO pair_budgets (kind, actor_user_id, target_user_id, target_part, spent_at)
           VALUES ('prekey', 'A', 'U', 'd1/msg', 1790000000000 - 1000),
                  ('prekey', 'A', 'U', 'd1/msg', 1790000000000 - 86400000 - 1),
                  ('prekey', 'T', 'U', 'd1/msg', 1790000000000 - 1000)`);
  run("vanish T");
  const left = () =>
    db
      .prepare(
        `SELECT kind, actor_user_id AS a, target_user_id AS t FROM pair_budgets ORDER BY budget_id`,
      )
      .all();
  // MUTATION: the vanish keyed on one side — T's claims on U, or the claims on T, outlive T.
  expect(left()).toEqual([
    { kind: "prekey", a: "A", t: "U" },
    { kind: "prekey", a: "A", t: "U" },
  ]);
  run("prune");
  expect(left()).toEqual([{ kind: "prekey", a: "A", t: "U" }]);
});
