/**
 * The conversations an own device's key package left owed (`archive_open_owed`) are asked again
 * on every fact that may unblock their reconcile, never on a timer (`wireOwedArchiveOpens`); a
 * reconcile the server refuses for good settles its owed row (`settleOwedOpenRefused`).
 *
 * A reconcile settles its owed row only once it reaches its reopen step. One that returned or
 * failed before (the registration pending, the conversation not stored, its participant row
 * not confirmed by the server, a fetch that failed) waited until the next start.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { ChangeEmitter } from "@/infrastructure/db/changeEmitter";
import {
  ARCHIVE_PACKAGE_APPLIED,
  OWN_DEVICE_REGISTERED,
  settleOwedOpenRefused,
  wireOwedArchiveOpens,
  type OwedOpenTrigger,
} from "@/infrastructure/delivery/archiveKeysDelivery";
import { RESTORE_SNAPSHOT_FINISHED } from "@/data/repositories/AccountRestoreRepository";
import { logger } from "@/infrastructure/logger";

beforeEach(() => jest.spyOn(logger, "info").mockImplementation(() => undefined));
afterEach(() => jest.restoreAllMocks());

const settle = () => new Promise<void>(r => setTimeout(r, 0));

function rig(initial: string[]) {
  const emitter = new ChangeEmitter();
  const owed = { list: [...initial] };
  /** Each read the wiring made: `list` the whole sorted list, `one:<id>` a lookup by key. */
  const reads: string[] = [];
  /** Held open while set: a read in flight, for a part to land under. */
  const gate: { next: Promise<void> | null } = { next: null };
  const asked: Array<[string, boolean]> = [];
  const arrived: string[] = [];
  const connected: Array<() => void> = [];
  const foreground: Array<() => void> = [];
  const jobs: Promise<unknown>[] = [];
  const wiring = wireOwedArchiveOpens({
    emitter,
    onConnected: fn => {
      connected.push(fn);
      return () => connected.splice(connected.indexOf(fn), 1);
    },
    onForeground: fn => {
      foreground.push(fn);
      return () => foreground.splice(foreground.indexOf(fn), 1);
    },
    listOwed: async () => {
      reads.push("list");
      const seen = [...owed.list];
      if (gate.next) await gate.next;
      return seen;
    },
    isOwed: async id => {
      reads.push(`one:${id}`);
      return owed.list.includes(id);
    },
    requestReconcile: (id, immediate) => void asked.push([id, immediate]),
    keyArrived: id => void arrived.push(id),
    run: (_l, work) => void jobs.push(work()),
  });
  const done = async () => {
    await settle();
    while (jobs.length > 0) await jobs.shift();
    await settle();
  };
  const take = () => asked.splice(0);
  return { emitter, owed, reads, gate, asked, arrived, connected, foreground, wiring, done, take };
}

