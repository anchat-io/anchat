/**
 * A want of an own device is left to its hand-over's key package only on the device that will
 * send that package (`ownHandOverPendingOf`, `GroupLogDuties.paysNow`).
 *
 * Every device notes every sibling it has not seen as owed (`noteOwnDevices`), and only the
 * device that pays clears its row (`takeOwedSibling`): the admitting device within its window,
 * the primary after it, or at once for a device no approval added. "Owed here" alone stayed
 * true for ever on the new phone (every old sibling is owed on it), on a third device and on an
 * admitter past its window, and their archive wants for that sibling were never sealed.
 *
 * REAL: the duties, the group log store and the outbox over SQLite on each device.
 */
import { GroupLogStore } from "@/infrastructure/grouplog/GroupLogStore";
import {
  GroupLogDuties,
  SIBLING_POLL_WINDOW_MS,
  ownHandOverPendingOf,
} from "@/infrastructure/grouplog/wiring";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { ARCHIVE_KEYS_EVENT } from "@/core/use-cases/archive/handOverArchiveKey";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeLanedTestDb, type LanedTestDb } from "../helpers/localDb";

const SELF = "own";
const T0 = 10_000_000;
const PRIMARY = "dev-primary";
const ADMITTER = "dev-admitter";
const THIRD = "dev-third";
const NEW = "dev-new";
const ROSTER = [PRIMARY, ADMITTER, THIRD, NEW];

interface Device {
  db: LanedTestDb;
  cover: (deviceId: string) => Promise<boolean>;
  outbox: OutboxRepository;
}

const clock = { ms: T0 };
const opened: LanedTestDb[] = [];
afterEach(async () => {
  for (const db of opened.splice(0)) await db.close();
  clock.ms = T0;
});

/**
 * One device of the account, its roster noted at T0. `handed`: the siblings it already handed
 * (the old devices among themselves); every other one it has not seen is owed here.
 */
async function device(self: string, primary: boolean, handed: string[]): Promise<Device> {
  const db = await makeLanedTestDb();
  opened.push(db);
  const store = new GroupLogStore();
  await db.runInTransaction(async tx => {
    await store.noteOwnDevices(ROSTER, self, T0, tx);
    for (const d of handed) await store.takeOwedSibling(d, tx);
  });
  const duties = new GroupLogDuties({
    db,
    store,
    stack: {} as never,
    wallet: { prefetchDue: async () => ({ nextAtMs: T0 }) },
    wayBack: {} as never,
    peers: { dropPinnedNoticeDoors: async () => 0 },
    vanishedMembers: { pass: async () => undefined },
    roster: {
      deviceIds: () => ROSTER,
      isPrimary: () => primary,
      // The new phone was approved by the admitter; the old devices by nobody this roster names.
      admitterOf: (id: string) => (id === NEW ? ADMITTER : null),
    } as never,
    selfDeviceId: self,
    ownDeviceServes: async () => true,
    selfUserId: SELF,
    handOverProfile: async () => null,
    handOverArchiveKeys: async () => 0,
    nowMs: () => clock.ms,
    random: () => 0.5,
    setTimer: () => 0,
    clearTimer: () => undefined,
    run: () => undefined,
  });
  const outbox = new OutboxRepository(db as never, SELF);
  const cover = ownHandOverPendingOf({
    paysNow: id => duties.paysNow(id, { getAll: (sql, args) => db.getAllFresh(sql, args) }),
    hasUnsentPackageTo: id => outbox.hasUnsentDmControlTo(ARCHIVE_KEYS_EVENT, id),
  });
  return { db, cover, outbox };
}

const old = [PRIMARY, ADMITTER, THIRD];
const others = (self: string) => old.filter(d => d !== self);

/** Whom each device leaves to a package: every other device's wants it answers. */
async function covers(d: Device): Promise<string[]> {
  const out: string[] = [];
  for (const id of ROSTER) if (await d.cover(id)) out.push(id);
  return out;
}

describe("a want is left to the package only on the device that will send it", () => {
  it("within the admitter's window: the admitter alone leaves the new phone's wants to its package", async () => {
    const primary = await device(PRIMARY, true, others(PRIMARY));
    const admitter = await device(ADMITTER, false, others(ADMITTER));
    const third = await device(THIRD, false, others(THIRD));
    // The new phone has seen none of the old devices: every one is owed on it, for ever.
    const fresh = await device(NEW, false, []);
    clock.ms = T0 + 60_000;
    // MUTATION (today's rule, owed alone): the primary, the third device and the new phone
    //   leave the wants of a device they will never send a package to unanswered.
    expect(await covers(admitter)).toEqual([NEW]);
    expect(await covers(primary)).toEqual([]);
    expect(await covers(third)).toEqual([]);
    expect(await covers(fresh)).toEqual([]);
  });

  it("past the window: the admitter answers them, the primary is the one that pays", async () => {
    const primary = await device(PRIMARY, true, others(PRIMARY));
    const admitter = await device(ADMITTER, false, others(ADMITTER));
    const third = await device(THIRD, false, others(THIRD));
    const fresh = await device(NEW, false, []);
    clock.ms = T0 + SIBLING_POLL_WINDOW_MS + 1;
    expect(await covers(admitter)).toEqual([]);
    expect(await covers(primary)).toEqual([NEW]);
    expect(await covers(third)).toEqual([]);
    expect(await covers(fresh)).toEqual([]);
  });

  it("a package row still unsent to that device covers its wants; sent, it does not", async () => {
    const third = await device(THIRD, false, others(THIRD));
    clock.ms = T0 + 60_000;
    const row = await third.db.runInTransaction(tx =>
      third.outbox.enqueue(tx, {
        op: "dm.control",
        idempotency_key: "profile.keys:dev-new:handover:h:archive:0",
        payload: {
          type: ARCHIVE_KEYS_EVENT,
          peer_user_id: SELF,
          to_device_id: NEW,
          event_id: "e".repeat(32),
          own_copy: false,
          body: { self_sealed: "own:AAAA" },
        },
      }),
    );
    expect(await third.cover(NEW)).toBe(true);
    third.db.raw
      .prepare(`UPDATE outbox SET status = 'SYNCED' WHERE outbox_id = ?`)
      .run(row.outbox_id);
    expect(await third.cover(NEW)).toBe(false);
  });

  it("no duties running here: this device pays nobody", async () => {
    const cover = ownHandOverPendingOf({ paysNow: null, hasUnsentPackageTo: async () => false });
    expect(await cover(NEW)).toBe(false);
  });

  it("the app wires the adapter's cover to this rule, read off the write lane", () => {
    const root = readFileSync(
      join(__dirname, "../../src/infrastructure/CompositionRoot.ts"),
      "utf8",
    );
    expect(root).toMatch(
      /ownHandOverPending: deviceId =>\s*ownHandOverPendingOf\(\{\s*paysNow: ownSiblingPaidHere,/,
    );
    expect(root).toMatch(
      /duties\.paysNow\(id, \{ getAll: \(sql, args\) => db\.getAllFresh\(sql, args\) \}\)/,
    );
  });
});
