/**
 * The group log's half of a first message's time (A's re-linked
 * iPhone sent to a private group; B, mid door rotation with A, parked the new device's sender key
 * behind a `keys` entry it was never told of).
 *
 * - An own entry's notice owed to a member held no door from is never skipped in silence:
 *   the reach pass runs, and the pass that finds the door pays the notice.
 * - The box race: a co-member's copy waits for a door the reach did not find; the reach is run
 *   again a bounded number of times, and a door held ends it.
 * - A carried roster proof that advanced an account's roster reads, once per advance, the log
 *   of every live group that lists it.
 */
import { logger } from "@/infrastructure/logger";
import { AWAITING_DOOR_FOLLOW_UP_MS } from "@/infrastructure/grouplog/GroupLogRuntime";
import { GlogTransportError } from "@/infrastructure/grouplog/transport";
import { InfraLifetime } from "@/infrastructure/infraLifetime";
import { CONV, World, accountOf, type User } from "../helpers/groupLogWorld";

async function connectedGroup(): Promise<World> {
  const w = new World();
  await w.create();
  await w.quiesce();
  await w.invite("own", "m1");
  await w.quiesce();
  expect(await w.deliver("m1")).toBe(true);
  await w.accept("m1");
  await w.quiesce();
  return w;
}

/** Every door `issuer` handed `holder` revoked (a rotation half-way, a revocation re-handed). */
function revoke(w: World, issuer: User, holder: User): void {
  for (const d of w.doors.doors.values())
    if (d.issuer === issuer && d.holder === holder) d.revoked = true;
}

/** The tail entry of `user`'s log: what its own entry's receipt names. */
async function tailEntry(w: World, user: User) {
  const d = w.devices.get(user)!;
  const entries = await d.db.runInTransaction(tx => d.store.entries(CONV, tx));
  return entries[entries.length - 1];
}

const noticesTo = (w: World, from: User, to: User) =>
  w.mail.filter(m => m.from === from && m.to === to && m.type === "glog.notice");

let info: jest.SpyInstance;
beforeEach(() => {
  info = jest.spyOn(logger, "info");
});
afterEach(() => jest.restoreAllMocks());
const logged = (name: string) => info.mock.calls.filter(([e]) => e === name).map(([, x]) => x);

describe("an own entry's notice to a member held no door from", () => {
  it("is owed, said, and paid by the pass that finds the member's door", async () => {
    const w = await connectedGroup();
    // `own` holds no live door from m1 (m1's doors to it revoked mid rotation).
    revoke(w, "m1", "own");
    expect(w.doors.heldFrom("own", "m1")).toBe(false);
    w.mail.length = 0;
    const own = w.devices.get("own")!;
    const e = await tailEntry(w, "own");
    expect(await own.runtime.afterOwnEntry(CONV, e.rev, e.entryHash, e.receipt)).toBe(0);
    // The reach it started runs on its own: joined here, so the world is still.
    await own.runtime.reachSettled(CONV);
    expect(logged("glog.own_entry_landed")).toContainEqual(
      expect.objectContaining({ rev: e.rev, notices_sent: 0, skipped_no_door: 1 }),
    );
    expect(noticesTo(w, "own", "m1")).toEqual([]);

    // m1's own pass (it still holds own's door) puts its box for own and wakes own; own's pass
    // adopts m1's door from the box, and pays the notice.
    await w.devices.get("m1")!.reach.pass(CONV, { writeSlot: false });
    await w.deliverMail();
    expect(w.doors.heldFrom("own", "m1")).toBe(true);
    // MUTATION (skipped in silence): no notice ever reaches m1 for this entry.
    expect(noticesTo(w, "own", "m1").map(m => m.body)).toHaveLength(1);
    expect(logged("glog.owed_notices_paid")).toContainEqual(
      expect.objectContaining({ paid: 1, still_owed: 0 }),
    );
    // Paid once: a later pass sends nothing more.
    await own.runtime.reachNow(CONV, "again", false);
    expect(noticesTo(w, "own", "m1")).toHaveLength(1);
  });

  it("never holds the entry's other duties on the reach pass; a failed pass keeps the notice owed", async () => {
    const w = await connectedGroup();
    revoke(w, "m1", "own");
    const own = w.devices.get("own")!;
    const e = await tailEntry(w, "own");
    // The reach pass hangs (a network that never answers).
    let fail!: (err: Error) => void;
    const pass = jest
      .spyOn(own.reach, "pass")
      .mockImplementationOnce(() => new Promise((_r, reject) => (fail = reject)));
    // MUTATION (awaited): afterOwnEntry, and the index put behind it in `onLanded`, never return.
    const order: string[] = [];
    await own.runtime
      .afterOwnEntry(CONV, e.rev, e.entryHash, e.receipt)
      .then(() => order.push("own-entry-done"));
    order.push("index-put");
    expect(order).toEqual(["own-entry-done", "index-put"]);
    expect(pass).toHaveBeenCalledTimes(1);
    const error = jest.spyOn(logger, "error");
    const failure = new Error("network");
    fail(failure);
    // A job of the stack: its failure said by the job's line, named by its label.
    await w.lifetime.idle();
    expect(error).toHaveBeenCalledWith("glog.job_failed", failure, {
      label: "glog.own_entry_reach",
    });
    // Still owed: m1's own pass wakes own, whose pass adopts the door and pays it.
    pass.mockRestore();
    w.mail.length = 0;
    await w.devices.get("m1")!.reach.pass(CONV, { writeSlot: false });
    await w.deliverMail();
    expect(noticesTo(w, "own", "m1")).toHaveLength(1);
  });

  it("a member with a door is told at once, as before", async () => {
    const w = await connectedGroup();
    w.mail.length = 0;
    const own = w.devices.get("own")!;
    const e = await tailEntry(w, "own");
    expect(await own.runtime.afterOwnEntry(CONV, e.rev, e.entryHash, e.receipt)).toBe(1);
    expect(noticesTo(w, "own", "m1")).toHaveLength(1);
    expect(logged("glog.own_entry_landed")).toContainEqual(
      expect.objectContaining({ notices_sent: 1, skipped_no_door: 0 }),
    );
  });
});