describe("asked again on each fact that may unblock it", () => {
  it("boot and live: every owed conversation at once, in list order", async () => {
    const r = rig(["pinned", "new", "old"]);
    for (const trigger of ["boot", "live"] as OwedOpenTrigger[]) {
      r.wiring.requeue(trigger);
      await r.done();
      // MUTATION (live not asked): a reconcile refused before the account went live waits for
      //   the next start.
      expect(r.take()).toEqual([
        ["pinned", true],
        ["new", true],
        ["old", true],
      ]);
    }
    expect(r.arrived).toEqual([]);
  });

  it("a part landing: at once, each told its key arrived", async () => {
    const r = rig(["g-1"]);
    r.emitter.emitImmediate(ARCHIVE_PACKAGE_APPLIED);
    await r.done();
    expect(r.take()).toEqual([["g-1", true]]);
    expect(r.arrived).toEqual(["g-1"]);
  });

  it.each([
    [
      "the registration landing",
      (r: ReturnType<typeof rig>) => r.emitter.emitImmediate(OWN_DEVICE_REGISTERED),
    ],
    [
      "the snapshot finishing",
      (r: ReturnType<typeof rig>) => r.emitter.emitImmediate(RESTORE_SNAPSHOT_FINISHED),
    ],
    ["the socket connecting", (r: ReturnType<typeof rig>) => r.connected.forEach(fn => fn())],
    [
      "the app coming to the front",
      (r: ReturnType<typeof rig>) => r.foreground.forEach(fn => fn()),
    ],
  ])("%s: every owed conversation, through the reconcile's floor", async (_name, fire) => {
    const r = rig(["g-1", "g-2"]);
    fire(r);
    await r.done();
    // MUTATION (that fact not listened to): the open it blocked waits for the next start.
    expect(r.take()).toEqual([
      ["g-1", false],
      ["g-2", false],
    ]);
  });

  it("an owed conversation's row stored, or its participants changed: that one, while still owed", async () => {
    const r = rig(["g-1", "g-2"]);
    r.wiring.requeue("boot");
    await r.done();
    r.take();
    // MUTATION (the row not watched): a reconcile that found the conversation not stored waits.
    r.emitter.emitImmediate("conversation_meta_changed:g-2");
    await r.done();
    expect(r.take()).toEqual([["g-2", false]]);
    // MUTATION (the participants not watched): one blocked on an unconfirmed row waits.
    r.emitter.emitImmediate("participants_changed:g-1");
    await r.done();
    expect(r.take()).toEqual([["g-1", false]]);
    // Settled: no longer asked, and no longer watched.
    r.owed.list = ["g-2"];
    r.emitter.emitImmediate("participants_changed:g-1");
    await r.done();
    expect(r.take()).toEqual([]);
    r.emitter.emitImmediate("participants_changed:g-1");
    await r.done();
    expect(r.take()).toEqual([]);
  });

  it("one owed conversation's fact reads that one by its key, never the whole list", async () => {
    const r = rig(["g-1", "g-2"]);
    r.wiring.requeue("boot");
    await r.done();
    r.reads.splice(0);
    r.emitter.emitImmediate("conversation_meta_changed:g-1");
    await r.done();
    // MUTATION (the whole list per fact): every row change of an owed chat sorts the table again.
    expect(r.reads).toEqual(["one:g-1"]);
  });

  it("nothing owed: only a part landing reads again, and a part landing during a read is not lost", async () => {
    const r = rig([]);
    r.wiring.requeue("boot");
    await r.done();
    expect(r.reads.splice(0)).toEqual(["list"]);
    // The facts that happen all the time on every device read nothing while nothing is owed.
    r.wiring.requeue("live");
    r.connected.forEach(fn => fn());
    r.foreground.forEach(fn => fn());
    r.emitter.emitImmediate(OWN_DEVICE_REGISTERED);
    r.emitter.emitImmediate(RESTORE_SNAPSHOT_FINISHED);
    await r.done();
    // MUTATION (read on every fact): a write-connection turn per reconnect, for an empty table.
    expect(r.reads.splice(0)).toEqual([]);
    // A part lands: read, and asked.
    r.owed.list = ["g-1"];
    r.emitter.emitImmediate(ARCHIVE_PACKAGE_APPLIED);
    await r.done();
    expect(r.reads.splice(0)).toEqual(["list"]);
    expect(r.take()).toEqual([["g-1", true]]);
    // Owed now: the socket coming back reads again.
    r.connected.forEach(fn => fn());
    await r.done();
    expect(r.take()).toEqual([["g-1", false]]);
    // Settled; a read finds nothing, but a part lands while that read is in flight.
    r.owed.list = [];
    let release!: () => void;
    r.gate.next = new Promise(res => (release = res));
    r.foreground.forEach(fn => fn());
    await settle();
    r.owed.list = ["g-2"];
    r.gate.next = null;
    r.emitter.emitImmediate(ARCHIVE_PACKAGE_APPLIED);
    release();
    await r.done();
    expect(r.take()).toEqual([["g-2", true]]);
    // MUTATION (the empty read latched over the part): the reconnect skips g-2.
    r.connected.forEach(fn => fn());
    await r.done();
    expect(r.take()).toEqual([["g-2", false]]);
  });

  it("disposed: nothing more is asked", async () => {
    const r = rig(["g-1"]);
    r.wiring.requeue("boot");
    await r.done();
    r.take();
    r.wiring.dispose();
    r.emitter.emitImmediate(ARCHIVE_PACKAGE_APPLIED);
    r.emitter.emitImmediate("conversation_meta_changed:g-1");
    expect(r.connected).toEqual([]);
    await r.done();
    expect(r.take()).toEqual([]);
  });
});

describe("the snapshot finishing is told", () => {
  it("when the run finished, never when it failed", async () => {
    const { makeLocalDb } = await import("../helpers/localDb");
    const { noteRestoreSnapshot } = await import("@/data/repositories/AccountRestoreRepository");
    const f = await makeLocalDb();
    const told: string[] = [];
    f.emitter.on(RESTORE_SNAPSHOT_FINISHED, () => void told.push("finished"));
    await f.db.runInTransaction(tx => noteRestoreSnapshot(tx, "me", { atMs: 1, error: "X" }));
    await settle();
    expect(told).toEqual([]);
    await f.db.runInTransaction(tx => noteRestoreSnapshot(tx, "me", { atMs: 2, error: null }));
    await settle();
    // MUTATION (not emitted): an open blocked on rows the snapshot stores waits for the next start.
    expect(told).toEqual(["finished"]);
    await f.close();
  });
});

