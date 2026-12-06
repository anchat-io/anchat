/**
 * AnChat — NO ROW OF THE DELIVERY PLANE NAMES TWO PEOPLE.
 *
 * The delivery plane exists so the server stops holding who writes to whom. A
 * column that names a counterparty, a conversation, a sender or a message kind
 * — or a statement of its functions that reaches back into the relation tables
 * — would bring the pair back without a word. So this reads the server schema
 * as the baseline makes it (0002, the squash of 0204, 0205, 0244, 0247
 * and every change after them) and holds every table of the plane to its
 * column list, exactly, and reads the statement vectors of the plane's
 * functions (written by their Go tests) and refuses any that touches a
 * relation table.
 *
 * The dump scan (`no-pair-at-rest.test.ts`) extends it to
 * what the tables actually hold.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const BASELINE = join(ROOT, "db", "migrations", "0002_baseline_server.sql");

/** The server schema as a fresh namespace holds it: the gateway's tables, then the baseline. */
function serverSchema(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(join(ROOT, "scripts", "db-lint-server.platform.sql"), "utf8"));
  db.exec(readFileSync(BASELINE, "utf8"));
  return db;
}

const db = serverSchema();
afterAll(() => db.close());

/** A table's column names, in order; [] for a table the schema does not hold. */
const columnsOf = (table: string): string[] =>
  (db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map(c => c.name);

/** The plane's tables, each with its column list, exactly. */
const EXPECTED: Record<string, string[]> = {
  // The first columns, then the peek key, the push address and calls-off.
  mailboxes: [
    "mailbox_id",
    "user_id",
    "device_id",
    "push_topic_id",
    "created_min",
    "peek_pub",
    "push_provider",
    "voip_topic_id",
    "push_tag",
    "rings_off",
    "filling",
  ],
  // The first columns, then the push arm, the relay counter.
  mailbox_seq: [
    "mailbox_id",
    "next_seq",
    "pruned_below",
    "pushed_seq",
    "audible_push_min",
    "relay_hour",
    "relay_count",
  ],
  // Rebuilt once (the QR kind, the two flags), then the ring flag.
  mailbox_doors: [
    "door_id",
    "user_id",
    "kind",
    "issued_by_device",
    "cap_id",
    "issued_min",
    "expires_min",
    "revoked_min",
    "shows_presence",
    "vanished",
    "rings",
  ],
  // `door_kind` is the DOOR's kind (contact, intro, qr), never a message's;
  // `refund` is the deposit's storage refund under MAILBOX_REFUND_KEY.
  deposits: [
    "mailbox_id",
    "seq",
    "deposit_id",
    "blob",
    "size_class",
    "deposited_min",
    "door_kind",
    "refund",
  ],
  intro_keys: ["key_epoch", "public_key", "published_min"],
  intro_spent: ["token_hash", "key_epoch", "door_id", "uses", "first_spent_min"],
  intro_issued: ["user_id", "device_id", "day", "purpose", "tokens"],
  account_records: ["user_id", "record_id", "version", "blob", "updated_min"],
  // A stored file's claim: the file, its owner, no conversation.
  file_claims: [
    "file_id",
    "user_id",
    "attachment_id",
    "size_bytes",
    "claimed_min",
    "expires_min",
    "released_min",
  ],
  // One row per ring deposit pushed: no door, no caller.
  mailbox_rings: ["mailbox_id", "seq", "rung_min"],
};

/** The delivery key's columns on the identity tables: one device's, never a mailbox's or a door's. */
const DELIVERY_KEY_COLUMNS = [
  "device_credentials.delivery_x25519_pub",
  "device_credentials.delivery_mlkem_pub",
  "vanished_accounts.cred_delivery_keys_hash",
  // Where a joining or recovering device's keys wait for the approval or
  // the completion that registers its credential: still one device's.
  "device_join_requests.delivery_x25519_pub",
  "device_join_requests.delivery_mlkem_pub",
  "pending_recoveries.delivery_x25519_pub",
  "pending_recoveries.delivery_mlkem_pub",
];

/** The plane's functions, whose statement vectors their Go tests write. */
const FUNCTIONS = [
  "mailbox-register",
  "mailbox-deposit",
  "mailbox-pull",
  "mailbox-peek",
  "mailbox-ack",
  "door-mint",
  "door-revoke",
  "intro-issue",
  "mailbox-prune",
  // Doors, records, presence and attachments
  "door-keys",
  "door-profile",
  "door-presence",
  "door-presence-flags",
  "account-records-list",
  "presence-set",
  "attachment-claim",
  "attachment-release",
  "mailbox-push-handler",
  // Push and rings
  "mailbox-push-topic",
  "mailbox-rings-off",
  "door-ring-flags",
  // The relay
  "mailbox-relay",
];

/** The tables that hold relations between people. */
const RELATION_TABLE = /\b(conversation_participants|conversations|events|user_blocks)\b/;

describe("delivery plane: no row names two people", () => {
  it("reads the schema (the read is not blind)", () => {
    for (const table of Object.keys(EXPECTED))
      expect({ table, held: columnsOf(table).length > 0 }).toEqual({ table, held: true });
  });

  it("holds every table to its column list, exactly", () => {
    // MUTATION: a `sender_id` or `conversation_id` column added to deposits,
    // a column that ties a door to whom it was handed (`peer_user_id` beside
    // `rings`), or any column the list does not name.
    for (const [table, columns] of Object.entries(EXPECTED)) {
      expect({ table, columns: columnsOf(table) }).toEqual({ table, columns });
    }
  });

  it("gives every table at most one user column, and that one named user_id", () => {
    for (const table of Object.keys(EXPECTED)) {
      const users = columnsOf(table).filter(c => /user/.test(c));
      // MUTATION: a second account column (`recipient_user_id`) — the pair.
      expect({ table, users: users.length <= 1 && users.every(c => c === "user_id") }).toEqual({
        table,
        users: true,
      });
      // MUTATION: deposits naming its owner — the mailbox already does, and
      // a deposit must hold no user at all.
      if (table === "deposits") expect(users).toEqual([]);
    }
  });

  it("names no counterparty, conversation, message, sender, recipient or message kind", () => {
    for (const table of Object.keys(EXPECTED)) {
      for (const c of columnsOf(table)) {
        const forbidden =
          (/_user_id$/.test(c) && c !== "user_id") ||
          c === "conversation_id" ||
          c === "message_id" ||
          /^(sender|recipient|peer|contact)/.test(c) ||
          ((c === "kind" || c === "type") && !(table === "mailbox_doors" && c === "kind"));
        expect({ table, column: c, forbidden }).toEqual({ table, column: c, forbidden: false });
      }
    }
  });

  it("puts only the delivery key's columns on the identity tables", () => {
    // MUTATION: a column on an identity table that ties a device to a mailbox
    // or a door.
    const tables = [...new Set(DELIVERY_KEY_COLUMNS.map(c => c.split(".")[0]))];
    const held = tables.flatMap(t =>
      columnsOf(t)
        .filter(c => /delivery|mailbox|door/.test(c))
        .map(c => `${t}.${c}`),
    );
    expect(held.sort()).toEqual([...DELIVERY_KEY_COLUMNS].sort());
  });

  it("reaches no relation table from any of the plane's functions", () => {
    for (const fn of FUNCTIONS) {
      const vector = JSON.parse(
        readFileSync(join(ROOT, "tests", "vectors", `${fn}-ops.json`), "utf8"),
      ) as { name: string; kind: string; sql: string }[];
      // An absent statement list is not an empty one: a vector that stopped
      // being written would pass the scan on nothing.
      expect({ fn, statements: vector.length > 0 }).toEqual({ fn, statements: true });
      for (const op of vector) {
        // MUTATION: a deposit gated on a membership read — the server learns
        // the pair the deposit was meant to hide.
        expect({ fn, name: op.name, touches: RELATION_TABLE.test(op.sql) }).toEqual({
          fn,
          name: op.name,
          touches: false,
        });
      }
    }
  });
});

describe("delivery plane: a ring names no pair, and the call's pair tables are gone", () => {
  it("keeps the prekey budget to prekeys alone", () => {
    expect(columnsOf("pair_budgets")).toEqual([
      "budget_id",
      "kind",
      "actor_user_id",
      "target_user_id",
      "target_part",
      "spent_at",
    ]);
    const sql = (
      db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'pair_budgets'").get() as {
        sql: string;
      }
    ).sql;
    expect(/kind\s+TEXT\s+NOT NULL CHECK \(kind = 'prekey'\)/.test(sql)).toBe(true);
  });

  it("holds no table that named two people for a call", () => {
    for (const t of [
      "call_history",
      "call_history_hidden",
      "call_history_cleared",
      "call_push_log",
      "call_blocks",
      "call_grant_keys",
    ]) {
      // MUTATION: one kept — a 1:1 call's parties or a call block at rest.
      expect({ table: t, columns: columnsOf(t) }).toEqual({ table: t, columns: [] });
    }
    expect(columnsOf("user_settings")).not.toContain("calls_disabled_global");
  });
});

describe("delivery plane: the pair tables the records replace are gone", () => {
  it("holds none of them", () => {
    for (const t of [
      "user_blocks",
      "friend_invitations",
      "conversation_mutes",
      "conversation_pins",
      "conversation_folders",
      "conversation_folder_items",
      "conversation_backgrounds",
    ]) {
      // MUTATION: one kept — a mute or a block still names the pair at rest.
      expect({ table: t, columns: columnsOf(t) }).toEqual({ table: t, columns: [] });
    }
  });
});
