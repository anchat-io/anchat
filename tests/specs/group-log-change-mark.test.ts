/**
 * A start's check of a private group: its log is read every time, and its slots and boxes are
 * looked at only where the server's change mark moved since the last look that settled, where
 * no mark stands or is named, or where this device owes a write.
 *
 * The group log is the real one (reader, applier, reach, runtime, store) over the server double,
 * which answers a change mark that moves with every entry, slot and box it commits.
 */
import { CONV, World, accountOf, type Device } from "../helpers/groupLogWorld";
import { GlogBudgetError } from "@/infrastructure/grouplog/transport";
import { lookMark } from "@/infrastructure/grouplog/GroupLogRuntime";
import { BOX_DOOR_EPOCH_MS } from "@/infrastructure/grouplog/GroupLogReach";
import { noteHeldNoticeReceipt } from "@/infrastructure/grouplog/GroupLogApplier";
import { TEST_GLOG_RECEIPT_PUB } from "../helpers/groupLogDouble";
import { GroupLogControlInbox } from "@/infrastructure/grouplog/control";
import { makeGroupMembershipSource } from "@/infrastructure/delivery/groupChainRead";

const enc = (s: string) => new TextEncoder().encode(s);

async function connectedGroup(): Promise<World> {
  const w = new World();
  await w.create();
  await w.quiesce();
  await w.invite("own", "m1");
  await w.quiesce();
  expect(await w.deliver("m1")).toBe(true);
  await w.accept("m1");
  await w.quiesce();
  await w.reachAll(true);
  await w.reachAll(false);
  return w;
}

const keptMark = (d: Device): string | null =>
  (
    d.db.raw.prepare(`SELECT reach_mark FROM group_logs WHERE conversation_id = ?`).get(CONV) as {
      reach_mark: string | null;
    }
  ).reach_mark;

/** A start's check of the group on `d`: its log's read, then the rest. */
async function startCheck(d: Device): Promise<void> {
  const read = await d.runtime.dailyRead(CONV, "start");
  if (typeof read === "string") throw new Error(`not read: ${read}`);
  await d.runtime.dailyLook(CONV, read, "start");
}

/** Every call the double answers, by function, from now. */
function calls(w: World): string[] {
  const out: string[] = [];
  for (const fn of ["read", "slotIndex", "slotGet", "boxIndex", "boxGet", "slotPut", "boxPut"]) {
    const orig = (w.double as unknown as Record<string, (...a: unknown[]) => unknown>)[fn].bind(
      w.double,
    );
    jest
      .spyOn(w.double as unknown as Record<string, (...a: unknown[]) => unknown>, fn)
      .mockImplementation((...a: unknown[]) => {
        out.push(fn);
        return orig(...a);
      });
  }
  return out;
}

beforeEach(() => {
  for (const m of ["log", "info", "debug", "warn"] as const) {
    jest.spyOn(console, m).mockImplementation(() => undefined);
  }
});
afterEach(() => jest.restoreAllMocks());

