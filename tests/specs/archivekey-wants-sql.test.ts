/**
 * An unacked archive-key share hides its want from the other holders only while its SENDER STANDS
 * — EXECUTED (migration 0337, `oh.ShareHidesWantSQL`).
 *
 * A want answered by an unacked share is not served to other holders: the
 * recipient closes it with the ack. But a recipient keeps a share waiting, unacked, while it cannot
 * judge the sender, and it never can once the sending device was removed, or the sender left the
 * group or vanished: the share hid the member's want from every holder for good, and its messages
 * under that key stayed shut. The statements are the server's own (each Go test fails when its
 * function stops producing them):
 *
 *   - `archivekey.wants` and `archivekey.wants-pending` (their vectors_test): the two reads;
 *   - `archivekey.distribute`: the share's insert, which records the sealing device;
 *   - a device's removal (`oh.RevokePurgeOps`, revoke-purge-ops.json): it deletes the shares
 *     the device SENT, and keeps its sibling's;
 *   - `account-vanish`: it deletes every share the vanished account's devices sent.
 *
 * run here against db/schema.server.sql.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

type Op = { kind: "exec" | "query"; sql: string; args?: unknown[] };
const ROOT = join(__dirname, "..", "..");
const vector = (file: string) =>
  JSON.parse(readFileSync(join(ROOT, "tests", "vectors", file), "utf8")) as Array<
    { name: string } & Op
  >;
const [WANTS] = vector("archivekey-wants-ops.json");
const [PENDING] = vector("archivekey-wants-pending-ops.json");
const [SHARE_INSERT] = vector("archivekey-distribute-ops.json");
const [VANISH_SHARES] = vector("account-vanish-shares-ops.json");
const PURGES = new Map(
  (
    JSON.parse(
      readFileSync(join(ROOT, "tests", "vectors", "revoke-purge-ops.json"), "utf8"),
    ) as Array<{ name: string; ops: Op[] }>
  ).map(v => [v.name, v.ops]),
);

// The purge vectors' account and devices (serverless/oramahost/revokepurge_keys_test.go), and the
// vanish vector's account (serverless/account-vanish/function_test.go).
const CAROL = "carol";
const VANISHED = "user-1";
const NOW = 1_760_000_000_000;
const HORIZON = NOW - 7 * 24 * 60 * 60 * 1000;

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  // A: a newcomer whose device wants k-1. H: a holder who has written in the group.
  for (const u of ["A", "H", CAROL, "D", VANISHED]) member(u, "g-1");
  for (const [u, d] of [
    ["A", "dev-A"],
    ["H", "dev-H"],
    [CAROL, "pixel-carol"],
    [CAROL, "ios-carol"],
    ["D", "dev-D"],
    [VANISHED, "ios-phone"],
  ]) {
    device(u, d);
  }
  db.prepare(
    `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
     VALUES ('m-1', 'g-1', 'H', 'x', 't')`,
  ).run();
  want("g-1", "k-1");
});
afterEach(() => db.close());

function member(u: string, g: string) {
  db.prepare(
    `INSERT INTO conversation_participants
       (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
     VALUES (?, ?, ?, 'MEMBER', 't', 'ACCEPTED')`,
  ).run(`${g}:${u}`, g, u);
}
function device(u: string, d: string) {
  db.prepare(
    `INSERT INTO device_credentials
       (user_id, device_id, ed25519_pub, x25519_pub, mlkem_pub, account_sig, created_at, expires_at)
     VALUES (?, ?, 'e', 'x', 'm', 's', 't', '9999')`,
  ).run(u, d);
}
function want(g: string, key: string) {
  db.prepare(
    `INSERT INTO archive_key_wants (conversation_id, key_id, requester_device_id, requester_user_id, created_at)
     VALUES (?, ?, 'dev-A', 'A', ?)`,
  ).run(g, key, NOW - 1000);
}
/** A share to dev-A, bound as archivekey-distribute binds it; its rows_affected. */
function share(sender: string, senderDevice: string, shareId: string, g = "g-1", key = "k-1") {
  return Number(
    db
      .prepare(SHARE_INSERT.sql)
      .run(g, shareId, key, "dev-A", sender, senderDevice, "sealed", NOW, g, sender, "dev-A", g)
      .changes,
  );
}
/** The wants a holder reads of `g` (and its rooms, as the function adds them: one id here). */
const served = (g = "g-1") =>
  (db.prepare(WANTS.sql).all(g, HORIZON, 100) as Array<{ key_id: string }>).map(r => r.key_id);
/** The conversations the holder H's device is told a want waits in. */
const pending = () =>
  (
    db.prepare(PENDING.sql).all("H", "dev-H", HORIZON, "H", "H", 50) as Array<{
      conversation_id: string;
    }>
  ).map(r => r.conversation_id);
