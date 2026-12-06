/**
 * The account's sealed records, EXECUTED.
 *
 * The exact commits serverless/account-record-put and account-record-delete
 * send (tests/vectors/account-record-{put,delete}-ops.json, written by their
 * Go tests) run against a real SQLite with db/schema.server.sql: a put is
 * compare-and-set on the version, every accepted change is one
 * `record.changed` on the account's own records topic in the same commit, and
 * a refusal names the current row — or `{ version: 0 }` with no blob for a
 * record the server does not hold.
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
const read = (file: string) =>
  Object.fromEntries(
    (
      JSON.parse(readFileSync(join(ROOT, "tests", "vectors", file), "utf8")) as {
        name: string;
        ops: Op[];
      }[]
    ).map(v => [v.name, v.ops]),
  );
const PUT = read("account-record-put-ops.json");
const DELETE = read("account-record-delete-ops.json");

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

type Rows = Record<string, unknown>[];
const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...(args as never[])) as Rows;

function run(ops: Op[]): void {
  db.exec("BEGIN");
  try {
    for (const op of ops) {
      const st = db.prepare(op.sql);
      const args = (op.args ?? []) as never[];
      if (op.kind === "query") st.all(...args);
      else st.run(...args);
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/** The answer the commit recorded for its write (the last record written). */
const answer = () =>
  JSON.parse(
    String(all(`SELECT answer FROM idempotency_log ORDER BY rowid DESC LIMIT 1`)[0].answer),
  ) as {
    result: Record<string, unknown> | null;
    error?: { code: string; details: Record<string, unknown> };
  };
const records = () => all(`SELECT user_id, version, blob FROM account_records`);
const events = () =>
  all(`SELECT topic, seq, type, data FROM events ORDER BY seq`).map(e => ({
    topic: String(e.topic),
    seq: Number(e.seq),
    type: String(e.type),
    data: JSON.parse(String(e.data)) as Record<string, unknown>,
  }));

test("a create, then a replace at its version: one row, its version moved, an event each", () => {
  run(PUT["create v1"]);
  expect(records()).toEqual([{ user_id: "user-1", version: 1, blob: expect.any(String) }]);
  run(PUT["replace v1"]);
  expect(records().map(r => r.version)).toEqual([2]);
  const ev = events();
  // MUTATION: the event on another topic — the account's devices never hear it.
  expect(ev.map(e => [e.topic, e.seq, e.type])).toEqual([
    ["user/user-1/records", 1, "record.changed"],
    ["user/user-1/records", 2, "record.changed"],
  ]);
  expect(ev[1].data).toMatchObject({ version: 2, blob: expect.any(String) });
});

test("a replace at a version the row is not at changes nothing and names the row", () => {
  run(PUT["create v1"]);
  run(PUT["replace v1"]); // the row is at 2
  run(PUT["replace v3"]);
  // MUTATION: the guard's version dropped — the stale write wins.
  expect(records().map(r => r.version)).toEqual([2]);
  expect(events()).toHaveLength(2);
  expect(answer().error).toMatchObject({
    code: "RECORD_VERSION_CONFLICT",
    details: { reason: "record_version_conflict", version: 2, blob: expect.any(String) },
  });
});

test("a record the server does not hold is version 0 with no blob", () => {
  run(PUT["replace v3"]);
  expect(records()).toEqual([]);
  // MUTATION: version null, or a blob key — the device cannot tell "create it".
  expect(answer().error?.details).toEqual({ reason: "record_version_conflict", version: 0 });
});

test("a delete at the row's version removes it with its event; gone already is done, said apart", () => {
  run(PUT["create v1"]);
  run(PUT["replace v1"]);
  run(DELETE["delete v2"]);
  expect(records()).toEqual([]);
  expect(events()[2].data).toMatchObject({ version: 2, deleted: true });
  expect(answer().result).toMatchObject({ deleted: true });

  db.exec(`DELETE FROM idempotency_log`);
  run(DELETE["delete v2"]);
  // MUTATION: a delete of nothing answered as a delete — or as a conflict.
  expect(answer().result).toEqual({ deleted: false });
  expect(events()).toHaveLength(3);
});
