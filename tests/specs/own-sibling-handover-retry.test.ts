/**
 * The hand-over to a device added to the account is owed until it can take it.
 *
 * The admitting phone handed the new phone its keys at the approval and the delivery plane
 * refused them `no-device`: the new phone had not published its signed prekey yet. Nothing owed
 * them again. Now the group log's sibling hand-over carries the profile keys too, and a refusal
 * puts the debt back (`siblingHandoverRefused`, in the settling transaction) and announces it
 * (`OWN_SIBLING_REOWED`); the duties try again after a backoff of 5 s doubling to 5 min, for
 * 30 minutes after the device was noted, durably (the debt is the table's, a restart's "start"
 * pass finds it). A refusal is never answered at once.
 *
 * The hand-over sends the root mail alone of the profile (the contacts' keys are the
 * own-device keyring its arrival reads). The debt is claimed in the handing transaction, and a
 * hand-over with no root here is rolled back, the device still owed. An own device's ask is
 * answered by the hand-over only while that device is still owed; a device already handed is
 * never handed again on an ask (the caller answers with the root mail alone).
 */
import { GroupLogStore, OWN_SIBLING_REOWED } from "@/infrastructure/grouplog/GroupLogStore";
import {
  GroupLogDuties,
  SIBLING_POLL_FIRST_MS,
  SIBLING_POLL_MAX_MS,
  SIBLING_POLL_WINDOW_MS,
} from "@/infrastructure/grouplog/wiring";
import { makeLanedTestDb, type LanedTestDb } from "../helpers/localDb";

const SELF = "own";
const T0 = 10_000_000;

interface Rig {
  db: LanedTestDb;
  store: GroupLogStore;
  duties: GroupLogDuties;
  clock: { ms: number };
  timers: Array<{ fn: () => void; ms: number; cleared: boolean }>;
  handed: Array<{ deviceId: string }>;
  rootHeld: { value: boolean };
  /** Who admitted each device (the co-signer of the link that added it); default: this device. */
  admitter: { value: string | null };
  serving: Set<string>;
  primary: { value: boolean };
  jobs: Array<Promise<unknown>>;
  /** What the handing transaction queued, in order: the root, the key parts, each group's secret, the count. */
  queued: string[];
  /** How many key parts this device's package has (0: it holds no key). */
  keyParts: { value: number; fail: Error | null };
  settle: () => Promise<void>;
}

async function rig(devices = ["d1", "d2"]): Promise<Rig> {
  const db = await makeLanedTestDb();
  const store = new GroupLogStore();
  const clock = { ms: T0 };
  const timers: Rig["timers"] = [];
  const handed: Rig["handed"] = [];
  const rootHeld = { value: true };
  const serving = new Set<string>();
  const primary = { value: true };
  const admitter: { value: string | null } = { value: "d1" };
  const jobs: Array<Promise<unknown>> = [];
  const queued: string[] = [];
  const keyParts: Rig["keyParts"] = { value: 1, fail: null };
  db.raw
    .prepare(
      `INSERT INTO own_roster_seen (user_id, roster_version, device_ids, seen_at) VALUES (?, 2, ?, 't')`,
    )
    .run(SELF, devices.join(","));
  const duties = new GroupLogDuties({
    db,
    store,
    stack: {
      memberKeys: {
        handToNewSibling: async (conv: string) => {
          queued.push(`group:${conv}`);
          return true;
        },
      },
    } as never,
    wallet: { prefetchDue: async () => ({ nextAtMs: T0 + 86_400_000 }) },
    wayBack: { run: async () => "none" } as never,
    peers: { dropPinnedNoticeDoors: async () => 0 },
    vanishedMembers: { pass: async () => undefined },
    roster: {
      refresh: async () => undefined,
      deviceIds: () => devices,
      isPrimary: () => primary.value,
      admitterOf: () => admitter.value,
    } as never,
    selfDeviceId: "d1",
    ownDeviceServes: async id => serving.has(id),
    selfUserId: SELF,
    handOverProfile: async (deviceId: string) => {
      if (!rootHeld.value) return null;
      handed.push({ deviceId });
      queued.push("root");
      return {
        prefix: `profile.keys:${deviceId}:handover:h:`,
        groupsHanded: async (n: number) => void queued.push(`count:${n}`),
      };
    },
    handOverArchiveKeys: async (deviceId: string, prefix: string) => {
      if (keyParts.fail) throw keyParts.fail;
      for (let i = 0; i < keyParts.value; i++) queued.push(`keys:${prefix}archive:${i}`);
      return keyParts.value;
    },
    nowMs: () => clock.ms,
    random: () => 0.5,
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: t => void ((t as { cleared: boolean }).cleared = true),
    run: (_label, work) => void jobs.push(work()),
  });
  const settle = async () => {
    while (jobs.length > 0) await jobs.shift();
  };
  return {
    db,
    store,
    duties,
    clock,
    timers,
    handed,
    rootHeld,
    admitter,
    serving,
    primary,
    jobs,
    queued,
    keyParts,
    settle,
  };
}