describe("the box race: a copy waiting for a door the reach did not find", () => {
  /** m1 holds no live door from own, and own has not put its box for m1 yet. */
  async function racing(): Promise<World> {
    const w = await connectedGroup();
    revoke(w, "own", "m1");
    expect(w.doors.heldFrom("m1", "own")).toBe(false);
    return w;
  }
  const pending = (w: World) => w.timers.filter(t => !t.cleared && t.user === "m1");
  const fire = async (w: World) => {
    const t = pending(w).at(-1)!;
    t.cleared = true;
    t.fn();
    // The attempt runs on its own; wait for its pass to settle.
    for (let i = 0; i < 200; i++) await new Promise(r => setImmediate(r));
  };

  it("is reached again at 5 s, 20 s and 60 s, then left to the normal triggers", async () => {
    const w = await racing();
    const m1 = w.devices.get("m1")!;
    const pass = jest.spyOn(m1.reach, "pass");
    await m1.runtime.reachForAwaitingCopy(accountOf("own"));
    expect(pass).toHaveBeenCalledTimes(1);
    // MUTATION (no follow-up): nothing scheduled; the copy waits for a notice or the boot.
    expect(pending(w).map(t => t.ms)).toEqual([5_000]);
    // A second copy that goes to wait joins the series.
    await m1.runtime.reachForAwaitingCopy(accountOf("own"));
    expect(pending(w)).toHaveLength(1);
    for (const ms of AWAITING_DOOR_FOLLOW_UP_MS) {
      expect(pending(w).map(t => t.ms)).toEqual([ms]);
      await fire(w);
    }
    // MUTATION (no bound): a fourth attempt is scheduled, and the co-member is reached for ever.
    expect(pending(w)).toEqual([]);
    expect(pass).toHaveBeenCalledTimes(2 + AWAITING_DOOR_FOLLOW_UP_MS.length);
    expect(logged("glog.awaiting_copy_follow_up").map(x => x.attempt)).toEqual([1, 2, 3]);
    expect(logged("glog.awaiting_copy_follow_up_spent")).toHaveLength(1);
  });

  it("ends once the co-member's box gives the door", async () => {
    const w = await racing();
    const m1 = w.devices.get("m1")!;
    await m1.runtime.reachForAwaitingCopy(accountOf("own"));
    await fire(w);
    expect(pending(w).map(t => t.ms)).toEqual([20_000]);
    // own puts the box that replaces the revoked door; m1's next attempt adopts it.
    await w.devices.get("own")!.reach.pass(CONV, { writeSlot: false });
    await fire(w);
    expect(w.doors.heldFrom("m1", "own")).toBe(true);
    expect(pending(w)).toEqual([]);
    expect(logged("glog.awaiting_copy_follow_up_ended")).toContainEqual(
      expect.objectContaining({ attempt: 2, why: "door-adopted" }),
    );
  });

  it("a door that arrives by any road cancels the timer; so does the stack's stop", async () => {
    const w = await racing();
    const m1 = w.devices.get("m1")!;
    await m1.runtime.reachForAwaitingCopy(accountOf("own"));
    expect(pending(w)).toHaveLength(1);
    // MUTATION (`doorArrived` not ending the series): the timer stays armed.
    await m1.runtime.doorArrived(accountOf("own"));
    expect(pending(w)).toEqual([]);

    await m1.runtime.reachForAwaitingCopy(accountOf("own"));
    expect(pending(w)).toHaveLength(1);
    m1.runtime.stop();
    // MUTATION (no stop): a timer outlives the stack.
    expect(pending(w)).toEqual([]);
    await m1.runtime.reachForAwaitingCopy(accountOf("own"));
    expect(pending(w)).toEqual([]);
  });

  it("a stop under an attempt in flight: the lifetime waits for it, and the closed database is a stop, not an error", async () => {
    const w = await racing();
    const m1 = w.devices.get("m1")!;
    await m1.runtime.reachForAwaitingCopy(accountOf("own"));
    // The attempt's reach pass hangs until the logout closes the database under it.
    let fail!: (err: Error) => void;
    jest
      .spyOn(m1.reach, "pass")
      .mockImplementationOnce(() => new Promise((_r, reject) => (fail = reject)));
    const t = pending(w).at(-1)!;
    t.cleared = true;
    t.fn();
    for (let i = 0; i < 50 && !fail; i++) await new Promise(r => setImmediate(r));
    expect(fail).toBeDefined();
    const error = jest.spyOn(logger, "error");
    // The logout's quiesce: the runtime stops, the lifetime closes and waits for its jobs.
    m1.runtime.stop();
    w.lifetime.close();
    let idle = false;
    const quiesced = w.lifetime.idle().then(() => (idle = true));
    for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
    // MUTATION (started unowned): the quiesce does not wait, and the database closes under it.
    expect(idle).toBe(false);
    fail(new Error("[LocalDb] not initialized"));
    await quiesced;
    expect(error).not.toHaveBeenCalled();
    expect(pending(w)).toEqual([]);
  });

  it("a failed attempt (not retryable) ends its series by the job's failure line, and a later copy starts a new one", async () => {
    const w = await racing();
    const m1 = w.devices.get("m1")!;
    await m1.runtime.reachForAwaitingCopy(accountOf("own"));
    const failure = new Error("pass failed");
    jest.spyOn(m1.reach, "pass").mockRejectedValueOnce(failure);
    const error = jest.spyOn(logger, "error");
    await fire(w);
    await w.lifetime.idle();
    expect(error).toHaveBeenCalledWith("glog.job_failed", failure, {
      label: "glog.awaiting_copy_follow_up",
    });
    expect(pending(w)).toEqual([]);
    // MUTATION (the key kept): the series reads as running, and nothing is scheduled again.
    await m1.runtime.reachForAwaitingCopy(accountOf("own"));
    expect(pending(w).map(x => x.ms)).toEqual([5_000]);
  });

  it("a retryable failure (offline) keeps the series and schedules the next attempt", async () => {
    const w = await racing();
    const m1 = w.devices.get("m1")!;
    await m1.runtime.reachForAwaitingCopy(accountOf("own"));
    const offline = new GlogTransportError("network request failed");
    jest.spyOn(m1.reach, "pass").mockRejectedValueOnce(offline);
    const error = jest.spyOn(logger, "error");
    await fire(w);
    await w.lifetime.idle();
    // MUTATION (every failure ends the series): nothing is scheduled, the copy waits for boot.
    expect(pending(w).map(x => x.ms)).toEqual([20_000]);
    expect(error).not.toHaveBeenCalled();
    expect(logged("glog.awaiting_copy_follow_up_retryable")).toContainEqual(
      expect.objectContaining({ attempt: 1, error: "GlogTransportError" }),
    );
    // Still within the bound: the last attempt failing retryably spends the series.
    jest.spyOn(m1.reach, "pass").mockRejectedValue(offline);
    await fire(w);
    expect(pending(w).map(x => x.ms)).toEqual([60_000]);
    await fire(w);
    await w.lifetime.idle();
    expect(pending(w)).toEqual([]);
    expect(logged("glog.awaiting_copy_follow_up_spent")).toHaveLength(1);
  });

  it("a stale timer of an ended series never runs an attempt of the next one", async () => {
    const w = await racing();
    const m1 = w.devices.get("m1")!;
    await m1.runtime.reachForAwaitingCopy(accountOf("own"));
    // A lifetime timer is not cancelled: keep the first series' callback to fire it late.
    const stale = pending(w).at(-1)!;
    await m1.runtime.doorArrived(accountOf("own"));
    await m1.runtime.reachForAwaitingCopy(accountOf("own"));
    expect(pending(w)).toHaveLength(1);
    const pass = jest.spyOn(m1.reach, "pass");
    // MUTATION (matched by attempt number): the stale 5 s timer runs the new series' attempt 1.
    stale.fn();
    for (let i = 0; i < 200; i++) await new Promise(r => setImmediate(r));
    expect(pass).not.toHaveBeenCalled();
    expect(pending(w)).toHaveLength(1);
  });

  it("the stack wires the follow-up timers to its lifetime (lifetime.after)", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { readFileSync } = require("node:fs") as typeof import("node:fs");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { join } = require("node:path") as typeof import("node:path");
    const root = join(__dirname, "..", "..");
    const wiring = readFileSync(join(root, "src/infrastructure/grouplog/wiring.ts"), "utf8");
    expect(wiring).toContain("setTimer: (fn, ms) => d.after(ms, fn),");
    expect(wiring).toContain("clearTimer: cancel => (cancel as () => void)(),");
    const composition = readFileSync(join(root, "src/infrastructure/CompositionRoot.ts"), "utf8");
    expect(composition).toContain("after: (ms, fn) => lifetime.after(ms, fn),");
  });

  it("a lifetime timer is cancellable and never fires once the stack closes", () => {
    jest.useFakeTimers();
    try {
      const lifetime = new InfraLifetime();
      const fired: string[] = [];
      const cancel = lifetime.after(1_000, () => fired.push("cancelled"));
      lifetime.after(1_000, () => fired.push("closed"));
      cancel();
      lifetime.close();
      jest.advanceTimersByTime(2_000);
      expect(fired).toEqual([]);
      // Closed: nothing is armed, and its cancel is a no-op.
      lifetime.after(10, () => fired.push("after-close"))();
      jest.advanceTimersByTime(20);
      expect(fired).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("nothing is scheduled when the reach found the door", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    await m1.runtime.reachForAwaitingCopy(accountOf("own"));
    expect(pending(w)).toEqual([]);
  });
});

describe("a roster advance read through the groups that list the account", () => {
  it("reads each listed group's log once per advance", async () => {
    const w = await connectedGroup();
    const own = w.devices.get("own")!;
    const catchUp = jest.spyOn(own.reader, "catchUpMarked");
    // MUTATION (not read): the new device's key parks behind an entry nobody reads.
    expect(await own.runtime.readOnRosterAdvance(accountOf("m1"), 4)).toBe(1);
    expect(catchUp).toHaveBeenCalledTimes(1);
    expect(logged("glog.read_on_roster_advance")).toContainEqual(
      expect.objectContaining({
        conversation_id: CONV,
        roster_version: 4,
        read_ms: expect.any(Number),
        apply_ms: expect.any(Number),
        entries: expect.any(Number),
        tail_from: expect.any(Number),
        tail_to: expect.any(Number),
      }),
    );
    // MUTATION (read for every proof): the same advance read again.
    expect(await own.runtime.readOnRosterAdvance(accountOf("m1"), 4)).toBe(0);
    expect(catchUp).toHaveBeenCalledTimes(1);
    // A later advance is read again.
    expect(await own.runtime.readOnRosterAdvance(accountOf("m1"), 5)).toBe(1);
    expect(catchUp).toHaveBeenCalledTimes(2);
  });

  it("an account no live group lists reads nothing", async () => {
    const w = await connectedGroup();
    const own = w.devices.get("own")!;
    const catchUp = jest.spyOn(own.reader, "catchUpMarked");
    expect(await own.runtime.readOnRosterAdvance(accountOf("m3"), 4)).toBe(0);
    expect(catchUp).not.toHaveBeenCalled();
  });

  it("a key's read is measured as glog.read_for_key", async () => {
    const w = await connectedGroup();
    await w.devices.get("m1")!.runtime.readForKey(CONV);
    expect(logged("glog.read_for_key")).toEqual([
      expect.objectContaining({
        conversation_id: CONV,
        read_ms: expect.any(Number),
        apply_ms: expect.any(Number),
        entries: expect.any(Number),
        tail_from: expect.any(Number),
        tail_to: expect.any(Number),
      }),
    ]);
  });
});
