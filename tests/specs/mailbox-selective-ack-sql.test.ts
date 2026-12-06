/**
 * The mailbox's selective acknowledgement, EXECUTED.
 *
 * The Go tests of `mailbox-ack`, `mailbox-pull` and `mailbox-prune` write the statements they
 * send to tests/vectors; these run them on SQLite with db/schema.server.sql:
 *
 *   - an ack deletes its window but the held seqs, and the released seqs, of its own mailbox;
 *   - an ack never deletes a held seq, and a later ack (another window) never touches it;
 *   - a held deposit is read again by its seq; once the retention pruned it, it is missing and
 *     below `pruned_below`, which is what the device names "pruned";
 *   - a door's stored count (`mailbox_door_stored`, the re-check's N2): charged where a deposit
 *     landed, refunded by the ack and the prune by the deposits STILL THERE before their delete
 *     (so the same ack twice, or an ack racing the prune, refunds once), cleaned at zero.
 *     The refund list ([{m, s, t}]) is what `oh.DoorStoredRefundList` builds from the read rows;
 *   - the same counter in SIZE CLASSES: charged the deposit's k, refunded the k of
 *     the rows deleted; the commit's insert holds every room in deposits AND classes, so one door
 *     keeps 1,024 eight-class deposits, not 4,096; a ring's start or end, judged against the
 *     rooms raised by the reserve, still lands in a full mailbox and a full door, and no other
 *     deposit does;
 *   - one door's rings take at most its share of a full mailbox's reserve:
 *     a ring is charged to its door's RING counter, the door's room sums both counters, and past
 *     the mailbox's own bound a ring lands only while its door's stored rings fit the share.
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
const ACK = vector("mailbox-ack").find(e => e.name === "delete acked")!.sql;
const HELD = vector("mailbox-pull-held").find(e => e.name === "held")!.sql;
const ACK_OPS = vector("mailbox-ack");
const ACK_ROWS = ACK_OPS.find(e => e.name === "acked rows")!.sql;
const REFUND = ACK_OPS.find(e => e.name === "refund door")!.sql;
const CLEAN = ACK_OPS.find(e => e.name === "clean doors")!.sql;
const CHARGE = vector("mailbox-deposit").find(e => e.name === "charge door")!.sql;
const PRUNE = vector("mailbox-prune");
const BATCH = PRUNE.find(e => e.name === "deposit batch")!.sql;
const ADVANCE = PRUNE.find(e => e.name === "advance pruned_below")!.sql;
const BELOW = PRUNE.find(e => e.name === "delete below the line")!.sql;

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  for (const m of ["m", "o"]) {
    db.prepare(`INSERT INTO mailbox_seq (mailbox_id, next_seq) VALUES (?, 21)`).run(m);
    for (let s = 1; s <= 20; s++) {
      db.prepare(
        `INSERT INTO deposits (mailbox_id, seq, deposit_id, blob, size_class, deposited_min)
         VALUES (?, ?, ?, 'b', 1, ?)`,
      ).run(m, s, `${m}${s}`, 1000 + s);
    }
  }
});
afterEach(() => db.close());

const ack = (after: number, through: number, held: number[], release: number[]) =>
  Number(
    db
      .prepare(ACK)
      .run("m", after, through, JSON.stringify(held), JSON.stringify(release), through, "m")
      .changes,
  );
const left = (m = "m") =>
  (
    db.prepare(`SELECT seq FROM deposits WHERE mailbox_id = ? ORDER BY seq`).all(m) as Array<{
      seq: number;
    }>
  ).map(r => r.seq);
/** The prune's batch as mailbox-prune runs it: read, then the commit driven by what was read. */
const prune = (
  cutoff: number,
  limit: number,
  tagOf: (m: string, s: number) => string | null = () => null,
) => {
  const rows = db.prepare(BATCH).all(cutoff, limit) as Array<{ mailbox_id: string; seq: number }>;
  const at = JSON.stringify(rows.map(r => ({ m: r.mailbox_id, s: r.seq })));
  const list = JSON.stringify(
    rows
      .map(r => ({ m: r.mailbox_id, s: r.seq, t: tagOf(r.mailbox_id, r.seq) }))
      .filter(r => r.t !== null),
  );
  db.prepare(REFUND).run(list, list, list);
  db.prepare(ADVANCE).run(at, at);
  const n = Number(db.prepare(BELOW).run(at).changes);
  db.prepare(CLEAN).run(list);
  return n;
};
const held = (seqs: number[]) =>
  (db.prepare(HELD).all("m", JSON.stringify(seqs)) as Array<{ seq: number }>).map(r => r.seq);