/** The settling transaction of a refused hand-over row (`mailRefused` → the store). */
async function refuse(r: Rig, deviceId: string) {
  return r.db.runInTransaction(tx =>
    r.store.siblingHandoverRefused(SELF, deviceId, r.clock.ms, tx),
  );
}

/** Fire the one live timer, as the clock reaches it. */
async function fire(r: Rig) {
  const live = r.timers.filter(t => !t.cleared);
  const t = live[live.length - 1];
  t.cleared = true;
  r.clock.ms += t.ms;
  t.fn();
  await r.settle();
}

describe("a hand-over refused for 'not yet' is owed again and tried after its backoff", () => {
  let r: Rig;
  afterEach(() => r?.db.close());

  it("hands the keys with the groups, and polls a device that does not serve yet: 5 s, 10 s, …", async () => {
    r = await rig();
    await r.duties.handOverToNewSiblings("roster");
    // d2 does not serve: nothing handed, and a poll at 5 s (not the next day's pass).
    expect(r.handed).toEqual([]);
    expect(r.timers.map(t => t.ms)).toEqual([SIBLING_POLL_FIRST_MS]);
    await fire(r);
    expect(r.timers.filter(t => !t.cleared).map(t => t.ms)).toEqual([2 * SIBLING_POLL_FIRST_MS]);
    // It serves now: handed at the next poll, the profile keys naming the groups handed.
    r.serving.add("d2");
    await fire(r);
    expect(r.handed).toEqual([{ deviceId: "d2" }]);
    // Nothing owed: no further poll.
    expect(r.timers.filter(t => !t.cleared)).toEqual([]);
  });

  it("a refusal puts the debt back and is announced; the retry waits its turn, doubling, never at once", async () => {
    r = await rig();
    r.serving.add("d2");
    await r.duties.handOverToNewSiblings("roster");
    expect(r.handed).toHaveLength(1);
    expect(r.timers).toEqual([]);

    // The deposit is refused `no-device`: owed again, in the settling transaction, and said.
    r.db.emitted.length = 0;
    // MUTATION (no emit on the re-owe): nothing schedules the retry until the next day's pass.
    expect(await refuse(r, "d2")).toBe("owed");
    expect(r.db.emitted.map(e => e.topic)).toContain(OWN_SIBLING_REOWED);
    await r.duties.scheduleSiblingRetry();
    expect(r.timers.map(t => t.ms)).toEqual([SIBLING_POLL_FIRST_MS]);
    // One timer at most, whatever else announces.
    await r.duties.scheduleSiblingRetry();
    expect(r.timers).toHaveLength(1);
    await fire(r);
    expect(r.handed).toHaveLength(2);

    // Refused again: the next wait is longer (the hand-over that just ran does not reset it).
    await refuse(r, "d2");
    await r.duties.scheduleSiblingRetry();
    // MUTATION (the backoff reset by the pass that handed it): every refusal retried at 5 s.
    expect(r.timers.filter(t => !t.cleared).map(t => t.ms)).toEqual([2 * SIBLING_POLL_FIRST_MS]);
    for (let i = 0; i < 10; i++) {
      await fire(r);
      await refuse(r, "d2");
      await r.duties.scheduleSiblingRetry();
    }
    expect(Math.max(...r.timers.map(t => t.ms))).toBe(SIBLING_POLL_MAX_MS);
  });

  it("polls only within 30 minutes of the device being noted; the debt itself stays", async () => {
    r = await rig();
    await r.duties.handOverToNewSiblings("roster");
    expect(r.timers).toHaveLength(1);
    // The poll fires past the window: the pass finds d2 still not serving, and polls no more.
    r.clock.ms = T0 + SIBLING_POLL_WINDOW_MS;
    await fire(r);
    // MUTATION (no window): a device that never serves is polled for ever.
    expect(r.timers.filter(t => !t.cleared)).toEqual([]);
    const owed = await r.db.runInTransaction(tx => r.store.owedSiblings(tx));
    expect(owed).toEqual(["d2"]);
    // The next fact still hands it over (the daily pass, a head recorded, the doors laid).
    r.serving.add("d2");
    expect(await r.duties.onOwnDeviceDoors()).toBe(1);
  });

  it("owedSiblingsNotedSince reads through the caller's transaction", async () => {
    r = await rig();
    const out = await r.db.runInTransaction(async tx => {
      await r.store.noteOwnDevices(["d1", "d2", "d3"], "d1", T0, tx);
      return r.store.owedSiblingsNotedSince(T0, tx);
    });
    expect(out).toEqual(["d2", "d3"]);
  });
});

