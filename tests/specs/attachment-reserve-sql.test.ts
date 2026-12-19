/**
 * attachment.reserve's commit, EXECUTED (migration 0177).
 *
 * serverless/attachment-reserve/function_test.go holds the function's refusals
 * before its commit; these run the exact statements it commits — written to
 * tests/vectors/attachment-reserve-ops.json by
 * serverless/attachment-reserve/vectors_test.go, which fails when the code stops
 * producing them — against a real SQLite with db/schema.server.sql.
 *
 * Since migration 0246 a reservation is the stored object's padded
 * sealed size alone (ANCHFILE v2): 10 bytes of plaintext seal to 1105 (the 1 KiB floor), 25 MiB to
 * 26 745 281 (oh.SealedFileBytes), and the quota counts those.
 *
 * What it holds: the quota is judged IN the commit, against what is pinned and
 * the caller's other live reservations, so two reservations cannot each pass
 * against the same used amount; a reservation past its expiry counts for
 * nothing and is pruned; a refresh is the holder's only; and a bounded number of
 * anyone's expired rows go with each commit, so nothing needs a cron.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
/** The clock the vectors were made at (vectors_test.go `Host.ClockMs`). */
const NOW = 1792764000000;
const MiB = 1024 * 1024;
/** FREE's storage quota (STORAGE_QUOTA_BYTES.FREE), the limit the vectors carry. */
const FREE_QUOTA = 500 * MiB;

interface Op {
  kind: "exec" | "query";
  sql: string;
  args?: unknown[];
}
const VECTORS = Object.fromEntries(
  (
    JSON.parse(
      readFileSync(join(ROOT, "tests", "vectors", "attachment-reserve-ops.json"), "utf8"),
    ) as { name: string; ops: Op[] }[]
  ).map(v => [v.name, v.ops]),
);

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, created_seq)
           VALUES ('m1', 'c1', 'U', 'x', 't', 1), ('m2', 'c1', 'A', 'x', 't', 2)`);
});
afterEach(() => db.close());

type Rows = Record<string, unknown>[];
const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...(args as never[])) as Rows;

/** One commit, as the host runs it: the rows each statement changed. */
function run(ops: Op[]): number[] {
  const affected: number[] = [];
  db.exec("BEGIN");
  for (const op of ops)
    affected.push(Number(db.prepare(op.sql).run(...((op.args ?? []) as never[])).changes));
  db.exec("COMMIT");
  return affected;
}
/** Whether the commit recorded its reservation (its insert's rows_affected). */
const granted = (name: string) => run(VECTORS[name])[2] === 1;

/** A stored file of `bytes` on `messageId` (m1 is U's message, m2 is A's). */
function pinned(messageId: string, bytes: number, id = `pinned-${bytes}`) {
  db.prepare(
    `INSERT INTO message_attachments (attachment_id, message_id, attachment_type, file_id, file_size)
     VALUES (?, ?, 'FILE', 'QmPinned', ?)`,
  ).run(id, messageId, bytes);
}
/** The sealed size of a 25 MiB file (oh.SealedFileBytes): Padmé + tags. */
const SEALED_25_MIB = 26745281;

function reservation(id: string, userId: string, sealed: number, expiresAt: number) {
  db.prepare(
    `INSERT INTO attachment_reservations
       (attachment_id, user_id, sealed_bytes, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(id, userId, sealed, expiresAt, NOW - 1);
}
const reservations = () =>
  all(
    `SELECT attachment_id, user_id, sealed_bytes, expires_at FROM attachment_reservations ORDER BY attachment_id`,
  );