describe("mailbox.ack: the window but the held", () => {
  it("deletes (after, through] but the held, of this mailbox alone", () => {
    // MUTATION: `seq <= ?` alone — the held 12 and 14 go with the window and are lost.
    expect(ack(10, 15, [12, 14], [])).toBe(3);
    expect(left()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 17, 18, 19, 20]);
    expect(left("o")).toHaveLength(20);
  });

  it("a later window never touches a held seq below it; a release deletes it", () => {
    ack(0, 10, [3, 7], []);
    expect(left().slice(0, 3)).toEqual([3, 7, 11]);
    // A held deposit never blocks what came after it: the next window goes.
    ack(10, 20, [], []);
    expect(left()).toEqual([3, 7]);
    // MUTATION: the release ignored — a settled held deposit is kept for its whole retention.
    expect(ack(20, 20, [], [7])).toBe(1);
    expect(left()).toEqual([3]);
  });

  it("an ack past the mailbox's position deletes nothing, whatever it lists", () => {
    // MUTATION: the commit's own check dropped — the next deposits deleted as they land.
    expect(Number(db.prepare(ACK).run("m", 15, 21, "[]", "[1]", 21, "m").changes)).toBe(0);
    expect(left()).toHaveLength(20);
  });
});

describe("mailbox.pull {seqs}: a held deposit read again", () => {
  it("reads the asked seqs of this mailbox; a pruned one is missing and below the line", () => {
    ack(0, 20, [2, 9], []);
    expect(held([2, 9])).toEqual([2, 9]);
    // The retention takes everything deposited before minute 1005 (seqs 1..4): the held 2 with it.
    prune(1005, 100);
    const line = (
      db.prepare(`SELECT pruned_below FROM mailbox_seq WHERE mailbox_id = 'm'`).get() as {
        pruned_below: number;
      }
    ).pruned_below;
    // MUTATION: the line not moved past a held seq — its absence reads as "deleted by an ack".
    expect(held([2, 9])).toEqual([9]);
    expect(line).toBeGreaterThan(2);
  });
});

