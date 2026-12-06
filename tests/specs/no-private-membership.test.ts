/**
 * A private group is not a server fact (migration 0212).
 *
 * Its members, roles, bans, name, rooms and chain live on the members' phones,
 * and what it says is sealed deposits through doors. The server holds
 * archives — public groups — and nothing else, and that holds by a guarantee,
 * not by a list of call sites: the schema aborts the row that would make a
 * private group, the creator refuses one by name before it writes, and this file
 * holds the rest of the repo to it:
 *
 *   1. The schema as it ends (0212's drops, folded into the baseline by the
 *      squash; what 0212 deleted from existing rows has nothing to act on in a
 *      fresh namespace): the nine tables are gone, and the triggers that served
 *      them with them.
 *   2. The two triggers, on the schema as it ends: a private conversation, a
 *      conversation that names no model (the column's default is the model they
 *      refuse), and a participant of a conversation that is not an archive abort
 *      with PRIVATE_GROUP_NOT_ON_SERVER.
 *   3. The code: the creator of a group and of a room refuse a private one by
 *      name; no function names the private model; every writer of a conversation
 *      or a participant is listed, with why it cannot make a private one; no
 *      statement of any function's vectors names a table that left.
 *   4. The functions that left, and the cron of two of them.
 */
import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), "utf8");

/** The tables migration 0212 drops: only private groups used them. */
const DROPPED_TABLES = [
  "sender_key_distributions",
  "sender_key_distribution_claims",
  "body_owed",
  "delivery_unopened",
  "message_retry_requests",
  "message_retry_signed",
  "message_retry_log",
  "message_resends",
  "message_session_resets",
];

/** The functions that left the server with private groups. `prune-message-bodies` is not one of them: see the report. */
const DELETED_FUNCTIONS = [
  "senderkey-distribute",
  "senderkey-fetch-shares",
  "senderkey-ack-shares",
  "prune-sender-key-distributions",
  "message-retry-request",
  "message-retry-pending",
  "message-retry-decline",
  "message-resend",
  "message-resends-fetch",
  "message-resends-ack",
  "message-session-reset-done",
  "prune-message-retries",
  "delivery-owed",
  "delivery-ack",
  // NOT listed: conversation-membership-snapshot. The spec once named it gone, but
  // it serves the memberships of PUBLIC groups too (the stale-membership
  // eviction), which still live on the server; only private ones left it.
];

const names = (db: DatabaseSync, type: string) =>
  (
    db.prepare(`SELECT name FROM sqlite_master WHERE type = ? ORDER BY name`).all(type) as Array<{
      name: string;
    }>
  ).map(r => r.name);

describe("the tables that left, on the schema as it ends (0212)", () => {
  let db: DatabaseSync;
  beforeAll(() => {
    db = new DatabaseSync(":memory:");
    db.exec(read("scripts", "db-lint-server.platform.sql"));
    db.exec(read("db", "schema.server.sql"));
  });
  afterAll(() => db.close());

  it("holds none of the nine tables, nor the triggers that served them", () => {
    const tables = names(db, "table");
    // MUTATION: a table left behind — a private group's pair at rest.
    expect(DROPPED_TABLES.filter(t => tables.includes(t))).toEqual([]);
    // MUTATION: a trigger left behind on messages — it fires at a table that is not there.
    const stale = names(db, "trigger").filter(t =>
      /^(body_owed|delivery_unopened|message_resend|message_retry|message_session_reset)_/.test(t),
    );
    expect(stale).toEqual([]);
    // The tables the triggers sat on still work: a delete of a message does not fail.
    expect(() => db.exec(`DELETE FROM messages WHERE message_id = 'm-g-public'`)).not.toThrow();
    expect(() => db.exec(`DELETE FROM device_credentials WHERE user_id = 'nobody'`)).not.toThrow();
  });
});

