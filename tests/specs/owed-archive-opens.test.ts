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
    listOwed: async () => [...owed.list],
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
  return { emitter, owed, asked, arrived, connected, foreground, wiring, done, take };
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

describe("the app's wiring", () => {
  const root = readFileSync(join(__dirname, "../../src/infrastructure/CompositionRoot.ts"), "utf8");
  it("asked at boot once acting, when the account goes live, and settled on a refusal for good", () => {
    expect(root).toContain('onceActing(() => owedArchiveOpens.requeue("boot"));');
    // MUTATION (live not wired): see above.
    expect(root).toMatch(/owedArchiveOpens\.requeue\("live"\);\s*logger\.info\("infra\.live"\);/);
    expect(root).toMatch(
      /keyAsker\.failed\(conversationId\);[\s\S]{0,200}settleOwedOpenRefused\(conversationId, outcome,/,
    );
  });
});