describe("a door's stored count: charged where a deposit landed, refunded once by what deletes it", () => {
  /** Doors A and B of one contact: seqs 1-10 through A, 11-20 through B, in mailbox m. */
  const tagOf = (m: string, seq: number) => (m === "m" ? (seq <= 10 ? "tagA" : "tagB") : "tagO");
  const counters = () =>
    Object.fromEntries(
      (
        db
          .prepare(`SELECT door_tag, stored FROM mailbox_door_stored WHERE mailbox_id = 'm'`)
          .all() as Array<{ door_tag: string; stored: number }>
      ).map(r => [r.door_tag, r.stored]),
    );
  const ackWithRefund = (after: number, through: number, heldSeqs: number[], release: number[]) => {
    const h = JSON.stringify(heldSeqs);
    const r = JSON.stringify(release);
    const rows = db.prepare(ACK_ROWS).all("m", "m", after, through, h, r) as Array<{
      mailbox_id: string;
      seq: number;
    }>;
    const list = JSON.stringify(
      rows.map(x => ({ m: x.mailbox_id, s: x.seq, t: tagOf("m", x.seq) })),
    );
    db.exec("BEGIN");
    db.prepare(REFUND).run(list, list, list);
    const n = Number(db.prepare(ACK).run("m", after, through, h, r, through, "m").changes);
    db.prepare(CLEAN).run(list);
    db.exec("COMMIT");
    return n;
  };
  beforeEach(() => {
    // The counters as the deposits' commits left them: the charge statement, where each landed.
    db.exec(`DELETE FROM deposits`);
    db.exec(`UPDATE mailbox_seq SET next_seq = 1`);
    for (const m of ["m", "o"]) {
      for (let s = 1; s <= 20; s++) {
        db.prepare(
          `INSERT INTO deposits (mailbox_id, seq, deposit_id, blob, size_class, deposited_min)
           VALUES (?, ?, ?, 'b', 1, ?)`,
        ).run(m, s, `${m}${s}`, 1000 + s);
        // The charge runs between the insert and the move of the position, as the commit orders it.
        db.prepare(CHARGE).run(m, tagOf(m, s), 1, m, `${m}${s}`);
        db.prepare(`UPDATE mailbox_seq SET next_seq = next_seq + 1 WHERE mailbox_id = ?`).run(m);
      }
    }
  });

  it("charges each landing to its own door's counter, and nothing where no deposit landed", () => {
    // MUTATION: one counter per mailbox — a contact's two doors share one bound.
    expect(counters()).toEqual({ tagA: 10, tagB: 10 });
    // A request that inserted nothing (the deposit at the head is another's id): no charge.
    db.prepare(CHARGE).run("m", "tagA", 1, "m", "not-landed");
    expect(counters()).toEqual({ tagA: 10, tagB: 10 });
    // A request racing another under the SAME id: the first landed m20 and
    // moved the position; the second's insert selected nothing (the gate moved), so the head is
    // the first's deposit. The second commit charges nothing for it.
    // MUTATION: `d.seq = s.next_seq - 1` after the move — the racing duplicate charges the door a
    //   unit no deposit stands behind, never refunded.
    db.prepare(CHARGE).run("m", "tagB", 1, "m", "m20");
    expect(counters()).toEqual({ tagA: 10, tagB: 10 });
  });

  it("an ack refunds each door its own deleted deposits, the held ones not, and the same ack again nothing", () => {
    // Window (0, 12] but 3 and 11 held: A loses 9 (1-10 but 3), B loses 1 (12).
    expect(ackWithRefund(0, 12, [3, 11], [])).toBe(10);
    // MUTATION: refunded after the delete — the counts never come down.
    // MUTATION: the held seqs refunded — a held deposit's door reads as emptier than it is.
    expect(counters()).toEqual({ tagA: 1, tagB: 9 });
    // MUTATION: refunded by the read rather than by the rows still there — a repeated ack drains
    //   the counters below what is stored.
    expect(ackWithRefund(0, 12, [3, 11], [])).toBe(0);
    expect(counters()).toEqual({ tagA: 1, tagB: 9 });
    // Releasing 3 empties A: its counter is cleaned away.
    expect(ackWithRefund(12, 12, [], [3])).toBe(1);
    expect(counters()).toEqual({ tagB: 9 });
  });

  it("the prune refunds what it removes, and an ack racing it refunds nothing twice", () => {
    // Deposited before minute 1006: seqs 1-5 of both mailboxes.
    expect(prune(1006, 100, tagOf)).toBe(10);
    // MUTATION: the prune not refunding — a contact whose deposits aged out stays shut out.
    expect(counters()).toEqual({ tagA: 5, tagB: 10 });
    // An ack of the window naming what the prune already took refunds only what it deletes.
    expect(ackWithRefund(0, 7, [], [])).toBe(2);
    expect(counters()).toEqual({ tagA: 3, tagB: 10 });
  });
});

