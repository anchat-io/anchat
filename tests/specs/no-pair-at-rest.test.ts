/**
 * AnChat — NO DM LEAVES A PAIR AT REST ON THE SERVER.
 *
 * The DM is off the server: a message, a request, a block, a mute is a
 * sealed deposit or an account record, and nothing the server keeps says that
 * two people talk. That holds only while every table and every statement a DM
 * flow reaches agrees, and a pair comes back without a word — one new column, a
 * join on the participants table "just to check". So this holds three things,
 * each read from the repo, never from a list kept beside it:
 *
 *   1. The schema (db/schema.server.sql, the end state of the migrations): every
 *      table that names two people, or a person and a conversation, message,
 *      call or space, is in PAIR_TABLES with its reason and what becomes of
 *      it; a new one fails here. The tables migration 0205 drops are gone.
 *   2. The writers: the statement vectors of every function a DM flow reaches
 *      (written by their Go tests) touch no pair table; and no Go file under
 *      serverless/ names the DIRECT conversation type, the shape a DM had there.
 *   3. The dump of a scripted A↔B life runs the BUILT
 *      functions under wazero on a real SQLite holding the server schema
 *      (`pnpm no-pair:harness`, scripts/wasm-db-harness): a dump of every table
 *      after every step, failing on a row that names A beside B. It needs
 *      TinyGo and minutes, so it is a script, not a spec; this file holds that
 *      the harness reaches only DM functions and that it is wired.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");

/**
 * Every table allowed to name a pair, why, and what becomes of it. Private
 * groups left the server (migration 0212): what remains of the group tables
 * serves PUBLIC groups, whose archive stays readable by design. The prekey
 * claim budget goes with the calls.
 */
const PAIR_TABLES: Record<string, { reason: string; wave: "with calls" | "kept" }> = {
  conversations: { reason: "a group's row and its creator", wave: "kept" },
  conversation_participants: {
    reason: "group membership, invitations, join requests",
    wave: "kept",
  },
  conversation_privacy_exceptions: {
    reason: "a group member's Ghost Trail exception",
    wave: "kept",
  },
  conversation_privacy_decisions: {
    reason: "the decision memory of those exceptions",
    wave: "kept",
  },
  messages: { reason: "a group message and its sender", wave: "kept" },
  message_reactions: { reason: "a reaction to a group message", wave: "kept" },
  message_receipts: { reason: "a group member's read state", wave: "kept" },
  device_mail: {
    reason: "pairwise mail between co-members of a public group who are not contacts (spec E8)",
    wave: "kept",
  },
  group_bans: { reason: "a group's ban list", wave: "kept" },
  group_blocks: { reason: "a person's block of a group", wave: "kept" },
  group_rooms: { reason: "a group's rooms", wave: "kept" },
  group_state_links: { reason: "a group's signed state chain", wave: "kept" },
  push_quiet: { reason: "a group's push sound coalescing per member", wave: "kept" },
  push_log: { reason: "a group message's push per member", wave: "kept" },
  spaces: { reason: "a group's live audio room", wave: "kept" },
  space_participants: { reason: "who sits in a Space", wave: "kept" },
  space_mutes: { reason: "a Space host's mute of a speaker", wave: "kept" },
  space_video_mutes: { reason: "a Space host's video mute", wave: "kept" },
  archive_key_shares: { reason: "a public group's archive key", wave: "kept" },
  archive_key_wants: { reason: "a member asking for an archive key", wave: "kept" },
  archive_key_links: {
    reason:
      "a public group's older archive key sealed under a newer one, and the member that filed it",
    wave: "kept",
  },
  group_card_keys: {
    reason: "a public group member's card key, sealed under the group's archive key",
    wave: "kept",
  },
  pair_budgets: {
    reason: "the one-time prekey claim budget between two people",
    wave: "with calls",
  },
};

/** The tables migration 0205 drops: a pair, or a DM's own state. */
const DROPPED = [
  // Migration 0249: a group call's seats name nobody (group_call_seats).
  "group_call_parties",
  // Migration 0247: a 1:1 call on doors leaves no row naming its
  // parties, and its history is the device's own.
  "call_history",
  "call_history_hidden",
  "call_history_cleared",
  "call_push_log",
  "call_blocks",
  "call_grant_keys",
  // Migration 0212: what only private groups used.
  "body_owed",
  "delivery_unopened",
  "message_retry_requests",
  "message_retry_signed",
  "message_retry_log",
  "message_resends",
  "message_session_resets",
  "sender_key_distributions",
  "sender_key_distribution_claims",
  // Migration 0205.
  "user_blocks",
  "friend_invitations",
  "conversation_mutes",
  "conversation_pins",
  "conversation_folders",
  "conversation_folder_items",
  "conversation_backgrounds",
];