describe("a start's check of one group", () => {
  it("unchanged since a settled look, nothing owed: one read and nothing else", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    await m1.runtime.daily(CONV);
    // MUTATION: the mark taken from the log's read, or not kept — no mark stands.
    expect(keptMark(m1)).not.toBeNull();
    const asked = calls(w);
    await startCheck(m1);
    // MUTATION: the look at every start — four more calls for a group nothing moved in.
    expect(asked).toEqual(["read"]);
  });

  it("a co-member's write moved the mark: the slots and boxes are looked at", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const own = w.devices.get("own")!;
    await m1.runtime.daily(CONV);
    // own's profile rotated: its slot is written again, the log's mark moves.
    w.slotProfiles.set(accountOf("own"), { bytes: enc("own at epoch 2"), stamp: "1:2" });
    await own.runtime.rewriteStaleSlots("profile-rotated");
    const asked = calls(w);
    await startCheck(m1);
    expect(asked).toContain("slotIndex");
    expect(asked).toContain("slotGet");
    expect(
      w.peerProfiles.filter(p => p.user === "m1" && p.accountId === accountOf("own")).pop(),
    ).toBeDefined();
  });

  it("a server that names no mark: the look runs, as at every start before", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    await m1.runtime.daily(CONV);
    w.double.answersChangeMark = false;
    const asked = calls(w);
    await startCheck(m1);
    expect(asked).toContain("slotIndex");
    expect(asked).toContain("boxIndex");
    // And a pass whose answers named none keeps nothing.
    expect(keptMark(m1)).toBeNull();
  });

  it("a stale own slot, or a box this device owes, runs the look whatever the mark", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    await m1.runtime.daily(CONV);
    const pass = jest.spyOn(m1.reach, "pass");
    w.slotProfiles.set(accountOf("m1"), { bytes: enc("m1 at epoch 2"), stamp: "1:2" });
    await startCheck(m1);
    expect(pass).toHaveBeenLastCalledWith(CONV, { writeSlot: true });
    await m1.runtime.daily(CONV);
    pass.mockClear();
    // MUTATION: `boxesOwed` not asked — a box due on the door epoch is never renewed at a start.
    jest.spyOn(m1.reach, "boxesOwed").mockResolvedValue(true);
    await startCheck(m1);
    expect(pass).toHaveBeenCalledTimes(1);
  });

  it("a real own box past the door epoch, or whose door was revoked, is renewed at a start under an unchanged mark", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const ownBoxes = () =>
      m1.db.raw
        .prepare(`SELECT account_id, door_id FROM group_log_boxes WHERE conversation_id = ?`)
        .all(CONV) as Array<{ account_id: string; door_id: string }>;
    // The owner holds no door from m1 (m1's hand-over never reached it): m1 reaches the owner by
    // a box. Every other road is the world's own.
    const roads = m1.peers.roads.bind(m1.peers);
    const boxRoad = () =>
      jest.spyOn(m1.peers, "roads").mockImplementation(async (peer, tx, own) => {
        const r = await roads(peer, tx, own);
        return peer === accountOf("own") ? { ...r, to: false } : r;
      });
    const look = async (): Promise<string[]> => {
      jest.restoreAllMocks();
      boxRoad();
      const asked = calls(w);
      await startCheck(m1);
      return asked;
    };
    boxRoad();
    // The first pass puts the box (its write moves the server's mark); the second settles on it.
    await m1.runtime.daily(CONV);
    await m1.runtime.daily(CONV);
    expect(ownBoxes().map(b => b.account_id)).toEqual([accountOf("own")]);
    expect(keptMark(m1)).not.toBeNull();
    // Unchanged on the server, nothing to renew: the start reads the log only.
    expect(await look()).toEqual(["read"]);
    // The box this device put grows older than the door epoch; the server's mark is unchanged.
    m1.db.raw
      .prepare(`UPDATE group_log_boxes SET minted_ms = minted_ms - ? WHERE conversation_id = ?`)
      .run(BOX_DOOR_EPOCH_MS, CONV);
    // MUTATION: `boxesOwed` always false — a box due on the door epoch is never renewed at a start.
    expect(await look()).toContain("boxPut");
    // Fresh again and settled; then the door its box names is revoked.
    await m1.runtime.daily(CONV);
    expect(await look()).toEqual(["read"]);
    for (const b of ownBoxes()) w.doors.doors.get(b.door_id)!.revoked = true;
    expect(await look()).toContain("boxPut");
  });

  it("the once-a-day pass looks whatever the mark says", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    await m1.runtime.daily(CONV);
    const asked = calls(w);
    await m1.runtime.daily(CONV);
    expect(asked).toContain("slotIndex");
  });

  it("no rows are written to find out whether a box is owed", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const drop = jest.spyOn(m1.store, "dropBox");
    const fact = jest.spyOn(m1.store, "putFact");
    await m1.reach.boxesOwed(CONV);
    // MUTATION: the plan's writes run — a question drops boxes and notes facts.
    expect(drop).not.toHaveBeenCalled();
    expect(fact).not.toHaveBeenCalled();
  });
});