describe("the refund and the clean find their counters by key", () => {
  const plan = (sql: string, ...args: string[]) =>
    (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>)
      .map(r => r.detail)
      .join("\n");

  it("never scans the namespace's counters, and lowers only the listed ones among 200,000", () => {
    db.exec("BEGIN");
    const put = db.prepare(
      `INSERT INTO mailbox_door_stored (mailbox_id, door_tag, stored, classes) VALUES (?, ?, 1, 1)`,
    );
    for (let i = 0; i < 200_000; i++) put.run(`x${i % 5000}`, `t${i}`);
    db.exec("COMMIT");
    db.prepare(`INSERT INTO mailbox_door_stored VALUES ('m', 'tagA', 2, 2)`).run();
    const list = JSON.stringify([
      { m: "m", s: 1, t: "tagA" },
      { m: "m", s: 2, t: "tagA" },
    ]);
    // MUTATION: `WHERE EXISTS (SELECT 1 FROM json_each(?) …)` — SCAN mailbox_door_stored, every
    //   counter of the namespace walked against the list in every ack and prune batch.
    for (const p of [plan(REFUND, list, list, list), plan(CLEAN, list)].map(
      x => x.split("\n")[0],
    )) {
      expect(p).toMatch(/SEARCH mailbox_door_stored USING (COVERING )?INDEX/);
      expect(p).not.toMatch(/SCAN mailbox_door_stored/);
    }
    // An empty list (an ack with nothing stored through a counted door) touches nothing.
    expect(plan(REFUND, "[]", "[]", "[]")).not.toMatch(/SCAN mailbox_door_stored/);
    const t0 = Date.now();
    db.prepare(REFUND).run(list, list, list);
    db.prepare(`DELETE FROM deposits WHERE mailbox_id = 'm' AND seq IN (1, 2)`).run();
    db.prepare(CLEAN).run(list);
    expect(Date.now() - t0).toBeLessThan(500);
    expect(
      db.prepare(`SELECT COUNT(*) AS n FROM mailbox_door_stored WHERE mailbox_id = 'm'`).get(),
    ).toEqual({ n: 0 });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM mailbox_door_stored`).get()).toEqual({
      n: 200_000,
    });
  });
});

describe("the doors no contact holds alone keep one bound together", () => {
  const INSERT = vector("mailbox-deposit").find(e => e.name === "insert deposit")!.sql;
  it("counts them from an index range, never the mailbox's rows and blobs", () => {
    const shared =
      /\(SELECT COUNT\(\*\) < \? AND COALESCE\(SUM\(size_class\), 0\) \+ \? <= \?\s+FROM deposits WHERE mailbox_id = \? AND door_kind IN \('intro', 'qr'\)\)/;
    // MUTATION: the shared room not held in the insert — strangers take the mailbox, door by door.
    expect(INSERT).toMatch(shared);
    const plan = (
      db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT COUNT(*), SUM(size_class) FROM deposits WHERE mailbox_id = ? AND door_kind IN ('intro', 'qr')`,
        )
        .all("m") as Array<{ detail: string }>
    )
      .map(r => r.detail)
      .join("\n");
    // MUTATION: no index (server 0270, with the classes 0275) — every intro deposit walks the
    //   mailbox's rows past their blobs.
    expect(plan).toMatch(/COVERING INDEX idx_deposits_room/);
    // The mailbox's own count and class sum, read in every deposit's commit, from the same index.
    const boxPlan = (
      db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT COUNT(*), SUM(size_class) FROM deposits WHERE mailbox_id = ?`,
        )
        .all("m") as Array<{ detail: string }>
    )
      .map(r => r.detail)
      .join("\n");
    // MUTATION: no size_class in the index (0275) — the class sum walks the rows past their blobs.
    expect(boxPlan).toMatch(/COVERING INDEX idx_deposits_room/);
    db.prepare(`UPDATE deposits SET door_kind = 'intro' WHERE mailbox_id = 'm' AND seq <= 3`).run();
    db.prepare(`UPDATE deposits SET door_kind = 'qr' WHERE mailbox_id = 'm' AND seq = 4`).run();
    expect(
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM deposits WHERE mailbox_id = ? AND door_kind IN ('intro', 'qr')`,
        )
        .get("m"),
    ).toEqual({ n: 4 });
  });
});