/** A column that names an account. */
const isUserColumn = (c: string) =>
  /user_id$/.test(c) || ["sender_id", "created_by", "invited_by", "requested_by"].includes(c);
/** A column that names what two people share: a conversation, a message, a call, a Space. */
const isAnchorColumn = (c: string) =>
  /(^|_)(conversation_id|message_id|call_id|space_id|parent_group_id)$/.test(c);

function serverTables(): Record<string, string[]> {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(serverSchemaSql());
    const names = (
      db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).all() as {
        name: string;
      }[]
    ).map(r => r.name);
    return Object.fromEntries(
      names.map(t => [
        t,
        (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map(c => c.name),
      ]),
    );
  } finally {
    db.close();
  }
}

/** Whether a table's columns can tie two people together. */
const namesAPair = (columns: string[]) => {
  const users = columns.filter(isUserColumn).length;
  return users >= 2 || (users >= 1 && columns.some(isAnchorColumn));
};

describe("part 1: the schema holds no pair it does not name", () => {
  const tables = serverTables();

  it("reads the schema (the parse is not blind)", () => {
    expect(Object.keys(tables).length).toBeGreaterThan(50);
    expect(namesAPair(tables.conversation_participants)).toBe(true);
  });

  it("names every pair table, with its reason and its wave", () => {
    const pairs = Object.keys(tables).filter(t => namesAPair(tables[t]));
    // MUTATION: a new table with a sender and a recipient, or a person and a
    // conversation, and no line here saying why it may and when it goes.
    expect(pairs.filter(t => !(t in PAIR_TABLES))).toEqual([]);
    for (const [table, why] of Object.entries(PAIR_TABLES)) {
      expect({ table, reason: why.reason.length > 10 }).toEqual({ table, reason: true });
    }
  });

  it("keeps the allowlist true: every table it names exists and names a pair", () => {
    // MUTATION: a table that left the server (or lost its pair) still allowed.
    for (const table of Object.keys(PAIR_TABLES)) {
      expect({ table, exists: table in tables }).toEqual({ table, exists: true });
      expect({ table, pair: namesAPair(tables[table] ?? []) }).toEqual({ table, pair: true });
    }
  });

  it("has dropped the tables of the DM relation and the account's own state", () => {
    // MUTATION: migration 0205 losing a DROP — a person's block or a mute kept
    // on the server beside the account record that replaced it.
    expect(DROPPED.filter(t => t in tables)).toEqual([]);
  });
});

/** Every `sql` string anywhere in a vector file, whatever its shape. */
function statementsOf(vector: unknown): string[] {
  if (Array.isArray(vector)) return vector.flatMap(statementsOf);
  if (vector && typeof vector === "object") {
    return Object.entries(vector as Record<string, unknown>).flatMap(([k, v]) =>
      k === "sql" && typeof v === "string" ? [v] : statementsOf(v),
    );
  }
  return [];
}

/**
 * The functions a DM flow reaches: the delivery
 * plane, the door socket's reads, the account records, the file claim,
 * the private directory, and a 1:1 call's ring and relayed frames.
 */
const DM_FUNCTIONS = [
  "mailbox-register",
  "mailbox-deposit",
  "mailbox-pull",
  "mailbox-peek",
  "mailbox-ack",
  "mailbox-prune",
  "mailbox-push-handler",
  "door-mint",
  "door-revoke",
  "door-keys",
  "door-profile",
  "door-presence",
  "door-presence-flags",
  "door-ring-flags",
  "mailbox-push-topic",
  "mailbox-rings-off",
  "intro-issue",
  "account-record-put",
  "account-records-list",
  "account-record-delete",
  "presence-set",
  "mailbox-relay",
  "attachment-claim",
  "attachment-release",
  "directory-evaluate",
  "directory-find",
  "directory-publish",
];