const visible = () => ({ wants: served(), pending: pending() });
const HIDDEN = { wants: [], pending: [] };
const SHOWN = { wants: ["k-1"], pending: ["g-1"] };

function run(ops: Op[]) {
  db.exec("BEGIN");
  try {
    for (const op of ops) db.prepare(op.sql).run(...((op.args ?? []) as never[]));
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

describe("a share hides its want only while its sender stands", () => {
  it("records the sealing device", () => {
    expect(share(CAROL, "pixel-carol", "s-1")).toBe(1);
    expect(db.prepare(`SELECT share_id, sender_device_id FROM archive_key_shares`).all()).toEqual([
      { share_id: "s-1", sender_device_id: "pixel-carol" },
    ]);
  });

  it("a share from a standing member's standing device hides the want from every holder", () => {
    expect(visible()).toEqual(SHOWN);
    share(CAROL, "pixel-carol", "s-1");
    // MUTATION: `AND EXISTS (... conversation_participants sp ...)` and the revoked term dropped
    //   from oh.ShareHidesWantSQL — a share still on its way is wrapped again by every holder.
    expect(visible()).toEqual(HIDDEN);
  });

  it("a share from a device its account removed hides nothing", () => {
    share(CAROL, "pixel-carol", "s-1");
    db.prepare(
      `INSERT INTO revoked_devices (user_id, device_id, revoked_at) VALUES ('carol', 'pixel-carol', 't')`,
    ).run();
    // MUTATION: the `revoked_devices` term dropped — the share hides the want for good.
    expect(visible()).toEqual(SHOWN);
  });

  it("a share from a member who left hides nothing", () => {
    share("D", "dev-D", "s-1");
    expect(visible()).toEqual(HIDDEN);
    db.prepare(`UPDATE conversation_participants SET left_at = 't' WHERE user_id = 'D'`).run();
    // MUTATION: the sender's standing term dropped — a departed member's share hides it for good.
    expect(visible()).toEqual(SHOWN);
  });

  it("a share with no recorded sender device (written before 0337) hides nothing", () => {
    db.prepare(
      `INSERT INTO archive_key_shares
         (conversation_id, share_id, key_id, recipient_device_id, sender_user_id, sealed_share, created_at)
       VALUES ('g-1', 's-legacy', 'k-1', 'dev-A', 'carol', 'sealed', 1)`,
    ).run();
    // MUTATION: `s.sender_device_id IS NOT NULL` dropped — a share whose sender cannot be judged
    //   standing hides the want, and a later removal of its device never shows it.
    expect(visible()).toEqual(SHOWN);
  });

  it("a room's share is judged by the sender's standing in the PARENT group", () => {
    db.prepare(
      `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
       VALUES ('r-1', 'room-1', 'g-1', 'Room', 'H', 't')`,
    ).run();
    for (const u of ["A", CAROL]) member(u, "room-1");
    want("room-1", "k-room");
    share(CAROL, "pixel-carol", "s-r", "room-1", "k-room");
    expect(served("room-1")).toEqual([]);
    // Gone from the group, the room row left as it was: the group's standing is what counts.
    db.prepare(
      `UPDATE conversation_participants SET left_at = 't' WHERE user_id = 'carol' AND conversation_id = 'g-1'`,
    ).run();
    expect(served("room-1")).toEqual(["k-room"]);
  });
});

describe("what deletes a share nobody can ack", () => {
  it("a device's removal deletes the shares it sent and keeps its sibling's", () => {
    share(CAROL, "pixel-carol", "s-pixel");
    share(CAROL, "ios-carol", "s-ios", "g-1", "k-2");
    const purge = PURGES.get("purge pixel-carol");
    if (!purge) throw new Error("no purge vector for pixel-carol");
    run(purge);
    // MUTATION: the sender's delete dropped from oh.RevokePurgeOps — the removed device's share
    //   stays in dev-A's mailbox.
    expect(db.prepare(`SELECT share_id FROM archive_key_shares ORDER BY share_id`).all()).toEqual([
      { share_id: "s-ios" },
    ]);
  });

  it("a vanish deletes every share its devices sent, and nobody else's", () => {
    share(VANISHED, "ios-phone", "s-gone");
    share(CAROL, "ios-carol", "s-kept", "g-1", "k-2");
    run([{ ...VANISH_SHARES, args: [VANISHED] }]);
    // MUTATION: the vanish's delete dropped — its share hides k-1's want from every holder.
    expect(db.prepare(`SELECT share_id FROM archive_key_shares ORDER BY share_id`).all()).toEqual([
      { share_id: "s-kept" },
    ]);
    expect(served()).toEqual(["k-1"]);
  });
});