describe("a reconcile refused for good settles its owed row", () => {
  it("closed meanwhile or not a participant: settled; any other failure: kept", async () => {
    const settled: string[] = [];
    const s = async (id: string) => {
      settled.push(id);
      return true;
    };
    expect(await settleOwedOpenRefused("gone", "closed_meanwhile", s)).toBe(true);
    expect(await settleOwedOpenRefused("refused", "not_a_participant", s)).toBe(true);
    // MUTATION (settled on any failure): one failed fetch leaves the chat locked for good.
    expect(await settleOwedOpenRefused("offline", "failed", s)).toBe(false);
    expect(settled).toEqual(["gone", "refused"]);
  });
});

const root = readFileSync(join(__dirname, "../../src/infrastructure/CompositionRoot.ts"), "utf8");

describe("the app's wiring", () => {
  it("asked at boot once acting, when the account goes live, and settled on a refusal for good", () => {
    expect(root).toContain('onceActing(() => owedArchiveOpens.requeue("boot"));');
    // MUTATION (live not wired): see above.
    expect(root).toMatch(/owedArchiveOpens\.requeue\("live"\);\s*logger\.info\("infra\.live"\);/);
    expect(root).toMatch(
      /keyAsker\.failed\(conversationId\);[\s\S]{0,200}settleOwedOpenRefused\(conversationId, outcome,/,
    );
  });
});

describe("the reads, by key", () => {
  const plan = (raw: import("node:sqlite").DatabaseSync, sql: string, ...args: string[]) =>
    (raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>)
      .map(r => r.detail)
      .join("\n");

  it("the owed list joins each row by key, and one conversation is one lookup; both answer as before", async () => {
    const { makeTestDb } = await import("../helpers/sqlite");
    const { ArchiveKeyRepository, OPEN_OWED_SQL } =
      await import("@/data/repositories/ArchiveKeyRepository");
    const db = makeTestDb();
    try {
      const list = plan(db.raw, OPEN_OWED_SQL, "me");
      // MUTATION (a join off its key): every owed row walks the rooms, the chats or the pins.
      expect(list).toMatch(/SCAN o USING COVERING INDEX sqlite_autoindex_archive_open_owed_1/);
      expect(list).toMatch(/SEARCH r USING INDEX \S+ \(conversation_id=\?\)/);
      expect(list).toMatch(/SEARCH c USING INDEX \S+ \(conversation_id=\?\)/);
      expect(list).toMatch(/SEARCH p USING INDEX \S+ \(conversation_id=\? AND user_id=\?\)/);
      expect(list).not.toMatch(/SCAN (r|c|p)\b/);
      expect(
        plan(db.raw, `SELECT 1 AS n FROM archive_open_owed WHERE conversation_id = ?`, "x"),
      ).toMatch(/SEARCH archive_open_owed USING COVERING INDEX \S+ \(conversation_id=\?\)/);

      const repo = new ArchiveKeyRepository(db as never);
      const at = "2026-01-01T00:00:00.000Z";
      const conv = db.raw.prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at,
           updated_at, last_message_at) VALUES (?, 'group', 'me', ?, ?, ?)`,
      );
      conv.run("old", at, at, "2026-01-01T00:00:00.000Z");
      conv.run("new", at, at, "2026-02-01T00:00:00.000Z");
      conv.run("pinned", at, at, null);
      db.raw
        .prepare(
          `INSERT INTO conversation_pins (pin_id, conversation_id, user_id, pinned_at) VALUES ('p', 'pinned', 'me', ?)`,
        )
        .run(at);
      await db.runInTransaction(async tx => {
        for (const id of ["old", "new", "pinned"]) await repo.oweOpen(id, at, tx);
      });
      expect(await repo.listOpenOwed("me")).toEqual(["pinned", "new", "old"]);
      expect(await repo.isOpenOwed("new")).toBe(true);
      await db.runInTransaction(tx => repo.openSettled("new", tx));
      expect(await repo.isOpenOwed("new")).toBe(false);
      expect(await repo.listOpenOwed("me")).toEqual(["pinned", "old"]);
    } finally {
      db.close();
    }
  });

  it("the app reads them outside a transaction, through the write connection", () => {
    // MUTATION (in a transaction): BEGIN and COMMIT on the write connection around each read.
    expect(root).not.toMatch(/runInTransaction\(tx => archiveKeyRepo\.listOpenOwed/);
    expect(root).toMatch(
      /archiveKeyRepo\.listOpenOwed\(selfUserId, \{\s*getAll: \(sql, args\) => db\.getAllFresh/,
    );
    expect(root).toMatch(
      /archiveKeyRepo\.isOpenOwed\(conversationId, \{\s*get: \(sql, args\) => db\.getFresh/,
    );
  });
});