describe("a door's counter in size classes", () => {
  const classes = () =>
    Object.fromEntries(
      (
        db
          .prepare(
            `SELECT door_tag, stored, classes FROM mailbox_door_stored WHERE mailbox_id = 'm'`,
          )
          .all() as Array<{ door_tag: string; stored: number; classes: number }>
      ).map(r => [r.door_tag, [r.stored, r.classes]]),
    );
  beforeEach(() => {
    // Seqs 1-10 of m through door A, each of 8 classes; 11-20 through B, of 1 class.
    db.exec(`DELETE FROM deposits`);
    db.exec(`UPDATE mailbox_seq SET next_seq = 1`);
    for (let s = 1; s <= 20; s++) {
      const k = s <= 10 ? 8 : 1;
      db.prepare(
        `INSERT INTO deposits (mailbox_id, seq, deposit_id, blob, size_class, deposited_min)
         VALUES ('m', ?, ?, 'b', ?, ?)`,
      ).run(s, `m${s}`, k, 1000 + s);
      db.prepare(CHARGE).run("m", s <= 10 ? "tagA" : "tagB", k, "m", `m${s}`);
      db.prepare(`UPDATE mailbox_seq SET next_seq = next_seq + 1 WHERE mailbox_id = 'm'`).run();
    }
  });
  const refundAck = (after: number, through: number) => {
    const rows = db.prepare(ACK_ROWS).all("m", "m", after, through, "[]", "[]") as Array<{
      seq: number;
    }>;
    const list = JSON.stringify(
      rows.map(x => ({ m: "m", s: x.seq, t: x.seq <= 10 ? "tagA" : "tagB" })),
    );
    db.prepare(REFUND).run(list, list, list);
    const n = Number(db.prepare(ACK).run("m", after, through, "[]", "[]", through, "m").changes);
    db.prepare(CLEAN).run(list);
    return n;
  };

  it("charges each landing its k and refunds the k of the rows deleted, once", () => {
    // MUTATION: charged one class whatever k — door A reads 10 classes and keeps 80.
    expect(classes()).toEqual({ tagA: [10, 80], tagB: [10, 10] });
    // Ten eight-class deposits acked free 80 classes; door B's two free 2.
    expect(refundAck(0, 12)).toBe(12);
    // MUTATION: the classes refunded by one per deposit — A keeps 70 classes it no longer holds.
    expect(classes()).toEqual({ tagB: [8, 8] });
    // The same ack again refunds nothing: the counter never goes below what is stored.
    expect(refundAck(0, 12)).toBe(0);
    expect(classes()).toEqual({ tagB: [8, 8] });
  });

  it("the prune refunds the classes of what it removes", () => {
    const rows = db.prepare(BATCH).all(1004, 100) as Array<{ mailbox_id: string; seq: number }>;
    const at = JSON.stringify(rows.map(r => ({ m: r.mailbox_id, s: r.seq })));
    const list = JSON.stringify(rows.map(r => ({ m: r.mailbox_id, s: r.seq, t: "tagA" })));
    db.prepare(REFUND).run(list, list, list);
    db.prepare(ADVANCE).run(at, at);
    expect(Number(db.prepare(BELOW).run(at).changes)).toBe(3);
    db.prepare(CLEAN).run(list);
    // MUTATION: the prune lowering the count alone — a pruned door's class room stays taken.
    expect(classes()).toEqual({ tagA: [7, 56], tagB: [10, 10] });
  });
});