describe("what a look leaves for the next start", () => {
  it("a settled pass that read both indexes under one mark keeps it", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const pass = m1.reach.pass.bind(m1.reach);
    let r: Awaited<ReturnType<typeof pass>> | null = null;
    jest.spyOn(m1.reach, "pass").mockImplementationOnce(async (c, o) => (r = await pass(c, o)));
    await m1.runtime.reachNow(CONV, "test", false);
    expect(r!.settled).toBe(true);
    expect(r!.indexMarks.slotIndexRead && r!.indexMarks.boxIndexRead).toBe(true);
    expect(r!.indexMarks.marks.length).toBeGreaterThanOrEqual(2);
    expect(keptMark(m1)).toBe(lookMark(r!.indexMarks.marks[0]!));
  });

  it("a pass that did not settle, or whose answers named two marks, clears what was kept", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    await m1.runtime.reachNow(CONV, "test", false);
    expect(keptMark(m1)).not.toBeNull();
    const pass = m1.reach.pass.bind(m1.reach);
    // MUTATION: kept after an unsettled pass — what it left waits for the group's next write.
    jest.spyOn(m1.reach, "pass").mockImplementationOnce(async (c, o) => ({
      ...(await pass(c, o)),
      settled: false,
    }));
    await m1.runtime.reachNow(CONV, "test", false);
    expect(keptMark(m1)).toBeNull();
    await m1.runtime.reachNow(CONV, "test", false);
    expect(keptMark(m1)).not.toBeNull();
    jest.spyOn(m1.reach, "pass").mockImplementationOnce(async (c, o) => {
      const r = await pass(c, o);
      return {
        ...r,
        indexMarks: { ...r.indexMarks, marks: [...r.indexMarks.marks, new Uint8Array(32)] },
      };
    });
    await m1.runtime.reachNow(CONV, "test", false);
    expect(keptMark(m1)).toBeNull();
  });

  it("a write between the log's read and the index answers: the read's mark is not what is kept", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const own = w.devices.get("own")!;
    // Nothing kept: the start looks.
    await m1.db.runInTransaction(tx => m1.store.clearReachMark(CONV, tx as never));
    const read = await m1.runtime.dailyRead(CONV, "start");
    if (typeof read === "string") throw new Error(`not read: ${read}`);
    expect(read.mark).not.toBeNull();
    // A co-member's slot lands after the read, before the look asks the indexes.
    w.slotProfiles.set(accountOf("own"), { bytes: enc("own at epoch 2"), stamp: "1:2" });
    await own.runtime.rewriteStaleSlots("profile-rotated");
    await m1.runtime.dailyLook(CONV, read, "start");
    // MUTATION: the mark kept from the log's read instead of the index answers — what the server
    //   says next is judged against a mark older than what the look read.
    expect(keptMark(m1)).not.toBeNull();
    expect(keptMark(m1)).not.toBe(lookMark(read.mark!));
    // What was kept is what the server names now: the next start, nothing new, reads only.
    const asked = calls(w);
    await startCheck(m1);
    expect(asked).toEqual(["read"]);
  });

  it("a pass that threw clears what was kept", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    await m1.runtime.reachNow(CONV, "test", false);
    jest.spyOn(m1.reach, "pass").mockRejectedValueOnce(new Error("network"));
    await expect(m1.runtime.reachNow(CONV, "test", false)).rejects.toThrow("network");
    expect(keptMark(m1)).toBeNull();
  });

  it("a secret that arrives while the pass runs leaves nothing kept", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const pass = m1.reach.pass.bind(m1.reach);
    jest.spyOn(m1.reach, "pass").mockImplementationOnce(async (c, o) => {
      const r = await pass(c, o);
      // A sibling's secret lands before the pass's mark is written.
      await m1.db.runInTransaction(tx =>
        m1.store.putSecret(CONV, "invite", 99, new Uint8Array(32), tx as never),
      );
      return r;
    });
    // MUTATION: the epoch not checked — the box the new secret opens is never read.
    await m1.runtime.reachNow(CONV, "test", false);
    expect(keptMark(m1)).toBeNull();
  });
});

describe("the pass says whether it settled", () => {
  it("a step refused by name, or a slot asked for and not served, is not settled", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const own = w.devices.get("own")!;
    jest.spyOn(w.double, "slotIndex").mockRejectedValueOnce(new GlogBudgetError("read token"));
    // MUTATION: always settled — a refused step keeps the mark and is never done again.
    expect((await m1.reach.pass(CONV, { writeSlot: false })).settled).toBe(false);
    w.slotProfiles.set(accountOf("own"), { bytes: enc("own at epoch 2"), stamp: "1:2" });
    await own.runtime.rewriteStaleSlots("profile-rotated");
    jest.spyOn(w.double, "slotGet").mockResolvedValueOnce([]);
    expect((await m1.reach.pass(CONV, { writeSlot: false })).settled).toBe(false);
    // Served this time: accepted, settled.
    expect((await m1.reach.pass(CONV, { writeSlot: false })).settled).toBe(true);
  });

  it("a slot that waits for a door is not settled", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const own = w.devices.get("own")!;
    w.slotProfiles.set(accountOf("own"), { bytes: enc("own at epoch 2"), stamp: "1:2" });
    await own.runtime.rewriteStaleSlots("profile-rotated");
    jest.spyOn(m1.peers, "hasLiveDoorFrom").mockResolvedValue(false);
    const r = await m1.reach.pass(CONV, { writeSlot: false });
    expect(r.slots).toContainEqual({
      accountId: accountOf("own"),
      verdict: "GROUP_SLOT_AWAITING_DOOR",
    });
    expect(r.settled).toBe(false);
  });
});