describe("an own device's ask for the root reaches the hand-over, never twice", () => {
  let r: Rig;
  afterEach(() => r?.db.close());

  it("on the primary, an owed device is handed now; a device already handed is not handed again", async () => {
    r = await rig();
    await r.duties.handOverToNewSiblings("roster");
    // d2 owed, not serving yet: the ask is the hand-over's (true), nothing sent yet.
    expect(await r.duties.onSiblingAsked("d2")).toBe(true);
    expect(r.handed).toEqual([]);
    r.serving.add("d2");
    expect(await r.duties.onSiblingAsked("d2")).toBe(true);
    expect(r.handed).toHaveLength(1);
    // MUTATION (re-owed on every ask): the root and every group's secret go twice.
    expect(await r.duties.onSiblingAsked("d2")).toBe(false);
    expect(r.handed).toHaveLength(1);
    // Neither its admitter nor the primary: false, the caller answers with the root alone.
    r.primary.value = false;
    r.admitter.value = "d3";
    expect(await r.duties.onSiblingAsked("d2")).toBe(false);
  });
});

describe("the admitting device hands over; the primary after the window (decision N3)", () => {
  let r: Rig;
  afterEach(() => r?.db.close());

  it("a device that is not the primary hands over a device it admitted, polled within the window", async () => {
    r = await rig();
    r.primary.value = false;
    r.serving.add("d2");
    // MUTATION (only the primary pays): the device approved while the primary is off waits for it.
    expect(await r.duties.handOverToNewSiblings("roster")).toBe(1);
    expect(r.handed).toEqual([{ deviceId: "d2" }]);
  });

  it("after the window, the admitter leaves it to the primary", async () => {
    r = await rig();
    r.primary.value = false;
    await r.duties.handOverToNewSiblings("roster");
    expect(r.timers).toHaveLength(1);
    r.clock.ms = T0 + SIBLING_POLL_WINDOW_MS;
    r.serving.add("d2");
    await fire(r);
    expect(r.handed).toEqual([]);
  });

  it("the primary waits out the admitter's window for a device another device admitted", async () => {
    r = await rig();
    r.admitter.value = "d3";
    r.serving.add("d2");
    expect(await r.duties.handOverToNewSiblings("roster")).toBe(0);
    // Nothing of its own to poll for: the next fact after the window pays.
    expect(r.timers).toEqual([]);
    r.clock.ms = T0 + SIBLING_POLL_WINDOW_MS + 1;
    expect(await r.duties.handOverToNewSiblings("daily")).toBe(1);
  });

  it("a device no approval added (genesis, recovery) is the primary's at once, never another's", async () => {
    r = await rig();
    r.admitter.value = null;
    r.serving.add("d2");
    r.primary.value = false;
    expect(await r.duties.handOverToNewSiblings("roster")).toBe(0);
    r.primary.value = true;
    expect(await r.duties.handOverToNewSiblings("roster")).toBe(1);
  });
});

