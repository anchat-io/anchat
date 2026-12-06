/**
 * The migrations that start the two-cursor model, EXECUTED on a seeded
 * database (db/schema.server.sql, then each migration's own file).
 *
 * 0347 copies a member's cursor into the published columns only where both the
 * retired rule (`read_receipts_enabled`) and the current one
 * (`ghost_trail_enabled`) show it to a peer, an exception on the conversation's
 * group (a room asks for its group) lifting either. 0348 clears every stored
 * read time.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const MIGRATIONS = join(__dirname, "..", "..", "db", "migrations");
const migration = (file: string) => readFileSync(join(MIGRATIONS, file), "utf8");

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
           VALUES ('r-1', 'room-1', 'g-1', 'Room', 'owner', 't')`);
});
afterEach(() => db.close());

function member(user: string, conv: string, opts: { exempt?: 0 | 1; read?: boolean } = {}) {
  const read = opts.read ?? true;
  db.prepare(
    `INSERT INTO conversation_participants
       (participant_id, conversation_id, user_id, role, joined_at, ghost_trail_exempt,
        last_read_message_id, last_read_seq, last_read_at)
     VALUES (?, ?, ?, 'MEMBER', 't', ?, ?, ?, ?)`,
  ).run(
    `${conv}:${user}`,
    conv,
    user,
    opts.exempt ?? 0,
    read ? `m-${user}` : null,
    read ? 7 : null,
    read ? "2026-11-01T10:00:00.000Z" : null,
  );
}
function settings(user: string, ghost: 0 | 1, receipts: 0 | 1) {
  db.prepare(
    `INSERT INTO user_settings (user_id, ghost_trail_enabled, read_receipts_enabled) VALUES (?, ?, ?)`,
  ).run(user, ghost, receipts);
}
const published = (user: string, conv: string) =>
  db
    .prepare(
      `SELECT published_read_message_id AS id, published_read_seq AS seq
         FROM conversation_participants WHERE user_id = ? AND conversation_id = ?`,
    )
    .get(user, conv) as { id: string | null; seq: number | null };

describe("0347: the published cursor starts where peers could already read it", () => {
  test("a visible member's cursor is copied, an account with no settings row included", () => {
    settings("open", 0, 1);
    member("open", "g-1");
    member("nosettings", "g-1");

    db.exec(migration("0347_participant_published_read_cursor_backfill.sql"));

    expect(published("open", "g-1")).toEqual({ id: "m-open", seq: 7 });
    expect(published("nosettings", "g-1")).toEqual({ id: "m-nosettings", seq: 7 });
  });

  test("a member hidden by EITHER flag publishes nothing", () => {
    settings("ghost", 1, 1); // Ghost Trail on, receipts left on (the split state)
    settings("receipts", 0, 0); // Ghost Trail off, receipts left off (the split state)
    settings("both", 1, 0);
    for (const u of ["ghost", "receipts", "both"]) member(u, "g-1");

    db.exec(migration("0347_participant_published_read_cursor_backfill.sql"));

    // MUTATION: the OR of the two flags reduced to one — a split account's
    // cursor, hidden until now, is handed to every peer.
    for (const u of ["ghost", "receipts", "both"]) {
      expect(published(u, "g-1")).toEqual({ id: null, seq: null });
    }
  });

  test("an exception on the group publishes the group and its rooms", () => {
    settings("ex", 1, 0);
    member("ex", "g-1", { exempt: 1 });
    member("ex", "room-1");

    db.exec(migration("0347_participant_published_read_cursor_backfill.sql"));

    expect(published("ex", "g-1")).toEqual({ id: "m-ex", seq: 7 });
    // MUTATION: the room resolution dropped — the room stays unpublished under
    // its group's exception.
    expect(published("ex", "room-1")).toEqual({ id: "m-ex", seq: 7 });
  });

  test("an exception of a membership that ended lifts nothing", () => {
    settings("gone", 1, 0);
    db.prepare(
      `INSERT INTO conversation_participants
         (participant_id, conversation_id, user_id, role, joined_at, ghost_trail_exempt, left_at)
       VALUES ('g-1:gone', 'g-1', 'gone', 'MEMBER', 't', 1, 't2')`,
    ).run();
    member("gone", "room-1");

    db.exec(migration("0347_participant_published_read_cursor_backfill.sql"));

    expect(published("gone", "room-1")).toEqual({ id: null, seq: null });
  });

  test("a member who never read has nothing to publish", () => {
    member("fresh", "g-1", { read: false });

    db.exec(migration("0347_participant_published_read_cursor_backfill.sql"));

    expect(published("fresh", "g-1")).toEqual({ id: null, seq: null });
  });
});

test("0348: no read time is kept", () => {
  member("a", "g-1");
  member("b", "room-1");

  db.exec(migration("0348_participant_read_time_cleared.sql"));

  expect(
    db
      .prepare(`SELECT COUNT(*) AS n FROM conversation_participants WHERE last_read_at IS NOT NULL`)
      .get(),
  ).toEqual({ n: 0 });
  // The own cursor is untouched.
  expect(
    db
      .prepare(
        `SELECT last_read_message_id AS id FROM conversation_participants WHERE user_id = 'a'`,
      )
      .get(),
  ).toEqual({ id: "m-a" });
});