describe("part 2: no writer a DM reaches touches a pair", () => {
  const pairTable = new RegExp(`\\b(${[...Object.keys(PAIR_TABLES), ...DROPPED].join("|")})\\b`);

  it("reads every statement a DM flow reaches, and none touches a pair table", () => {
    for (const fn of DM_FUNCTIONS) {
      const path = join(ROOT, "tests", "vectors", `${fn}-ops.json`);
      const statements = statementsOf(JSON.parse(readFileSync(path, "utf8")));
      // An absent statement list is not an empty one: a vector that stopped
      // being written would pass the scan on nothing.
      expect({ fn, statements: statements.length > 0 }).toEqual({ fn, statements: true });
      for (const sql of statements) {
        // MUTATION: a deposit, a door read or a record put gated on a
        // membership, a call row or a block — the server learns the pair.
        expect({ fn, touches: pairTable.exec(sql)?.[1] ?? null }).toEqual({ fn, touches: null });
      }
    }
  });

  it("finds no DIRECT conversation type in any Go file under serverless/", () => {
    const goFiles = (dir: string): string[] =>
      readdirSync(dir).flatMap(name => {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) return goFiles(path);
        return name.endsWith(".go") ? [path] : [];
      });
    const files = goFiles(join(ROOT, "serverless"));
    expect(files.length).toBeGreaterThan(300);
    // MUTATION: a function (or its test) branching on a DM again — the shape a
    // pair had on the server, as a SQL literal or a Go string.
    const named = files
      .filter(f => /'DIRECT'|"DIRECT"/.test(readFileSync(f, "utf8")))
      .map(f => f.replace(`${ROOT}/`, ""));
    expect(named).toEqual([]);
  });
});

/**
 * What the harness runs besides the DM flow: the creator of a group,
 * whose private-group refusal the life exercises. It is deliberately not a DM
 * function — its vector names the group tables, which part 2 holds DM flows away
 * from.
 */
const GROUP_REFUSAL_FUNCTIONS = ["conversation-create-group"];

describe("part 3: the harness that dumps a scripted life", () => {
  const harness = readFileSync(join(ROOT, "scripts", "wasm-db-harness", "main.go"), "utf8");
  const used = JSON.parse(
    `[${/var functionsUsed = \[\]string\{([^}]*)\}/.exec(harness)?.[1].replace(/,\s*$/, "") ?? ""}]`,
  ) as string[];

  it("runs the life through DM functions only, the writers part 2 reads", () => {
    expect(used.length).toBeGreaterThan(5);
    // MUTATION: a function outside the DM flow in the life — the dump would
    // judge a writer part 2 never read.
    expect(
      used.filter(f => !DM_FUNCTIONS.includes(f) && !GROUP_REFUSAL_FUNCTIONS.includes(f)),
    ).toEqual([]);
  });

  it("plays a private group, and scans for more than a pair", () => {
    // MUTATION: the group life or its wider scan removed — the dump would judge
    // two accounts only, and a group's rows would pass for nothing.
    expect(harness).toContain("func privateGroupLife(");
    expect(harness).toContain("PRIVATE_GROUP_NOT_ON_SERVER");
    expect(harness).toContain("func dumpAll(");
    expect(harness).toContain("func groupRowsAtRest(");
    expect(harness).toMatch(/x\.singles\[d\.Token\] = true/);
    expect(harness).toMatch(/x\.singles\[gid\] = true/);
    // The detector is proved on a third account, a group id and a group row.
    expect(harness).toContain(
      "the dump must see a planted group id and a pair that includes a third account",
    );
    expect(harness).toContain("the group-table check did not see a planted conversation");
  });

  it("is wired: the script runs it on the server schema, after every step", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts["no-pair:harness"]).toBe("node scripts/no-pair-harness.mjs");
    // MUTATION: the dump only at the end — an acknowledgement deletes deposits,
    // and what a step left for a moment would never be read.
    expect(harness).toMatch(
      /func \(x \*harness\) must\([\s\S]*?dumpAll\(x\.db, x\.accounts, x\.singles\)/,
    );
    // MUTATION: the detector not proved first — a dump that sees nothing passes.
    expect(harness).toContain("detectorHolds(db, x.a, x.b)");
    const mod = readFileSync(join(ROOT, "scripts", "wasm-db-harness", "go.mod"), "utf8");
    // The test-only dependency, pinned exactly (supply-chain check).
    expect(mod).toMatch(/github\.com\/ncruces\/go-sqlite3 v0\.32\.0\n/);
  });
});
