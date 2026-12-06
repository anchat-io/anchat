/**
 * The key mailboxes' statements, EXECUTED.
 *
 * The Go tests of `archivekey-distribute`, `archivekey-ack-shares`,
 * and `archivekey-fetch-shares` write the statements
 * they send to tests/vectors; these run them on a real SQLite with
 * db/schema.server.sql:
 *
 *   - a share is written only by an accepted, current member, to a standing
 *     device of a current participant that is not a join request (an invitee's
 *     device is one: its admission already names it in the group's chain);
 *   - a fetch is served in pages behind a cursor, in the order the mailbox was
 *     written, ties in time included;
 *   - an ack closes the wants of the keys the acked shares carried, for that
 *     device alone, and nothing else (a share no longer deletes a want).
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const vector = (name: string) =>
  JSON.parse(readFileSync(join(ROOT, "tests", "vectors", `${name}-ops.json`), "utf8")) as Array<{
    name: string;
    sql: string;
  }>;
const [INSERT, NOT_STORED] = vector("archivekey-distribute");
const [WANTS_ANSWERED] = vector("archivekey-ack-shares");
const [ARCHIVE_PAGE] = vector("archivekey-fetch-shares");
const PAGE_ROWS = 100;

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  member("A", "ACCEPTED");
  member("B", "ACCEPTED");
  device("A", "dev-A");
  device("B", "dev-B");
});
afterEach(() => db.close());

function member(u: string, status: string | null, requestedBy: string | null = null, g = "g-1") {
  db.prepare(
    `INSERT INTO conversation_participants
       (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, requested_by)
     VALUES (?, ?, ?, 'MEMBER', 't', ?, ?)`,
  ).run(`${g}:${u}`, g, u, status, requestedBy);
}
function device(u: string, d: string) {
  db.prepare(
    `INSERT INTO device_credentials
       (user_id, device_id, ed25519_pub, x25519_pub, mlkem_pub, account_sig, created_at, expires_at)
     VALUES (?, ?, 'e', 'x', 'm', 's', 't', '9999')`,
  ).run(u, d);
}
/** One share, bound as archivekey-distribute binds it (its sender's device too); its rows_affected. */
function share(sender: string, recipient: string, shareId: string, at = 1, key = "k-1"): number {
  return Number(
    db
      .prepare(INSERT.sql)
      .run(
        "g-1",
        shareId,
        key,
        recipient,
        sender,
        `dev-${sender}`,
        "sealed",
        at,
        "g-1",
        sender,
        recipient,
        "g-1",
      ).changes,
  );
}
const notStored = (sender: string, recipient: string, shareId: string) =>
  db.prepare(NOT_STORED.sql).get("g-1", sender, recipient, "g-1", "g-1", recipient, shareId);

