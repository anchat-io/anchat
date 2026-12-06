/**
 * recovery.start withdraws the phone's own join request, EXECUTED (migration 0165).
 *
 * A phone that signed in with the seed asks to join, then starts a recovery
 * with the 6 words. Two ways in were open for one device, and the owner who
 * cancelled the recovery was at once asked to review the same phone. The
 * commit that holds the recovery now closes THIS device's pending request as
 * 'withdrawn', and announces it, in one transaction.
 *
 * The exact statements serverless/recovery-start commits — written to
 * tests/vectors/recovery-start-ops.json by its function_test.go, which fails
 * when the code stops producing them — run against a real SQLite with
 * db/schema.server.sql, a commit failing as the host fails it: whole. What each
 * case holds is the rule: only the recovering device's own pending request, only
 * while THIS recovery is the one held, and an event only when a request was
 * withdrawn. The second half holds the table as the schema ends (0165's rebuild,
 * in the baseline since the baseline squash): the CHECK names 'withdrawn'.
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
const START: Op[] = (
  JSON.parse(readFileSync(join(ROOT, "tests", "vectors", "recovery-start-ops.json"), "utf8")) as {
    name: string;
    ops: Op[];
  }[]
)[0].ops;

const TOPIC = "user/user-1/account";
const ANSWERED_AT = "2026-09-26T00:00:00.000Z";

type Rows = Record<string, unknown>[];
let db: DatabaseSync;

const request = (user: string, device: string, status: string) =>
  `INSERT INTO device_join_requests
     (user_id, device_id, credential, request_sig, platform, display_name, commit_value,
      status, created_at, expires_at_ms)
   VALUES ('${user}', '${device}', 'c', 's', 'ios', 'iPhone', 'k', '${status}', '2026-09-25T10:00:00.000Z', 1)`;

const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...(args as never[])) as Rows;
const statusOf = (user: string, device: string) =>
  all(
    `SELECT status, answered_at FROM device_join_requests WHERE user_id = ? AND device_id = ?`,
    user,
    device,
  )[0];

/** The host's commit: every statement, rolled back whole at the first that fails. */
function commit(ops: Op[]): number[] {
  const affected: number[] = [];
  db.exec("BEGIN");
  for (const op of ops) {
    try {
      const st = db.prepare(op.sql);
      const args = (op.args ?? []) as never[];
      if (op.kind === "query") st.all(...args);
      else affected.push(Number(st.run(...args).changes));
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  db.exec("COMMIT");
  return affected;
}

const events = () =>
  all(`SELECT seq, type, data FROM events WHERE topic = ? ORDER BY seq`, TOPIC).map(e => [
    e.seq,
    e.type,
    JSON.parse(String(e.data)) as Record<string, unknown>,
  ]);

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

describe("recovery.start's commit", () => {
  test("withdraws the recovering phone's pending request and announces it, after recovery.started", () => {
    db.exec(request("user-1", "ios-new", "pending"));

    const affected = commit(START);

    expect(affected[0]).toBe(1); // the recovery was written
    expect(affected[1]).toBe(1); // ... and one request withdrawn
    expect(statusOf("user-1", "ios-new")).toEqual({
      status: "withdrawn",
      answered_at: ANSWERED_AT,
    });
    expect(events()).toEqual([
      [1, "recovery.started", { device_id: "ios-new", execute_after_ms: 1790467200000 }],
      [2, "device.join_answered", { device_id: "ios-new", status: "withdrawn" }],
    ]);
    expect(all(`SELECT next_seq FROM event_seq WHERE topic = ?`, TOPIC)).toEqual([{ next_seq: 2 }]);
    expect(all(`SELECT device_id FROM pending_recoveries WHERE user_id = 'user-1'`)).toEqual([
      { device_id: "ios-new" },
    ]);
  });

  test("touches no other request: another device's, another account's with the same id, one already answered", () => {
    db.exec(`${request("user-1", "ios-new", "pending")};
             ${request("user-1", "android-other", "pending")};
             ${request("user-2", "ios-new", "pending")};
             ${request("user-1", "denied-dev", "denied")};
             ${request("user-1", "expired-dev", "expired")}`);

    commit(START);

    expect(statusOf("user-1", "ios-new")?.status).toBe("withdrawn");
    // MUTATION: matched by user alone, or by device alone.
    expect(statusOf("user-1", "android-other")).toEqual({ status: "pending", answered_at: null });
    expect(statusOf("user-2", "ios-new")).toEqual({ status: "pending", answered_at: null });
    expect(statusOf("user-1", "denied-dev")).toEqual({ status: "denied", answered_at: null });
    expect(statusOf("user-1", "expired-dev")).toEqual({ status: "expired", answered_at: null });
    expect(events().map(e => e[1])).toEqual(["recovery.started", "device.join_answered"]);
  });

  test("writes no join_answered when the phone has no pending request, or its request is answered", () => {
    // None at all: a phone that went straight to the words.
    commit(START);
    expect(events().map(e => e[1])).toEqual(["recovery.started"]);

    db.exec(`DELETE FROM events; DELETE FROM event_seq; DELETE FROM pending_recoveries`);
    // Already expired / denied / approved: not 'pending', so not withdrawn and not announced.
    for (const status of ["expired", "denied", "approved"]) {
      db.exec(`DELETE FROM device_join_requests; DELETE FROM events; DELETE FROM event_seq;
               DELETE FROM pending_recoveries; ${request("user-1", "ios-new", status)}`);
      const affected = commit(START);
      expect(affected[1]).toBe(0);
      expect(statusOf("user-1", "ios-new")?.status).toBe(status);
      expect(events().map(e => e[1])).toEqual(["recovery.started"]);
    }
  });

  test("a lost race — another recovery already open — withdraws nothing and announces nothing", () => {
    db.exec(request("user-1", "ios-new", "pending"));
    // Another recovery, open, a different roster: the INSERT's ON CONFLICT write is refused.
    db.exec(`INSERT INTO pending_recoveries
               (user_id, roster_version, roster_blob, account_sig, cosig, credential, device_id, pending_hash,
                requested_at_ms, execute_after_ms, cancelled_at_ms, cancelled_by, completed_at_ms)
             VALUES ('user-1', 2, 'b', 'a', 'c', 'cr', 'android-other', 'someone-elses', 1, 2, NULL, NULL, NULL)`);

    const affected = commit(START);

    expect(affected[0]).toBe(0);
    expect(affected[1]).toBe(0);
    // MUTATION: the withdrawal not conditional on THIS recovery being held.
    expect(statusOf("user-1", "ios-new")).toEqual({ status: "pending", answered_at: null });
    expect(events()).toEqual([]);
    expect(all(`SELECT pending_hash FROM pending_recoveries WHERE user_id = 'user-1'`)).toEqual([
      { pending_hash: "someone-elses" },
    ]);
  });

  test("a recovery that replaces a cancelled one withdraws the request just as well", () => {
    db.exec(request("user-1", "ios-new", "pending"));
    db.exec(`INSERT INTO pending_recoveries
               (user_id, roster_version, roster_blob, account_sig, cosig, credential, device_id, pending_hash,
                requested_at_ms, execute_after_ms, cancelled_at_ms, cancelled_by, completed_at_ms)
             VALUES ('user-1', 2, 'b', 'a', 'c', 'cr', 'ios-new', 'old', 1, 2, 5, 'ios-phone', NULL)`);

    commit(START);

    expect(statusOf("user-1", "ios-new")?.status).toBe("withdrawn");
    expect(events().map(e => e[1])).toEqual(["recovery.started", "device.join_answered"]);
  });
});

describe("the join request table, as the schema ends: 'withdrawn' is a status (0165)", () => {
  const schema = (): DatabaseSync => {
    const d = new DatabaseSync(":memory:");
    d.exec(serverSchemaSql());
    return d;
  };

  const full = (device: string, status: string) =>
    `INSERT INTO device_join_requests
       (user_id, device_id, credential, request_sig, platform, display_name, commit_value, nonce_a, nonce_d,
        status, created_at, expires_at_ms, answered_at, session_subject, session_device_id,
        session_device_pending, binding_sig, session_key_sig, session_key_jwk)
     VALUES ('u1', '${device}', 'cred-${device}', 'sig', 'ios', 'iPhone', 'commit', 'na', 'nd',
        '${status}', '2026-10-31T10:00:00.000Z', 99, '2026-10-31T10:01:00.000Z', 'w1', 'did-${device}',
        1, 'b-sig', 'k-sig', '{"kty":"EC"}')`;

  test("keeps the status index and the session columns' defaults", () => {
    const old = schema();
    expect(
      old
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'device_join_requests' AND name = 'idx_device_join_requests_status'`,
        )
        .all(),
    ).toHaveLength(1);
    // A row written without the session columns.
    old.exec(
      `INSERT INTO device_join_requests
         (user_id, device_id, credential, request_sig, platform, display_name, commit_value, status, created_at, expires_at_ms)
       VALUES ('u1', 'bare', 'c', 's', 'ios', 'i', 'k', 'withdrawn', 't', 1)`,
    );
    expect(
      old
        .prepare(
          `SELECT session_subject, session_device_id, session_device_pending, binding_sig FROM device_join_requests WHERE device_id = 'bare'`,
        )
        .get(),
    ).toEqual({
      session_subject: "",
      session_device_id: "",
      session_device_pending: 0,
      binding_sig: "",
    });
    old.close();
  });

  test("the status CHECK names 'withdrawn' and nothing else new; the primary key and the session flag hold", () => {
    const old = schema();
    for (const s of ["pending", "approved", "denied", "expired"]) old.exec(full(`dev-${s}`, s));
    old.exec(full("x", "withdrawn"));
    expect(() => old.exec(full("y", "revoked"))).toThrow(/CHECK constraint/);
    expect(() => old.exec(full("x", "pending"))).toThrow(/UNIQUE|PRIMARY/);
    expect(() => old.exec(full("z", "pending").replace("1, 'b-sig'", "2, 'b-sig'"))).toThrow(
      /CHECK constraint/,
    );
    old.close();
  });
});