describe("the rooms the deposit's commit holds, in deposits and in classes", () => {
  const VEC = vector("mailbox-deposit");
  const INSERT = VEC.find(e => e.name === "insert deposit")!.sql;
  const INSERT_RING = VEC.find(e => e.name === "insert ring")!.sql;
  const INSERT_RING_END = VEC.find(e => e.name === "insert ring end")!.sql;
  const BUMP = VEC.find(e => e.name === "move position")!.sql;
  // The figures of oramahost/mailboxbudget.go (held there by TestMailboxRooms_…).
  const ROOMS = {
    mailboxDeposits: 100_000,
    mailboxClasses: 131_072,
    doorDeposits: 4_096,
    doorClasses: 8_192,
    sharedDeposits: 4_096,
    sharedClasses: 8_192,
    // The mailbox's own bound and one door's share of the reserve (RingReserveDoor*).
    baseMailboxDeposits: 100_000,
    baseMailboxClasses: 131_072,
    shareDeposits: 16,
    shareClasses: 16,
  };
  const RESERVE = 64;
  const SHARE = 16;
  const RING_ROOMS = {
    ...ROOMS,
    mailboxDeposits: ROOMS.mailboxDeposits + RESERVE,
    mailboxClasses: ROOMS.mailboxClasses + RESERVE,
    doorDeposits: ROOMS.doorDeposits + RESERVE,
    doorClasses: ROOMS.doorClasses + RESERVE,
  };
  const NOW = 29_000_000;
  let n = 0;
  beforeEach(() => {
    db.exec(`DELETE FROM deposits`);
    db.exec(`UPDATE mailbox_seq SET next_seq = 1`);
    db.prepare(
      `INSERT INTO mailboxes (mailbox_id, user_id, device_id, created_min) VALUES ('m', 'u', 'dev', 1)`,
    ).run();
    for (const [door, kind] of [
      ["dA", "contact"],
      ["dB", "contact"],
      ["dC", "contact"],
      ["dD", "contact"],
      ["dE", "contact"],
      ["dI", "intro"],
    ]) {
      db.prepare(
        `INSERT INTO mailbox_doors (door_id, user_id, kind, issued_by_device, cap_id, issued_min, expires_min, rings)
         VALUES (?, 'u', ?, 'dev', ?, 1, ?, 1)`,
      ).run(door, kind, `cap-${door}`, NOW + 1000);
    }
  });
  /** One deposit through `door` as mailbox-deposit's commit runs it: insert, charge, move. */
  const deposit = (
    door: string,
    k: number,
    opts: { kind?: string; ring?: "start" | "end"; rooms?: typeof ROOMS } = {},
  ) => {
    const kind = opts.kind ?? "contact";
    const r = opts.rooms ?? ROOMS;
    const id = `x${++n}`;
    const tag = `tag-${door}`;
    const ringTag = `ringtag-${door}`;
    const args: Array<string | number> = [
      "m",
      id,
      "b",
      k,
      NOW,
      kind,
      "refund",
      "m",
      door,
      `cap-${door}`,
      kind,
      NOW,
      "m",
      door,
      "",
      "",
      "",
      5,
      10,
      NOW,
      r.mailboxDeposits,
      k,
      r.mailboxClasses,
      "m",
      "m",
      tag,
      ringTag,
      r.doorDeposits,
      k,
      r.doorClasses,
      kind,
      r.sharedDeposits,
      k,
      r.sharedClasses,
      "m",
      `dep:${door}`,
      0,
      600,
      `dep:${door}`,
      0,
      2400,
    ];
    let sql = INSERT;
    // A ring's share of the reserve (ringShareCond): the mailbox's own bound, then the door's
    // ring counter against the share.
    const share = [
      r.baseMailboxDeposits,
      k,
      r.baseMailboxClasses,
      "m",
      "m",
      ringTag,
      r.shareDeposits,
      k,
      r.shareClasses,
    ];
    if (opts.ring === "start") {
      sql = INSERT_RING;
      args.push(door, "m", `ring:${door}:m`, 0, 20, "ringm:m", 0, 60, ...share);
    } else if (opts.ring === "end") {
      sql = INSERT_RING_END;
      args.push(door, `ringe:${door}:m`, 0, 40, "ringem:m", 0, 120, ...share);
    }
    const landed = Number(db.prepare(sql).run(...args).changes) === 1;
    // A ring is charged to its door's ring counter, every other deposit to the door's own.
    db.prepare(CHARGE).run("m", opts.ring ? ringTag : tag, k, "m", id);
    db.prepare(BUMP).run("m", id);
    return landed;
  };
  /** What the door keeps stored in the mailbox: its deposits' and its rings' counters together. */
  const stored = (door: string) =>
    db
      .prepare(
        `SELECT SUM(stored) AS stored, SUM(classes) AS classes FROM mailbox_door_stored
          WHERE mailbox_id = 'm' AND door_tag IN (?, ?) HAVING COUNT(*) > 0`,
      )
      .get(`tag-${door}`, `ringtag-${door}`) as { stored: number; classes: number } | undefined;
  const ringsStored = (door: string) =>
    (
      db
        .prepare(`SELECT stored FROM mailbox_door_stored WHERE mailbox_id = 'm' AND door_tag = ?`)
        .get(`ringtag-${door}`) as { stored: number } | undefined
    )?.stored ?? 0;

  it("one door keeps 1,024 eight-class deposits, and the next is refused with 1,024 stored", () => {
    db.exec("BEGIN");
    for (let i = 0; i < 1024; i++) expect(deposit("dA", 8)).toBe(true);
    db.exec("COMMIT");
    expect(stored("dA")).toEqual({ stored: 1024, classes: 8192 });
    // MUTATION: the door's class room not held — one door keeps 4,096 × 8 classes, 256 MiB.
    expect(deposit("dA", 8)).toBe(false);
    expect(deposit("dA", 1)).toBe(false);
    expect(stored("dA")).toEqual({ stored: 1024, classes: 8192 });
    // Another door of the same contact has its own room.
    expect(deposit("dB", 8)).toBe(true);
  });

  it("a deposit that would cross the class bound is refused though one class is left short of it", () => {
    db.exec("BEGIN");
    for (let i = 0; i < 1023; i++) deposit("dA", 8);
    for (let i = 0; i < 7; i++) deposit("dA", 1);
    db.exec("COMMIT");
    expect(stored("dA")).toEqual({ stored: 1030, classes: 8191 });
    // MUTATION: `classes < ?` instead of `classes + k <= ?` — an eight-class deposit takes the door to 8,199.
    expect(deposit("dA", 8)).toBe(false);
    expect(deposit("dA", 1)).toBe(true);
  });

  it("the mailbox's class room binds across doors, and the intro and QR doors' room together", () => {
    // The mailbox's room, made small to reach: the commit binds it like any figure.
    const small = { ...ROOMS, mailboxClasses: 20 };
    expect(deposit("dA", 8, { rooms: small })).toBe(true);
    expect(deposit("dB", 8, { rooms: small })).toBe(true);
    // MUTATION: the mailbox's room in deposits only — 3 deposits of 8 pass a 20-class mailbox.
    expect(deposit("dA", 8, { rooms: small })).toBe(false);
    expect(deposit("dB", 4, { rooms: small })).toBe(true);
    const sharedSmall = { ...ROOMS, sharedClasses: 10 };
    expect(deposit("dI", 8, { kind: "intro", rooms: sharedSmall })).toBe(true);
    // MUTATION: the shared room in deposits only — strangers' large deposits pass it.
    expect(deposit("dI", 8, { kind: "intro", rooms: sharedSmall })).toBe(false);
    // A contact's door is not held to the shared room.
    expect(deposit("dA", 8, { rooms: sharedSmall })).toBe(true);
  });

  it("a ring's start and end land in a full door and a full mailbox, within the reserve alone", () => {
    const fullDoor = { ...ROOMS, doorDeposits: 2 };
    const ringRooms = { ...RING_ROOMS, doorDeposits: 2 + RESERVE };
    deposit("dA", 1, { rooms: fullDoor });
    deposit("dA", 1, { rooms: fullDoor });
    // The door is full: a deposit is refused…
    expect(deposit("dA", 1, { rooms: fullDoor })).toBe(false);
    // …a ring's start and its end still land (MUTATION: no reserve — the call never rings).
    expect(deposit("dA", 1, { ring: "start", rooms: ringRooms })).toBe(true);
    expect(deposit("dA", 1, { ring: "end", rooms: ringRooms })).toBe(true);
    // The rings took reserve room, never the door's: a plain deposit is still refused.
    expect(deposit("dA", 1, { rooms: fullDoor })).toBe(false);
    db.exec("BEGIN");
    for (let i = 0; i < RESERVE - 2; i++) deposit("dA", 1, { ring: "start", rooms: ringRooms });
    db.exec("COMMIT");
    expect(stored("dA")?.stored).toBe(2 + RESERVE);
    // The 65th ring does not land: the reserve is bounded.
    expect(deposit("dA", 1, { ring: "start", rooms: ringRooms })).toBe(false);
  });

  it("a full mailbox takes rings within the reserve's classes, and nothing else", () => {
    const fullBox = { ...ROOMS, mailboxClasses: 10, baseMailboxClasses: 10 };
    // Each door's share as large as the reserve here: this case is about the reserve's own bound.
    const ringBox = {
      ...RING_ROOMS,
      mailboxClasses: 10 + RESERVE,
      baseMailboxClasses: 10,
      shareClasses: RESERVE,
    };
    expect(deposit("dA", 8, { rooms: fullBox })).toBe(true);
    expect(deposit("dB", 2, { rooms: fullBox })).toBe(true);
    expect(deposit("dB", 1, { rooms: fullBox })).toBe(false);
    // Eight rings of the largest class fill the reserve's 64 classes; the ninth does not land.
    db.exec("BEGIN");
    for (let i = 0; i < RESERVE / 8; i++)
      expect(deposit("dB", 8, { ring: "start", rooms: ringBox })).toBe(true);
    db.exec("COMMIT");
    // MUTATION: the reserve in deposits only — rings of 8 classes take 64 × 8 past a full mailbox.
    expect(deposit("dB", 8, { ring: "end", rooms: ringBox })).toBe(false);
    expect(deposit("dB", 1, { rooms: fullBox })).toBe(false);
  });

  it("one door's rings take at most its share of a full mailbox's reserve; the others still ring", () => {
    const fullBox = { ...ROOMS, mailboxClasses: 10, baseMailboxClasses: 10 };
    const ringBox = { ...RING_ROOMS, mailboxClasses: 10 + RESERVE, baseMailboxClasses: 10 };
    expect(deposit("dE", 8, { rooms: fullBox })).toBe(true);
    expect(deposit("dE", 2, { rooms: fullBox })).toBe(true);
    // One door rings the full mailbox again and again (its hourly budget is 60 deposits).
    db.exec("BEGIN");
    for (let i = 0; i < SHARE; i++)
      expect(deposit("dA", 1, { ring: i % 2 ? "end" : "start", rooms: ringBox })).toBe(true);
    db.exec("COMMIT");
    expect(ringsStored("dA")).toBe(SHARE);
    // MUTATION: the share not held — door A's 60 rings an hour take all 64 classes of the reserve.
    expect(deposit("dA", 1, { ring: "start", rooms: ringBox })).toBe(false);
    expect(deposit("dA", 1, { ring: "end", rooms: ringBox })).toBe(false);
    // Another contact's call still rings the same full mailbox.
    expect(deposit("dB", 1, { ring: "start", rooms: ringBox })).toBe(true);
    // Four doors at their share fill the reserve: a fifth is held to its bound.
    db.exec("BEGIN");
    for (let i = 1; i < SHARE; i++) deposit("dB", 1, { ring: "start", rooms: ringBox });
    for (const d of ["dC", "dD"])
      for (let i = 0; i < SHARE; i++)
        expect(deposit(d, 1, { ring: "start", rooms: ringBox })).toBe(true);
    db.exec("COMMIT");
    expect(deposit("dE", 1, { ring: "start", rooms: ringBox })).toBe(false);
  });

  it("the share is of the reserve alone: a mailbox under its own bound takes a door's rings past it", () => {
    // MUTATION: the share held whatever the mailbox holds — a contact whose rings wait on an
    //   absent device stops ringing a mailbox that has room.
    db.exec("BEGIN");
    for (let i = 0; i < SHARE + 4; i++)
      expect(deposit("dA", 1, { ring: "start", rooms: RING_ROOMS })).toBe(true);
    db.exec("COMMIT");
    expect(ringsStored("dA")).toBe(SHARE + 4);
    // The door's rings count in its own room with its deposits.
    expect(stored("dA")).toEqual({ stored: SHARE + 4, classes: SHARE + 4 });
  });
});