describe("the store keeps the last look's mark", () => {
  const epochOf = (d: Device): number =>
    (
      d.db.raw
        .prepare(`SELECT reach_epoch FROM group_logs WHERE conversation_id = ?`)
        .get(CONV) as {
        reach_epoch: number;
      }
    ).reach_epoch;

  it("a secret clears the group's mark and raises its epoch in its own transaction, and a mark of an older epoch is not written", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    await m1.db.runInTransaction(tx =>
      m1.store.putReachMark(CONV, "1:aa", epochOf(m1), tx as never),
    );
    const before = epochOf(m1);
    // A second group's row, untouched by this group's secret.
    m1.db.raw
      .prepare(
        `INSERT INTO group_logs (conversation_id, log_id, state, mode, reach_mark)
         SELECT 'other', 'ff' || substr(log_id, 3), state, 'prefix', '1:bb' FROM group_logs WHERE conversation_id = ?`,
      )
      .run(CONV);
    await m1.db.runInTransaction(tx =>
      m1.store.putSecret(CONV, "invite", 98, new Uint8Array(32), tx as never),
    );
    // MUTATION: the mark kept across a new secret.
    expect(keptMark(m1)).toBeNull();
    expect(epochOf(m1)).toBe(before + 1);
    expect(
      (
        m1.db.raw
          .prepare(`SELECT reach_mark FROM group_logs WHERE conversation_id = 'other'`)
          .get() as {
          reach_mark: string;
        }
      ).reach_mark,
    ).toBe("1:bb");
    // MUTATION: written whatever the epoch — a pass begun before the secret keeps its mark.
    expect(
      await m1.db.runInTransaction(tx => m1.store.putReachMark(CONV, "1:cc", before, tx as never)),
    ).toBe(false);
    expect(keptMark(m1)).toBeNull();
  });

  it("saving the log's row keeps both columns", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    await m1.db.runInTransaction(async tx => {
      await m1.store.putReachMark(CONV, "1:aa", epochOf(m1), tx as never);
      await m1.store.save((await m1.store.load(CONV, tx as never))!, tx as never);
    });
    expect(keptMark(m1)).toBe("1:aa");
  });

  it("a page that applied an entry clears the mark and raises the epoch, in the page's transaction", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const raised = jest.spyOn(m1.store, "reachInputChanged");
    const applied = jest.spyOn(m1.applier, "applyPage");
    await w.invite("own", "m2");
    await w.quiesce();
    const pages = await Promise.all(applied.mock.results.map(r => r.value));
    expect(pages.some(p => p.entriesApplied > 0)).toBe(true);
    // MUTATION: not raised — a look that read the old set keeps its mark past the new member.
    expect(raised).toHaveBeenCalledWith(CONV, expect.anything());
    // An empty page raises nothing.
    raised.mockClear();
    await m1.db.runInTransaction(tx => m1.applier.applyPage(CONV, [], tx as never));
    expect(raised).not.toHaveBeenCalled();
  });

  it("lists the live groups this device knows it is behind on, never a frozen one or one at its tail", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const behind = () => m1.db.runInTransaction(tx => m1.store.behindConversations(tx as never));
    expect(await behind()).toEqual([]);
    const tail = (await m1.store.load(CONV, m1.db as never))!.tailRev!;
    m1.db.raw
      .prepare(
        `INSERT INTO group_log_receipts_held (conversation_id, rev, entry_hash, receipt) VALUES (?, ?, ?, ?)`,
      )
      .run(CONV, tail + 1, "00".repeat(32), "AA==");
    // MUTATION: a receipt above the tail not read — a group whose notice was cut off waits.
    expect(await behind()).toEqual([CONV]);
    m1.db.raw
      .prepare(`UPDATE group_logs SET status = 'GROUP_LOG_EQUIVOCATED' WHERE conversation_id = ?`)
      .run(CONV);
    expect(await behind()).toEqual([]);
  });
});

