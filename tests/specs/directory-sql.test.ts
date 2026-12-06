/**
 * The private directory's statements, EXECUTED.
 *
 * The exact statements directory-evaluate, directory-find and directory-publish
 * send — written to tests/vectors/directory-*-ops.json by their Go tests, which
 * fail when the code stops producing them — run against a real SQLite with
 * db/schema.server.sql (migration 0206 included):
 *
 *  - a username tag reaches only a live account that is not Invite Only, a pair
 *    code tag reaches a live account Invite Only or not, a vanished, unfinished
 *    or unpublished account reaches nothing — the rows a find answers random
 *    bytes for, so "no", "Invite Only" and "vanished" are one answer;
 *  - a username tag never reaches the code record, nor the reverse;
 *  - a lookup token is evaluated once and pays one find, inside its window;
 *  - a record is stored only under the account's current tag of its form and, for that tag,
 *    a later intro door; anything else is refused (DIRECTORY_RECORD_STALE);
 *  - nothing the directory stores names two people, or a name.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const sqlOf = (fn: string) =>
  Object.fromEntries(
    (
      JSON.parse(readFileSync(join(ROOT, "tests", "vectors", `${fn}-ops.json`), "utf8")) as {
        name: string;
        sql: string;
      }[]
    ).map(v => [v.name, v.sql]),
  );
const FIND = sqlOf("directory-find");
const EVALUATE = sqlOf("directory-evaluate");
const PUBLISH = sqlOf("directory-publish");

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

const NOW = 29_901_680;

function account(
  id: string,
  opts: { inviteOnly?: boolean; active?: boolean; deleted?: boolean; records?: string[] } = {},
) {
  db.prepare(
    `INSERT INTO users (user_id, username_tag, is_active, created_at, updated_at, deleted_at)
     VALUES (?, ?, ?, 't', 't', ?)`,
  ).run(id, `name-of-${id}`, opts.active === false ? 0 : 1, opts.deleted ? "t" : null);
  db.prepare(
    `INSERT INTO user_settings (user_id, invite_only_enabled, invite_code_tag) VALUES (?, ?, ?)`,
  ).run(id, opts.inviteOnly ? 1 : 0, `code-of-${id}`);
  for (const form of opts.records ?? ["username", "code"]) {
    store(id, form, `${form}-record-of-${id}`, NOW);
  }
}

/**
 * directory-publish's write of one record: the form's own statement,
 * under `tag` (the account's current one by default) and `doorMin`. 1 stored, 0 refused stale.
 */
function store(
  id: string,
  form: string,
  blob: string,
  min: number,
  tag = form === "code" ? `code-of-${id}` : `name-of-${id}`,
  doorMin = 1000,
): number {
  const sql = PUBLISH[form === "code" ? "store a code record" : "store a username record"];
  return Number(db.prepare(sql).run(id, form, blob, min, tag, doorMin, tag, id).changes);
}

/** What a find reads for one tag: the record, or nothing (random bytes). */
const find = (tag: string) =>
  (
    db.prepare(FIND["the record a tag reaches"]).all("username", tag, "code", tag) as Array<{
      blob: string;
    }>
  ).map(r => r.blob);

describe("a tag reaches one record of one live account, or nothing", () => {
  it("reaches the username record by the name and the code record by the code", () => {
    account("alice");
    expect(find("name-of-alice")).toEqual(["username-record-of-alice"]);
    expect(find("code-of-alice")).toEqual(["code-record-of-alice"]);
    // MUTATION: the form term dropped — a name opens the code's record and the reverse.
    account("bob", { records: ["code"] });
    expect(find("name-of-bob")).toEqual([]);
  });

  it("hides an Invite Only account from its name, and its code still reaches it", () => {
    // MUTATION: the Invite Only term dropped — the name finds the account it hides.
    account("carol", { inviteOnly: true });
    expect(find("name-of-carol")).toEqual([]);
    expect(find("code-of-carol")).toEqual(["code-record-of-carol"]);
  });

  it("Invite Only turned off again finds the record the toggle left in place", () => {
    // The flag is the only guard: user-settings-update deletes no record, so the username
    // record stays stored while the account is Invite Only and answers again once it is not.
    // MUTATION: the Invite Only term read from anything but the current flag — the name stays
    // hidden after the flag is off, or answers while it is on.
    account("gus", { inviteOnly: true });
    expect(find("name-of-gus")).toEqual([]);
    db.prepare(`UPDATE user_settings SET invite_only_enabled = 0 WHERE user_id = ?`).run("gus");
    expect(find("name-of-gus")).toEqual(["username-record-of-gus"]);
    expect(find("code-of-gus")).toEqual(["code-record-of-gus"]);
    db.prepare(`UPDATE user_settings SET invite_only_enabled = 1 WHERE user_id = ?`).run("gus");
    expect(find("name-of-gus")).toEqual([]);
    expect(find("code-of-gus")).toEqual(["code-record-of-gus"]);
  });

  it("reaches nothing of an unfinished or a vanished account, or of a tag nobody holds", () => {
    // MUTATION: the liveness terms dropped — a vanished account's record answers.
    account("dave", { active: false });
    account("erin", { deleted: true });
    for (const tag of ["name-of-dave", "code-of-dave", "name-of-erin", "code-of-erin", "nobody"]) {
      expect({ tag, rows: find(tag) }).toEqual({ tag, rows: [] });
    }
  });

  it("an account with no settings row is not Invite Only", () => {
    db.prepare(
      `INSERT INTO users (user_id, username_tag, is_active, created_at, updated_at) VALUES ('fay', 'name-of-fay', 1, 't', 't')`,
    ).run();
    store("fay", "username", "username-record-of-fay", NOW);
    expect(find("name-of-fay")).toEqual(["username-record-of-fay"]);
  });
});

