/**
 * `deposits_waiting`, the deposits a device holds back until what they wait for
 * is here (local migrations 0214, 0215, 0216, 0221, 0266, 0267, 0295, 0320,
 * 0336: each a rebuild for its CHECK).
 *
 * The rebuilds' risks were rows lost or renamed wrong on the phones that held
 * them; since the baseline squash a fresh device holds none, so what is held here
 * is the table as the schema ends: which form each wait takes (a wait whose
 * deposit was not opened stays HELD in its mailbox, every other is OPENED and
 * names no mailbox), one held wait per deposit, its indexes, the releases.
 */
import { DatabaseSync } from "node:sqlite";
import { LOCAL_MIGRATIONS, SCHEMA_MIGRATIONS_DDL } from "../../db/migrations/_generated/local";

function fresh(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(SCHEMA_MIGRATIONS_DDL);
  for (const m of LOCAL_MIGRATIONS) db.exec(m.sql);
  return db;
}

const insert = (
  db: DatabaseSync,
  form: string,
  mailbox: string | null,
  reason: string,
  seq = 1,
  id = `${form}-${reason}-${mailbox}-${seq}`,
) =>
  db
    .prepare(
      `INSERT INTO deposits_waiting (wait_id, mailbox_seq, deposited_min, form, mailbox_id,
         payload, sender_user_id, reason, next_try_ms, created_ms)
       VALUES (?, ?, 1, ?, ?, '{}', 'u', ?, 1, 1)`,
    )
    .run(id, seq, form, mailbox, reason);

/** Waits for something not here yet: the deposit was not opened, it stays held. */
const HELD = ["sender-unknown", "group-key-pending", "group-member-pending"];
/** Waits after the open: what was opened is kept, sealed, and nothing is on the server. */
const OPENED = [
  "roster-ahead",
  "update-required",
  "group-state-ahead",
  "group-message-pending",
  "sender-credential-pending",
  "history-locked",
  "contact-pending",
  "dm-pending",
];

describe("deposits_waiting, as the schema ends", () => {
  it("files each wait in its one form, a held one in its mailbox", () => {
    const db = fresh();
    HELD.forEach((reason, i) => {
      expect(() => insert(db, "held", "m", reason, 10 + i)).not.toThrow();
      // MUTATION: a held wait filed opened — the retry would read a deposit as a sealed event.
      expect(() => insert(db, "opened", null, reason, 10 + i)).toThrow(/CHECK/);
      // A held row names its mailbox.
      expect(() => insert(db, "held", null, reason, 20 + i)).toThrow(/CHECK/);
    });
    OPENED.forEach((reason, i) => {
      expect(() => insert(db, "opened", null, reason, 30 + i)).not.toThrow();
      // MUTATION: an opened wait filed held — the retry would open a deposit whose chain stepped.
      expect(() => insert(db, "held", "m", reason, 30 + i)).toThrow(/CHECK/);
      // An opened row names no mailbox: nothing of it is on the server.
      expect(() => insert(db, "opened", "m", reason, 40 + i)).toThrow(/CHECK/);
    });
    // The retired form, and a reason nobody wrote.
    expect(() => insert(db, "unopened", "m", "sender-unknown", 50)).toThrow(/CHECK/);
    expect(() => insert(db, "opened", null, "made-up", 51)).toThrow(/CHECK/);
    db.close();
  });

  it("holds one held wait per deposit, and lets an opened row stand at the same seq", () => {
    const db = fresh();
    insert(db, "held", "m", "sender-unknown", 70, "first");
    // MUTATION: twins kept — one settles and releases the deposit, the other reads it "gone".
    expect(() => insert(db, "held", "m", "group-key-pending", 70, "twin")).toThrow(/UNIQUE/);
    expect(() => insert(db, "opened", null, "roster-ahead", 70, "o")).not.toThrow();
    expect(
      db.prepare(`SELECT tries, woken_ms FROM deposits_waiting WHERE wait_id = 'first'`).get(),
    ).toEqual({ tries: 0, woken_ms: null });
    db.close();
  });

  it("has its indexes", () => {
    const db = fresh();
    expect(
      db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'deposits_waiting' AND name LIKE 'idx_%' ORDER BY name`,
        )
        .all(),
    ).toEqual([
      { name: "idx_deposits_waiting_due" },
      { name: "idx_deposits_waiting_held" },
      { name: "idx_deposits_waiting_sender" },
      { name: "idx_deposits_waiting_woken" },
    ]);
    db.close();
  });

  it("releases a held deposit once, and starts a mailbox's acknowledged window at 0", () => {
    const db = fresh();
    db.prepare(
      `INSERT INTO mailbox_state (mailbox_id, after_seq, registered_at) VALUES ('m', 40, 1)`,
    ).run();
    expect(db.prepare(`SELECT acked_through FROM mailbox_state`).get()).toEqual({
      acked_through: 0,
    });
    db.prepare(
      `INSERT INTO mailbox_releases (mailbox_id, seq, reason, created_ms) VALUES ('m', 1, 'settled', 1)`,
    ).run();
    expect(() =>
      db
        .prepare(
          `INSERT INTO mailbox_releases (mailbox_id, seq, reason, created_ms) VALUES ('m', 1, 'blocked', 2)`,
        )
        .run(),
    ).toThrow(/UNIQUE|PRIMARY/);
    db.close();
  });
});