describe("the debt is claimed in the handing transaction", () => {
  let r: Rig;
  afterEach(() => r?.db.close());

  it("two overlapping runs hand a device once", async () => {
    r = await rig();
    r.serving.add("d2");
    // MUTATION (not claimed in the transaction): both runs read d2 owed and both hand it.
    const [a, b] = await Promise.all([
      r.duties.handOverToNewSiblings("roster"),
      r.duties.handOverToNewSiblings("doors"),
    ]);
    expect(a + b).toBe(1);
    expect(r.handed).toHaveLength(1);
  });

  it("queues the root mail, then the history keys' parts, then the groups' secrets, the count last", async () => {
    r = await rig();
    r.serving.add("d2");
    r.store.liveConversations = async () => ["g1", "g2"];
    r.keyParts.value = 2;
    expect(await r.duties.handOverToNewSiblings("roster")).toBe(1);
    // MUTATION: the root queued after the groups — seals to one device go in queue order, and
    // the root the person is watching waits for every group's.
    // MUTATION: the keys queued after the groups — every public chat waits for each group's seal.
    expect(r.queued).toEqual([
      "root",
      "keys:profile.keys:d2:handover:h:archive:0",
      "keys:profile.keys:d2:handover:h:archive:1",
      "group:g1",
      "group:g2",
      "count:2",
    ]);
    // Once: a second run finds nothing owed and queues nothing.
    r.queued.length = 0;
    expect(await r.duties.handOverToNewSiblings("roster")).toBe(0);
    expect(r.queued).toEqual([]);
  });

  it("history locked: the whole hand-over rolls back and the device stays owed", async () => {
    r = await rig();
    r.serving.add("d2");
    r.store.liveConversations = async () => ["g1"];
    class HistoryLockedError extends Error {}
    r.keyParts.fail = new HistoryLockedError("history locked");
    // MUTATION: the error swallowed — the claim commits with no keys, and the device is never
    //   handed them.
    await expect(r.duties.handOverToNewSiblings("roster")).rejects.toThrow("history locked");
    expect(await r.db.runInTransaction(tx => r.store.owedSiblings(tx))).toEqual(["d2"]);
    r.keyParts.fail = null;
    expect(await r.duties.handOverToNewSiblings("roster")).toBe(1);
  });

  it("no root held here: nothing of the hand-over goes and the device stays owed", async () => {
    r = await rig();
    r.serving.add("d2");
    r.rootHeld.value = false;
    r.store.liveConversations = async () => ["g1"];
    expect(await r.duties.handOverToNewSiblings("roster")).toBe(0);
    // No root: no group's secret is queued either.
    expect(r.queued).toEqual([]);
    // MUTATION (the claim kept when the root mail is moot): d2 marked handed with no root sent.
    expect(await r.db.runInTransaction(tx => r.store.owedSiblings(tx))).toEqual(["d2"]);
    r.rootHeld.value = true;
    expect(await r.duties.handOverToNewSiblings("roster")).toBe(1);
  });

  it("takeOwedSibling is a compare-and-set through the caller's transaction", async () => {
    r = await rig();
    const out = await r.db.runInTransaction(async tx => {
      await r.store.noteOwnDevices(["d1", "d2"], "d1", T0, tx);
      return [await r.store.takeOwedSibling("d2", tx), await r.store.takeOwedSibling("d2", tx)];
    });
    expect(out).toEqual([true, false]);
  });
});
