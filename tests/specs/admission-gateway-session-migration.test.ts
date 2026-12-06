/**
 * Migration 0155: the join request and the recovery name the
 * gateway session they were made through.
 *
 * Since the baseline squash the columns are in the server baseline, and what 0155
 * did to the rows in flight (a pending request expired, an open recovery closed
 * as `stale`) has nothing to act on in a fresh namespace: this holds the table
 * as the schema ends (db/schema.server.sql), a row written without the session
 * columns empty, and the pending flag 0 or 1.
 */
import { DatabaseSync } from "node:sqlite";
import { serverSchemaSql } from "../helpers/serverSchema";

function schema(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  return db;
}

const request = (device: string, status: string) =>
  `INSERT INTO device_join_requests
     (user_id, device_id, credential, request_sig, platform, display_name, commit_value,
      status, created_at, expires_at_ms)
   VALUES ('u1', '${device}', 'c', 's', 'ios', 'iPhone', 'k', '${status}', '2026-10-31T10:00:00.000Z', 1)`;

const recovery = () =>
  `INSERT INTO pending_recoveries
     (user_id, roster_version, roster_blob, account_sig, cosig, credential, device_id, pending_hash,
      requested_at_ms, execute_after_ms)
   VALUES ('u1', 2, 'b', 'a', 'c', 'cr', 'ios-new', 'h', 1, 2)`;

describe("a request and a recovery name their gateway session (0155)", () => {
  it("holds the session columns, empty for a row written without them", () => {
    const db = schema();
    db.exec(request("ios-old", "approved"));
    db.exec(recovery());
    // MUTATION: a session column without its default — a write that names none is refused.
    expect(
      db
        .prepare(
          `SELECT session_subject, session_device_id, session_device_pending
             FROM device_join_requests WHERE device_id = 'ios-old'`,
        )
        .get(),
    ).toEqual({ session_subject: "", session_device_id: "", session_device_pending: 0 });
    expect(
      db
        .prepare(
          `SELECT session_subject, session_device_id, session_device_pending
             FROM pending_recoveries WHERE user_id = 'u1'`,
        )
        .get(),
    ).toEqual({ session_subject: "", session_device_id: "", session_device_pending: 0 });
    db.close();
  });

  it("refuses a pending flag that is neither 0 nor 1", () => {
    const db = schema();
    db.exec(request("ios-new", "pending"));
    expect(() =>
      db.exec(
        `UPDATE device_join_requests SET session_device_pending = 2 WHERE device_id = 'ios-new'`,
      ),
    ).toThrow(/CHECK/);
    db.close();
  });
});