describe("one evaluate and one find per lookup token", () => {
  const spend = (hash: string, min = NOW) =>
    Number(db.prepare(EVALUATE["spend the token"]).run(hash, 202611, min).changes);
  const claim = (hash: string, since = NOW - 10) =>
    Number(db.prepare(FIND["claim the find"]).run(hash, since).changes);

  it("spends a token once", () => {
    expect(spend("h1")).toBe(1);
    // MUTATION: an upsert — a replayed token is evaluated again.
    expect(spend("h1")).toBe(0);
  });

  it("pays one find, only inside the window after its evaluate", () => {
    spend("h1");
    expect(claim("h1")).toBe(1);
    // MUTATION: `finds = 0` dropped — a token watches an account for ever.
    expect(claim("h1")).toBe(0);
    spend("h2", NOW - 10);
    // Evaluated exactly at the window's start: past it.
    expect(claim("h2")).toBe(0);
    expect(claim("never-evaluated")).toBe(0);
    expect(
      db.prepare(FIND["the token's evaluate"]).all("h1") as Array<Record<string, number>>,
    ).toEqual([{ evaluated_min: NOW, finds: 1 }]);
  });
});

describe("the account's own records", () => {
  it("a republication with a later door replaces the record and its minute", () => {
    account("alice");
    expect(store("alice", "username", "rotated", NOW + 5, undefined, 2000)).toBe(1);
    expect(
      db
        .prepare(
          `SELECT form, blob, updated_min, tag, door_min FROM directory_records WHERE user_id = 'alice' ORDER BY form`,
        )
        .all(),
    ).toEqual([
      {
        form: "code",
        blob: "code-record-of-alice",
        updated_min: NOW,
        tag: "code-of-alice",
        door_min: 1000,
      },
      {
        form: "username",
        blob: "rotated",
        updated_min: NOW + 5,
        tag: "name-of-alice",
        door_min: 2000,
      },
    ]);
  });

  it("orders records by what the server holds: the current tag, then a later door; else refused (stale)", () => {
    // Any device publishes: two devices at once, or a late one.
    account("alice");
    // MUTATION (the door term dropped, or `<=`): an older or the same door replaces the held.
    expect(store("alice", "code", "older-door", NOW, undefined, 999)).toBe(0);
    expect(store("alice", "code", "same-door", NOW, undefined, 1000)).toBe(0);
    expect(find("code-of-alice")).toEqual(["code-record-of-alice"]);
    // The same for the username form, its own statement.
    expect(store("alice", "username", "older-door", NOW, undefined, 999)).toBe(0);
    expect(store("alice", "username", "same-door", NOW, undefined, 1000)).toBe(0);
    expect(find("name-of-alice")).toEqual(["username-record-of-alice"]);
    // MUTATION (the current-tag term dropped): a record for a code or a name the server
    // replaced is stored over the account's row, whatever its door.
    expect(store("alice", "code", "dead-code", NOW, "code-of-someone-else", 5000)).toBe(0);
    expect(store("alice", "username", "dead-name", NOW, "old-name-of-alice", 5000)).toBe(0);
    expect(find("code-of-alice")).toEqual(["code-record-of-alice"]);
    // The code rotated (its new tag is current): any door replaces the record of the old tag.
    db.prepare(
      `UPDATE user_settings SET invite_code_tag = 'new-code-of-alice' WHERE user_id = 'alice'`,
    ).run();
    expect(store("alice", "code", "new-code", NOW, "new-code-of-alice", 500)).toBe(1);
    expect(find("new-code-of-alice")).toEqual(["new-code"]);
    // A code cleared (no tag): no code record is stored.
    db.prepare(`UPDATE user_settings SET invite_code_tag = NULL WHERE user_id = 'alice'`).run();
    expect(store("alice", "code", "after-clear", NOW, "new-code-of-alice", 9000)).toBe(0);
  });

  it("a record from before migration 0306 (no tag, no door) is replaced by any record for the current tag", () => {
    account("alice");
    db.prepare(
      `UPDATE directory_records SET tag = NULL, door_min = NULL WHERE user_id = 'alice'`,
    ).run();
    expect(store("alice", "username", "versioned", NOW, undefined, 1)).toBe(1);
    expect(find("name-of-alice")).toEqual(["versioned"]);
  });

  it("refuses a form that is neither", () => {
    account("alice");
    expect(() => store("alice", "email", "x", NOW, "name-of-alice")).toThrow(/CHECK/);
  });

  it("holds no pair and no name: one account column, no name column", () => {
    // MUTATION: a `searcher` column on lookup_spent, or a `name` on the records.
    const cols = (t: string) =>
      (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map(c => c.name);
    // `tag` is the directory tag the record was sealed for (the server holds it already, on the
    // users / settings row), not a name; `door_min` an intro door's expiry minute.
    expect(cols("directory_records")).toEqual([
      "user_id",
      "form",
      "blob",
      "updated_min",
      "tag",
      "door_min",
    ]);
    expect(cols("lookup_spent")).toEqual(["token_hash", "key_epoch", "evaluated_min", "finds"]);
    expect(cols("intro_issued")).toEqual(["user_id", "device_id", "day", "purpose", "tokens"]);
  });

  it("counts a day's tokens per device and purpose, and sums the account's", () => {
    // MUTATION: the primary key without the device or the purpose — one device's
    // batch adds to another's count, or a lookup batch to the intro count.
    const ins = db.prepare(
      `INSERT INTO intro_issued (user_id, device_id, day, purpose, tokens) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id, device_id, day, purpose) DO UPDATE SET tokens = tokens + excluded.tokens`,
    );
    ins.run("alice", "ios-a", 20765, "intro", 10);
    ins.run("alice", "pixel", 20765, "intro", 10);
    ins.run("alice", "ios-a", 20765, "lookup", 25);
    ins.run("alice", "ios-a", 20765, "lookup", 1);
    const ISSUE = sqlOf("intro-issue");
    expect(db.prepare(ISSUE["this device today"]).get("alice", "ios-a", 20765, "intro")).toEqual({
      tokens: 10,
    });
    expect(db.prepare(ISSUE["the account today"]).get("alice", 20765, "intro")).toEqual({
      tokens: 20,
    });
    expect(db.prepare(ISSUE["the account today"]).get("alice", 20765, "lookup")).toEqual({
      tokens: 26,
    });
    expect(db.prepare(ISSUE["this device today"]).get("bob", "x", 20765, "intro")).toEqual({
      tokens: 0,
    });
    expect(() => ins.run("alice", "ios-a", 20765, "other", 1)).toThrow(/CHECK/);
  });

  it("commits a per-device batch while both bounds hold, as the commit finds them", () => {
    // The guard term intro-issue's record carries, run on the table as each
    // commit finds it: (user, device, day, purpose, n, figure, user, day, purpose, n, cap).
    const ISSUE = sqlOf("intro-issue");
    const holds = db.prepare(`SELECT (${ISSUE["guard (per device)"]}) AS ok`);
    const add = db.prepare(
      `INSERT INTO intro_issued (user_id, device_id, day, purpose, tokens) VALUES (?, ?, 20765, 'intro', ?)
       ON CONFLICT(user_id, device_id, day, purpose) DO UPDATE SET tokens = tokens + excluded.tokens`,
    );
    const commit = (device: string, n: number) => {
      const ok =
        (
          holds.get("alice", device, 20765, "intro", n, 20, "alice", 20765, "intro", n, 100) as {
            ok: number;
          }
        ).ok === 1;
      if (ok) add.run("alice", device, n);
      return ok;
    };
    add.run("alice", "old", 40);
    // Two devices read 40 of 100 and each ask their 20; the commits run one after
    // the other. MUTATION: the guard holds the counts read — the second is refused.
    expect(commit("ios-a", 20)).toBe(true);
    expect(commit("pixel", 20)).toBe(true);
    // A device's figure: a second batch on the same device passes its 20.
    // MUTATION: the device's term dropped, or `<=` made `<` (the first fails too).
    expect(commit("ios-a", 1)).toBe(false);
    // The cap: 80 + 20 reaches 100 exactly, one more passes it.
    // MUTATION: the account's term dropped — the account takes 101 of its 100.
    expect(commit("ipad", 20)).toBe(true);
    expect(commit("tab", 1)).toBe(false);
    expect(
      db.prepare(`SELECT SUM(tokens) AS t FROM intro_issued WHERE user_id = 'alice'`).get(),
    ).toEqual({ t: 100 });
  });

  it("counts the devices that stand: not lapsed, not revoked", () => {
    const cred = db.prepare(
      `INSERT INTO device_credentials (user_id, device_id, ed25519_pub, x25519_pub, mlkem_pub, account_sig, created_at, expires_at)
       VALUES ('alice', ?, 'e', 'x', 'm', 's', 't', ?)`,
    );
    cred.run("ios-a", "2999-01-01T00:00:00.000Z");
    cred.run("pixel", "2999-01-01T00:00:00.000Z");
    cred.run("old", "2001-01-01T00:00:00.000Z");
    cred.run("gone", "2999-01-01T00:00:00.000Z");
    db.prepare(
      `INSERT INTO revoked_devices (user_id, device_id, revoked_at) VALUES ('alice', 'gone', 't')`,
    ).run();
    // MUTATION: lapsed or revoked devices counted — every share shrinks for a phone that cannot ask.
    expect(db.prepare(sqlOf("intro-issue")["standing devices"]).get("alice")).toEqual({ n: 2 });
  });
});