describe("a notice held before the group log attaches", () => {
  it("notes its receipt at once, so the group is known to be behind", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const own = w.devices.get("own")!;
    // own appends an entry; m1 has not read it.
    await w.invite("own", "m2");
    await w.quiesce();
    const e = (await own.store.entries(CONV, own.db as never)).at(-1)!;
    // m1 applied it already in this world: its tail is set back, as if the notice were the news.
    m1.db.raw
      .prepare(`UPDATE group_logs SET tail_rev = ? WHERE conversation_id = ?`)
      .run(e.rev - 1, CONV);
    m1.db.raw.prepare(`DELETE FROM group_log_receipts_held WHERE conversation_id = ?`).run(CONV);
    const s = (await m1.store.load(CONV, m1.db as never))!;
    expect(e.rev).toBeGreaterThan(s.tailRev!);
    const noted = await m1.db.runInTransaction(tx =>
      noteHeldNoticeReceipt(
        { store: m1.store, receiptKeys: () => [TEST_GLOG_RECEIPT_PUB] },
        { logId: s.logId, rev: e.rev, entryHash: e.entryHash, receipt: e.receipt },
        tx as never,
      ),
    );
    expect(noted).toBe(true);
    expect(await m1.db.runInTransaction(tx => m1.store.behindConversations(tx as never))).toEqual([
      CONV,
    ]);
    // A receipt the pinned keys did not sign is not noted.
    expect(
      await m1.db.runInTransaction(tx =>
        noteHeldNoticeReceipt(
          { store: m1.store, receiptKeys: () => [TEST_GLOG_RECEIPT_PUB] },
          { logId: s.logId, rev: e.rev + 1, entryHash: e.entryHash, receipt: new Uint8Array(64) },
          tx as never,
        ),
      ),
    ).toBe(false);
  });
});

describe("one read of a group's log at a time", () => {
  it("reads asked while one runs join it, and it reads once more: never a burst", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    // The log's server answers when let: the first read is out while the others are asked. Every
    // read's answer is kept, so none is left hanging whatever the runtime sends.
    const answers: Array<() => void> = [];
    const read = jest.spyOn(m1.reader, "catchUpMarked").mockImplementation(
      () =>
        new Promise(resolve => {
          answers.push(() => resolve({ reports: [], changeMark: null }));
        }),
    );
    const tick = () => new Promise(r => setImmediate(r));
    const answerAll = async () => {
      while (answers.length > 0) {
        answers.shift()!();
        await tick();
      }
    };
    // Three asks of the same group (a parked key, a roster advance, a notice).
    const asks = [m1.runtime.readForKey(CONV)];
    await tick();
    asks.push(m1.runtime.readForKey(CONV));
    await tick();
    asks.push(m1.runtime.readForKey(CONV));
    await tick();
    // MUTATION: no single flight — three reads of one log.
    expect(read).toHaveBeenCalledTimes(1);
    await answerAll();
    await Promise.all(asks);
    // The joiners' one more read, after the first.
    expect(read).toHaveBeenCalledTimes(2);
  });
});

describe("a read again that fails", () => {
  it("reaches the joiners as their failure, and the runner keeps what it read", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const answers: Array<{ ok: () => void; fail: (e: unknown) => void }> = [];
    const read = jest.spyOn(m1.reader, "catchUpMarked").mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          answers.push({ ok: () => resolve({ reports: [], changeMark: null }), fail: reject });
        }),
    );
    const tick = () => new Promise(r => setImmediate(r));
    const runner = m1.runtime.readForKey(CONV);
    await tick();
    // A roster advance asks while the first read is out: it joins, and the read runs again.
    const joiner = m1.runtime.readOnRosterAdvance(accountOf("own"), 7);
    const joinerSettled = jest.fn();
    joiner.then(joinerSettled, joinerSettled);
    await tick();
    expect(read).toHaveBeenCalledTimes(1);
    answers.shift()!.ok();
    for (let i = 0; i < 5 && answers.length === 0; i++) await tick();
    expect(read).toHaveBeenCalledTimes(2);
    answers.shift()!.fail(new Error("the read again failed"));
    for (let i = 0; i < 5 && joinerSettled.mock.calls.length === 0; i++) await tick();
    expect(joinerSettled).toHaveBeenCalled();
    // MUTATION: answered as read — the joiner counts a read that failed, and its roster advance
    //   is never asked again.
    await expect(joiner).rejects.toThrow("the read again failed");
    await expect(runner).resolves.toBeUndefined();
    // Not counted as read: the same advance asks again, and reads.
    const again = m1.runtime.readOnRosterAdvance(accountOf("own"), 7);
    for (let i = 0; i < 5 && answers.length === 0; i++) await tick();
    answers.shift()!.ok();
    expect(await again).toBe(1);
  });
});