describe("the guarantee, on the schema as it ends", () => {
  const schema = read("db", "schema.server.sql");
  let db: DatabaseSync;
  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    db.exec(schema);
  });
  afterEach(() => db.close());

  const insertConversation = (model: string | null, id = "g1", type = "GROUP") =>
    model === null
      ? db
          .prepare(
            `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at) VALUES (?, ?, 'u', 't', 't')`,
          )
          .run(id, type)
      : db
          .prepare(
            `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, crypto_model) VALUES (?, ?, 'u', 't', 't', ?)`,
          )
          .run(id, type, model);
  const insertMember = (id = "g1") =>
    db
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at) VALUES (?, ?, 'u', 't')`,
      )
      .run(`${id}:u`, id);

  it("has both triggers", () => {
    // MUTATION: a trigger dropped by a later migration — the guarantee is a wish.
    expect(names(db, "trigger")).toEqual(
      expect.arrayContaining(["no_private_conversation", "no_private_membership"]),
    );
  });

  it("refuses a private group or room, and one that names no model, by the client's name", () => {
    for (const type of ["GROUP", "CHANNEL"]) {
      // MUTATION: the conversation trigger gone — the model a group is born with
      // is the column's default, and that is the private one.
      expect(() => insertConversation("sender-keys", "p", type)).toThrow(
        /PRIVATE_GROUP_NOT_ON_SERVER/,
      );
      expect(() => insertConversation(null, "d", type)).toThrow(/PRIVATE_GROUP_NOT_ON_SERVER/);
    }
    expect(() => insertConversation("archive")).not.toThrow();
  });

  it("refuses a participant of a conversation that is not an archive", () => {
    insertConversation("archive");
    // The one way to a conversation of another model: an UPDATE (the insert is refused).
    db.exec(`UPDATE conversations SET crypto_model = 'sender-keys' WHERE conversation_id = 'g1'`);
    // MUTATION: the membership trigger gone — a member row of a private group.
    expect(() => insertMember()).toThrow(/PRIVATE_GROUP_NOT_ON_SERVER/);
    // And an upsert is an insert to the trigger (rooms.go's ON CONFLICT write).
    expect(() =>
      db.exec(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at)
         VALUES ('g1:u', 'g1', 'u', 't') ON CONFLICT(conversation_id, user_id) DO UPDATE SET left_at = NULL`,
      ),
    ).toThrow(/PRIVATE_GROUP_NOT_ON_SERVER/);
  });

  it("lets an archive's members in, and a member row ahead of its conversation (the conversation's own trigger decides)", () => {
    insertConversation("archive", "pub");
    expect(() => insertMember("pub")).not.toThrow();
    // A row inserted before its conversation has no model to read: it passes
    // here, and the conversation's insert after it is what is judged.
    expect(() => insertMember("ahead")).not.toThrow();
    expect(() => insertConversation("sender-keys", "ahead")).toThrow(/PRIVATE_GROUP_NOT_ON_SERVER/);
  });
});

/** Every Go file under serverless/ that a function ships (tests aside). */
function goFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "node_modules" ? [] : goFiles(path);
    return name.endsWith(".go") && !name.endsWith("_test.go") ? [path] : [];
  });
}

