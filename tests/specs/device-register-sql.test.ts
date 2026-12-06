/**
 * device.register's commit, EXECUTED.
 *
 * serverless/device-register/function_test.go holds the commit's shape; these
 * run the exact statements it commits — written to
 * tests/vectors/device-register-ops.json by serverless/device-register/vectors_test.go,
 * which fails when the code stops producing them — against a real SQLite with
 * db/schema.server.sql, a commit failing as the host fails it: whole, at the
 * statement that failed.
 *
 * What it holds: one device row per account and platform, a new device taking
 * it over; a registration sent twice commits once; a device id another
 * account's row holds fails the commit at the change, never moved onto this
 * account.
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
    JSON.parse(
      readFileSync(join(ROOT, "tests", "vectors", "device-register-ops.json"), "utf8"),
    ) as { name: string; ops: Op[] }[]
  ).map(v => [v.name, v.ops]),
);

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  // Another account's device, on an install the two share.
  db.exec(`INSERT INTO user_devices (device_id, user_id, platform, registered_at)
           VALUES ('dev-x', 'OTHER', 'ios', 'then')`);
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
const recordIndex = (ops: Op[]) =>
  ops.findIndex(o => o.sql.includes("INSERT INTO idempotency_log"));
const changeIndex = (ops: Op[]) => ops.findIndex(o => o.sql.includes("INSERT INTO user_devices"));
const devices = () =>
  all(
    `SELECT device_id, user_id, platform, registered_at, last_seen_at FROM user_devices ORDER BY device_id`,
  );

describe("device.register", () => {
  test("registers the device with its record, and no seq or event", () => {
    const { reads } = committed(VECTORS["U registers dev-1"]);

    expect(devices()).toContainEqual({
      device_id: "dev-1",
      user_id: "U",
      platform: "ios",
      registered_at: "2026-10-23T10:00:00.000Z",
      last_seen_at: "2026-10-23T10:00:00.000Z",
    });
    const rec = reads[reads.length - 1][0];
    expect(rec?.applied).toBe(1);
    expect(rec?.server_seq).toBeNull();
    expect(JSON.parse(String(rec?.answer))).toEqual({ result: { device_id: "dev-1" } });
    expect(all(`SELECT * FROM event_seq`)).toEqual([]);
    expect(all(`SELECT * FROM events`)).toEqual([]);
  });

  test("a new device on the same platform takes the account's row over, keeping when it was first registered", () => {
    committed(VECTORS["U registers dev-1"]);

    committed(VECTORS["U registers dev-2"]);

    expect(devices().filter(d => d.user_id === "U")).toEqual([
      {
        device_id: "dev-2",
        user_id: "U",
        platform: "ios",
        registered_at: "2026-10-23T10:00:00.000Z",
        last_seen_at: "2026-10-23T11:00:00.000Z",
      },
    ]);
  });

  test("sent again over the first, it fails whole at its record and the row stays as the first left it", () => {
    committed(VECTORS["U registers dev-1"]);
    committed(VECTORS["U registers dev-2"]);
    const before = devices();

    // A retry of dev-1's registration, racing past the record check: it never
    // takes the row back from dev-2.
    const again = run(VECTORS["U registers dev-1"]);

    expect(again).toEqual({
      failedAt: recordIndex(VECTORS["U registers dev-1"]),
      constraint: true,
    });
    expect(devices()).toEqual(before);
  });

  test("a device id another account's row holds fails at the change — nothing written, the other row untouched", () => {
    const ops = VECTORS["U registers dev-x"];

    const r = run(ops);

    expect(r).toEqual({ failedAt: changeIndex(ops), constraint: true });
    expect(changeIndex(ops)).toBeGreaterThan(recordIndex(ops));
    expect(devices()).toEqual([
      {
        device_id: "dev-x",
        user_id: "OTHER",
        platform: "ios",
        registered_at: "then",
        last_seen_at: null,
      },
    ]);
    expect(all(`SELECT * FROM idempotency_log`)).toEqual([]);
  });

  test("an account whose platform row exists cannot take over another account's device id either", () => {
    committed(VECTORS["U registers dev-1"]);
    const ops = VECTORS["U registers dev-x"];

    const r = run(ops);

    expect(r).toEqual({ failedAt: changeIndex(ops), constraint: true });
    expect(devices().map(d => [d.device_id, d.user_id])).toEqual([
      ["dev-1", "U"],
      ["dev-x", "OTHER"],
    ]);
  });
});