describe("the inbox while the group log is not attached", () => {
  it("notes a held notice's receipt in the deposit's transaction, and only a notice's", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const noted: string[] = [];
    const inbox = new GroupLogControlInbox({
      db: m1.db as never,
      nowMs: () => 0,
      noteHeldNotice: async c => void noted.push(c.type),
      attachFollows: () => true,
    });
    const s = (await m1.store.load(CONV, m1.db as never))!;
    await m1.db.runInTransaction(async tx => {
      await inbox.onControl(
        { userId: accountOf("own"), deviceId: "d" },
        {
          type: "glog.notice",
          logId: s.logId,
          rev: 9,
          entryHash: new Uint8Array(32),
          receipt: new Uint8Array(64),
        },
        tx as never,
      );
      await inbox.onControl(
        { userId: accountOf("own"), deviceId: "d" },
        { type: "group.secret-want", logId: s.logId, k: 1 },
        tx as never,
      );
    });
    // MUTATION: not noted — until the attach, the group is not known to be behind.
    expect(noted).toEqual(["glog.notice"]);
  });

  it("in a push wake's stack, where no attach follows, the notice is held without its receipt: a listed member's later message is not held for it", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const own = w.devices.get("own")!;
    await w.invite("own", "m2");
    await w.quiesce();
    const e = (await own.store.entries(CONV, own.db as never)).at(-1)!;
    // m1 has not read that entry: its tail set back, no receipt held.
    m1.db.raw
      .prepare(`UPDATE group_logs SET tail_rev = ? WHERE conversation_id = ?`)
      .run(e.rev - 1, CONV);
    m1.db.raw.prepare(`DELETE FROM group_log_receipts_held WHERE conversation_id = ?`).run(CONV);
    const s = (await m1.store.load(CONV, m1.db as never))!;
    const inboxFor = (attach: boolean) =>
      new GroupLogControlInbox({
        db: m1.db as never,
        nowMs: () => 0,
        noteHeldNotice: (c, tx) =>
          noteHeldNoticeReceipt(
            { store: m1.store, receiptKeys: () => [TEST_GLOG_RECEIPT_PUB] },
            c,
            tx as never,
          ),
        attachFollows: () => attach,
      });
    const notice = {
      type: "glog.notice" as const,
      logId: s.logId,
      rev: e.rev,
      entryHash: e.entryHash,
      receipt: e.receipt,
    };
    // What the opener asks before it reads a listed member's message.
    const listedWaits = () =>
      m1.db.runInTransaction(tx =>
        makeGroupMembershipSource({ store: m1.store }).behindOnDepartures(CONV, tx as never),
      );
    const held = () =>
      (
        m1.db.raw.prepare(`SELECT COUNT(*) AS n FROM group_log_controls_held`).get() as {
          n: number;
        }
      ).n;
    await m1.db.runInTransaction(tx =>
      inboxFor(false).onControl({ userId: accountOf("own"), deviceId: "d" }, notice, tx as never),
    );
    // Held as a control for the next attach, as today; nothing noted.
    expect(held()).toBe(1);
    // MUTATION: noted whatever follows — the wake holds the member's message behind a read that
    //   never comes in its stack, and it is not told.
    expect(await listedWaits()).toBe(false);
    // The same notice where the serving run has begun: noted, and the member's message waits for
    // the read the attach makes first.
    await m1.db.runInTransaction(tx =>
      inboxFor(true).onControl({ userId: accountOf("own"), deviceId: "d" }, notice, tx as never),
    );
    expect(await listedWaits()).toBe(true);
  });
});