describe("the code holds to it", () => {
  const files = goFiles(join(ROOT, "serverless"));
  const rel = (f: string) => f.replace(`${join(ROOT, "serverless")}/`, "");

  it("names the private model nowhere", () => {
    expect(files.length).toBeGreaterThan(300);
    // MUTATION: a function creating or branching on 'sender-keys' again.
    const naming = files.filter(f => /sender-keys/.test(readFileSync(f, "utf8"))).map(rel);
    expect(naming).toEqual([]);
  });

  it("the creator of a group refuses a private one by name, before it reads or writes anything", () => {
    const src = read("serverless", "conversation-create-group", "function.go");
    const refusal = src.indexOf("if req.IsPublic == 0 {");
    // MUTATION: the refusal moved after the write's record, or the tier gate — a
    // private request is read, charged and kept before it is refused.
    expect(refusal).toBeGreaterThan(0);
    expect(src.indexOf("oh.PrivateGroupNotOnServer", refusal)).toBeGreaterThan(refusal);
    for (const later of ["BeginWrite(", "RequireFinishedCaller(", "ResolveTier("]) {
      expect(src.indexOf(later)).toBeGreaterThan(refusal);
    }
    expect(src).toMatch(/crypto_model, last_seq\)[\s\S]*?'archive', 0/);
    expect(read("serverless", "oramahost", "privategroup.go")).toContain(
      'const PrivateGroupNotOnServer = "PRIVATE_GROUP_NOT_ON_SERVER"',
    );
    expect(read("src", "infrastructure", "sync", "types.ts")).toContain(
      '| "PRIVATE_GROUP_NOT_ON_SERVER"',
    );
  });

  it("the creator of a room refuses a room of a parent that is not an archive, and names the model itself", () => {
    const src = read("serverless", "room-create", "function.go");
    expect(src).toContain('parentModel[0].CryptoModel != "archive"');
    expect(src).toContain("oh.PrivateGroupNotOnServer");
    // MUTATION: the room left to the column's default — the schema's trigger aborts it.
    expect(src).toMatch(/'CHANNEL', \?, \?, \?, \?, \?, 3, 'ACTIVE', 'archive', 0/);
  });

  it("every writer of a conversation or a participant is listed, with why it cannot make a private one", () => {
    const writers: Record<string, string> = {
      "conversation-create-group/function.go":
        "refuses is_public = 0 by name, and names 'archive' in its insert",
      "room-create/function.go":
        "refuses a parent that is not an archive, and names 'archive' in its insert",
      "participant-add/function.go":
        "adds to a group that exists, which is an archive; the membership trigger holds it",
      "join-request-create/function.go":
        "a request to a public group that exists; the membership trigger holds it",
      "oramahost/rooms.go":
        "mirrors a member into the rooms of a group that exists; the membership trigger holds it",
    };
    const found = files
      .filter(f =>
        /INSERT (?:OR \w+ )?INTO (?:conversations|conversation_participants)\b/.test(
          readFileSync(f, "utf8"),
        ),
      )
      .map(rel)
      .sort();
    // MUTATION: a new writer with no line here — a way to a private row nobody
    // looked at; the triggers stop it, and this says it was meant to exist.
    expect(found).toEqual(Object.keys(writers).sort());
    for (const why of Object.values(writers)) expect(why.length).toBeGreaterThan(20);
  });

  it("no statement of any function's vectors names a table that left the server", () => {
    const statements = (v: unknown): string[] =>
      Array.isArray(v)
        ? v.flatMap(statements)
        : v && typeof v === "object"
          ? Object.entries(v as Record<string, unknown>).flatMap(([k, x]) =>
              k === "sql" && typeof x === "string" ? [x] : statements(x),
            )
          : [];
    const named = new RegExp(`\\b(${DROPPED_TABLES.join("|")})\\b`);
    const dir = join(ROOT, "tests", "vectors");
    const vectors = readdirSync(dir).filter(f => f.endsWith("-ops.json"));
    expect(vectors.length).toBeGreaterThan(40);
    for (const f of vectors) {
      for (const sql of statements(JSON.parse(readFileSync(join(dir, f), "utf8")))) {
        // MUTATION: a function still reading a dropped table, as its vector says.
        expect({ f, table: named.exec(sql)?.[1] ?? null }).toEqual({ f, table: null });
      }
    }
  });

  it("no Go file reads a table that left the server", () => {
    const named = new RegExp(`\\b(${DROPPED_TABLES.join("|")})\\b`);
    const naming = files.filter(f => named.test(readFileSync(f, "utf8"))).map(rel);
    expect(naming).toEqual([]);
  });
});

describe("the functions that left", () => {
  it("are gone from serverless/, and the cron of two of them from the trigger manifest", () => {
    // MUTATION: a function dir restored, or a cron left for one that is not there.
    for (const fn of DELETED_FUNCTIONS) {
      expect({ fn, exists: existsSync(join(ROOT, "serverless", fn)) }).toEqual({
        fn,
        exists: false,
      });
    }
    const triggers = JSON.parse(read("serverless", "triggers.json")) as Record<string, string[]>;
    for (const fn of DELETED_FUNCTIONS) expect(Object.keys(triggers)).not.toContain(fn);
    expect(Object.keys(triggers)).toEqual(expect.arrayContaining(["prune-message-bodies"]));
  });

  it("are named in no client-callable list the server keeps", () => {
    const direct = JSON.parse(read("serverless", "direct-invocable.json")) as Record<
      string,
      string
    >;
    const sites = read("serverless", "oramahost", "finished_sites_test.go");
    for (const fn of DELETED_FUNCTIONS) {
      expect(Object.keys(direct)).not.toContain(fn);
      expect(sites).not.toContain(`"${fn}"`);
    }
  });
});