describe("a share", () => {
  it("is written by a member to a member's device, and a retry writes nothing twice", () => {
    expect(share("A", "dev-B", "s-1")).toBe(1);
    expect(share("A", "dev-B", "s-1")).toBe(0);
    expect(notStored("A", "dev-B", "s-1")).toEqual({ member: 1, stands: 1, held: 1 });
  });

  it("is never written by a join requester, an invitee or a member who left", () => {
    member("R", "PENDING", "R");
    member("I", "PENDING");
    member("L", "ACCEPTED");
    db.prepare(`UPDATE conversation_participants SET left_at = 't' WHERE user_id = 'L'`).run();
    // MUTATION: the insert without the sender term.
    for (const sender of ["R", "I", "L", "nobody"]) {
      expect(share(sender, "dev-B", `s-${sender}`)).toBe(0);
      expect(notStored(sender, "dev-B", `s-${sender}`)).toEqual({ member: 0, stands: 1, held: 0 });
    }
  });

  it("is never written to a device of anyone outside the group, nor a revoked one", () => {
    device("S", "dev-S");
    member("S", "ACCEPTED", null, "g-other");
    // MUTATION: the insert without the recipient term fills any device id.
    expect(share("A", "dev-S", "s-1")).toBe(0);
    expect(notStored("A", "dev-S", "s-1")).toEqual({ member: 1, stands: 0, held: 0 });
    expect(share("A", "no-such-device", "s-2")).toBe(0);
    db.prepare(
      `INSERT INTO revoked_devices (user_id, device_id, revoked_at) VALUES ('B', 'dev-B', 't')`,
    ).run();
    expect(share("A", "dev-B", "s-3")).toBe(0);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM archive_key_shares`).get()).toEqual({ n: 0 });
  });

  // The recipient's requester term is JoinRequestRowSQL negated, written on one
  // line: held to that definition on every row shape.
  it.each([
    ["self", "PENDING", false],
    ["self", "DECLINED", false],
    ["self", "ACCEPTED", true],
    ["self", null, true],
    ["other", "PENDING", true],
    ["other", "DECLINED", true],
    [null, "PENDING", true],
    [null, "ACCEPTED", true],
    [null, null, true],
  ])("takes a device whose row was requested by %s, status %s: %s", (by, status, takes) => {
    member("X", status, by === "self" ? "X" : by === "other" ? "A" : null);
    device("X", "dev-X");
    expect(share("A", "dev-X", "s-X")).toBe(takes ? 1 : 0);
  });
});

describe("a fetch", () => {
  /** Every page of dev-B's archive mailbox, as the client walks them. */
  function walk(page: string): string[] {
    const ids: string[] = [];
    let at = -1;
    let row = -1;
    for (;;) {
      const rows = db.prepare(page).all("g-1", "dev-B", at, at, row, PAGE_ROWS) as Array<{
        row_id: number;
        created_at: number;
        share_id: string;
      }>;
      // MUTATION: the page without its LIMIT — the whole mailbox in one answer.
      expect(rows.length).toBeLessThanOrEqual(PAGE_ROWS);
      ids.push(...rows.map(r => r.share_id));
      if (rows.length < PAGE_ROWS) return ids;
      const last = rows[rows.length - 1];
      at = last.created_at;
      row = last.row_id;
    }
  }

  it("serves an archive mailbox of any size in pages, in the order it was written", () => {
    const written: string[] = [];
    // 250 shares, many in one millisecond: the cursor must not skip or repeat a tie.
    for (let i = 0; i < 250; i++) {
      share(
        "A",
        "dev-B",
        `s-${String(i).padStart(3, "0")}-${(i * 7919) % 250}`,
        Math.floor(i / 60),
      );
      written.push(`s-${String(i).padStart(3, "0")}-${(i * 7919) % 250}`);
    }
    share("A", "dev-A", "other-device", 0);
    // MUTATION: ordering by created_at alone, or a cursor on it alone, loses a tie.
    expect(walk(ARCHIVE_PAGE.sql)).toEqual(written);
  });
});

describe("an ack", () => {
  function want(device: string, key: string, user = "B") {
    db.prepare(
      `INSERT INTO archive_key_wants (conversation_id, key_id, requester_device_id, requester_user_id, created_at)
       VALUES ('g-1', ?, ?, ?, 1)`,
    ).run(key, device, user);
  }
  const wants = () =>
    db
      .prepare(`SELECT key_id AS k, requester_device_id AS d FROM archive_key_wants ORDER BY k, d`)
      .all();

  it("closes the want of each key an acked share carried, for that device alone", () => {
    want("dev-B", "k-1");
    want("dev-B", "k-2");
    want("dev-A", "k-1", "A");
    share("A", "dev-B", "s-1", 1, "k-1");
    share("A", "dev-B", "s-2", 1, "k-2");
    // A share does not close a want: only its device's ack does.
    expect(wants()).toHaveLength(3);
    db.prepare(WANTS_ANSWERED.sql).run("g-1", "dev-B", "g-1", "dev-B", JSON.stringify(["s-1"]));
    // MUTATION: the want closed by key alone takes dev-A's too.
    expect(wants()).toEqual([
      { k: "k-1", d: "dev-A" },
      { k: "k-2", d: "dev-B" },
    ]);
  });

  it("closes nothing for a share id of another device's mailbox", () => {
    want("dev-B", "k-1");
    share("A", "dev-A", "s-1", 1, "k-1");
    db.prepare(WANTS_ANSWERED.sql).run("g-1", "dev-B", "g-1", "dev-B", JSON.stringify(["s-1"]));
    expect(wants()).toEqual([{ k: "k-1", d: "dev-B" }]);
  });
});