describe("attachment.reserve's commit", () => {
  test("records the reservation, live for its TTL, with the sealed size asked for", () => {
    expect(granted("U reserves att-x, 10 bytes")).toBe(true);
    const [r] = all(`SELECT * FROM attachment_reservations`);
    // MUTATION: a plaintext size kept beside it — what Padmé hides, in clear.
    expect(r).toEqual({
      attachment_id: "att-x",
      user_id: "U",
      sealed_bytes: 1105,
      expires_at: NOW + 7 * 24 * 3600 * 1000,
      created_at: NOW,
    });
    expect(Number(r.expires_at)).toBe(NOW + 7 * 24 * 3600 * 1000);
  });

  test("is refused, writing nothing, when what is pinned leaves no room", () => {
    pinned("m1", FREE_QUOTA - 5);
    expect(granted("U reserves att-x, 10 bytes")).toBe(false);
    expect(reservations()).toEqual([]);
  });

  test("counts a pinned file's measured thumbnail with it", () => {
    pinned("m1", FREE_QUOTA - 2000);
    // 1105 fits beside the file alone; not beside its 1000-byte thumbnail.
    db.exec(`UPDATE message_attachments SET thumbnail_size = 1000 WHERE message_id = 'm1'`);
    // MUTATION: the commit counting files alone — a thumbnail pinned past the quota.
    expect(granted("U reserves att-x, 10 bytes")).toBe(false);
    expect(reservations()).toEqual([]);
  });

  test("counts a group photo charged to the account for nothing: it is the group's", () => {
    db.prepare(
      `INSERT INTO avatar_files (cid, owner, size_bytes, charged_to) VALUES ('QmGroup', 'conversation:c1', ?, 'U')`,
    ).run(FREE_QUOTA);
    // MUTATION: the group photos back in the storage sum — the photo fills the quota.
    expect(granted("U reserves att-x, 10 bytes")).toBe(true);
  });

  test("counts another pinned account's files for nothing", () => {
    pinned("m2", FREE_QUOTA);
    expect(granted("U reserves att-x, 10 bytes")).toBe(true);
  });

  test("two reservations cannot each pass against the same used amount", () => {
    // 470 MiB pinned: room for one 25 MiB file, not for two.
    pinned("m1", 470 * MiB);
    expect(granted("U reserves att-x, 25 MiB")).toBe(true);
    // MUTATION: the caller's live reservations left out of the commit's sum —
    // the second passes against the pinned bytes alone, and both upload.
    expect(granted("U reserves att-y, 25 MiB")).toBe(false);
    expect(reservations().map(r => r.attachment_id)).toEqual(["att-x"]);
  });

  test("a reservation past its expiry counts for nothing, and goes", () => {
    pinned("m1", 470 * MiB);
    reservation("att-old", "U", SEALED_25_MIB, NOW);
    expect(granted("U reserves att-y, 25 MiB")).toBe(true);
    // MUTATION: no prune — expired rows pile up for good; no cron removes them.
    expect(reservations().map(r => r.attachment_id)).toEqual(["att-y"]);
  });

  test("a second ask for the same attachment refreshes it, and does not count itself", () => {
    pinned("m1", 470 * MiB);
    reservation("att-x", "U", SEALED_25_MIB, NOW + 10);
    // MUTATION: `r.attachment_id <> ?` dropped — the retry is refused for the
    // room its own earlier reservation holds.
    expect(granted("U reserves att-x, 25 MiB")).toBe(true);
    expect(reservations()).toEqual([
      {
        attachment_id: "att-x",
        user_id: "U",
        sealed_bytes: SEALED_25_MIB,
        expires_at: NOW + 7 * 24 * 3600 * 1000,
      },
    ]);
  });

  test("another account's reservation of the id is never overwritten", () => {
    reservation("att-x", "A", 7, NOW + 10);
    expect(granted("U reserves att-x, 10 bytes")).toBe(false);
    expect(reservations()).toEqual([
      { attachment_id: "att-x", user_id: "A", sealed_bytes: 7, expires_at: NOW + 10 },
    ]);
  });

  test("a bounded number of anyone's expired reservations go with it", () => {
    for (let i = 0; i < 70; i++) reservation(`gone-${String(i).padStart(2, "0")}`, "A", 1, NOW - i);
    reservation("live-a", "A", 1, NOW + 10);
    expect(granted("U reserves att-x, 10 bytes")).toBe(true);
    const left = reservations().map(r => String(r.attachment_id));
    // 64 of the 70 (oh.ReservationPruneBatch); the live one and U's stay.
    expect(left.filter(id => id.startsWith("gone-"))).toHaveLength(6);
    expect(left).toContain("live-a");
    expect(left).toContain("att-x");
  });
});
