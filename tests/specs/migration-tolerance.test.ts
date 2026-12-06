/**
 * Which failing migration statements the local runner may skip.
 *
 * The runner tolerates a drifted database — a column already added, an index
 * already there. It used to tolerate the same errors on EVERY statement, so a
 * data copy failing "no such column" was skipped, and 0071's DROP of the table
 * it had copied from would then have deleted every ratchet session.
 */
import { isSchemaShapingStatement } from "@/infrastructure/db/LocalDb";

describe("a statement the migration runner may skip on drift", () => {
  it.each([
    "ALTER TABLE messages ADD COLUMN created_seq INTEGER",
    "CREATE INDEX IF NOT EXISTS idx_x ON t (a)",
    "CREATE UNIQUE INDEX idx_y ON t (a) WHERE active = 1",
    "CREATE TABLE ratchet_sessions_sets (a TEXT)",
    "DROP INDEX idx_x",
    "-- a comment first\nALTER TABLE t ADD COLUMN c TEXT",
  ])("shapes the schema: %s", sql => {
    expect(isSchemaShapingStatement(sql)).toBe(true);
  });

  it.each([
    "INSERT INTO ratchet_sessions_sets SELECT * FROM ratchet_sessions",
    "UPDATE messages SET created_seq = server_seq",
    "DROP TABLE ratchet_sessions",
    "ALTER TABLE ratchet_sessions_sets RENAME TO ratchet_sessions",
    "ALTER TABLE conversation_participants DROP COLUMN last_read_sent_at",
    "DELETE FROM t",
  ])("moves or removes data, and must never be skipped: %s", sql => {
    expect(isSchemaShapingStatement(sql)).toBe(false);
  });
});
