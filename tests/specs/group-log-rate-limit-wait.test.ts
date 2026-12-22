/**
 * A group-log read the server rate-limited past the call's own waits (four
 * phones on one Wi-Fi, one public address, `group-log-box-index` refused `scope=per_ip`).
 *
 * The limit is a fact of the network, not a failure: it is a named wait (`glog.rate_limit_wait`,
 * a warn — never `after_commit.failed` as an ERROR), the receipt the notice brought stays held,
 * and the work is run again once the server's `retry_after` has passed, on the stack's lifetime
 * timers — never left to the next notice or the daily read. A real failure stays an ERROR.
 */
import { logger } from "@/infrastructure/logger";
import {
  RATE_LIMIT_MAX_WAIT_MS,
  RATE_LIMIT_MIN_WAIT_MS,
  RATE_LIMIT_UNNAMED_WAIT_MS,
} from "@/infrastructure/grouplog/GroupLogRuntime";
import { readGroupLogControl } from "@/infrastructure/grouplog/control";
import { GlogRateLimitedError } from "@/infrastructure/grouplog/transport";
import { logStepFailure } from "@/infrastructure/sync/failureLog";
import type { Tx } from "@/infrastructure/db";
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

const limited = (fn: string, ms: number | null) =>
  new GlogRateLimitedError(fn, ms, "per_ip", "rate limit exceeded (scope=per_ip)");

let info: jest.SpyInstance;
let warn: jest.SpyInstance;
let error: jest.SpyInstance;
beforeEach(() => {
  info = jest.spyOn(logger, "info");
  warn = jest.spyOn(logger, "warn");
  error = jest.spyOn(logger, "error");
});
afterEach(() => jest.restoreAllMocks());
const said = (spy: jest.SpyInstance, name: string) =>
  spy.mock.calls.filter(([e]) => e === name).map(([, x]) => x);

const pending = (w: World, user: User) => w.timers.filter(t => !t.cleared && t.user === user);
const settle = async () => {
  for (let i = 0; i < 200; i++) await new Promise(r => setImmediate(r));
};

/**
 * `own` lands an entry (m2 invited) and its notice to m1 is handed to m1's runtime, the
 * after-commit jobs run as production runs them (`makeAfterCommit`: a job's failure said by
 * `logStepFailure("after_commit.failed", …, {label})`).
 */
async function noticeToM1(w: World): Promise<number> {
  await w.invite("own", "m2");
  for (let i = 0; i < 5; i++) await w.pump("own");
  await w.runDuties();
  const notices = w.mail.filter(m => m.to === "m1" && m.type === "glog.notice");
  expect(notices.length).toBeGreaterThan(0);
  w.mail.length = 0;
  const m1 = w.devices.get("m1")!;
  for (const n of notices) {
    const c = readGroupLogControl(n.type, n.body);
    await m1.db.runInTransaction((tx: Tx) =>
      m1.runtime.onControl({ userId: accountOf("own"), deviceId: "d1" }, c, tx),
    );
  }
  for (const work of w.afterQueues.get("m1")!.splice(0)) {
    await w.lifetime.job("after_commit", work, err =>
      logStepFailure("after_commit.failed", err, { label: "glog.read_on_notice" }),
    );
  }
  return w.tailOf("own");
}

describe("a notice's read rate-limited past the in-place waits", () => {
  it("is a named wait, never an ERROR, and the entry is read once retry_after passes", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const before = await w.tailOf("m1");
    jest
      .spyOn(m1.reader, "catchUpMarked")
      .mockRejectedValueOnce(limited("group-log-read", 366))
      .mockRejectedValue(limited("group-log-read", 366));
    const ownTail = await noticeToM1(w);
    expect(ownTail).toBeGreaterThan(before);
    // MUTATION (catchUp straight): `after_commit.failed` is an ERROR.
    expect(error).not.toHaveBeenCalled();
    expect(said(warn, "after_commit.failed")).toEqual([]);
    expect(said(warn, "glog.notice_entry_unread")).toEqual([]);
    expect(said(warn, "glog.rate_limit_wait")).toContainEqual(
      expect.objectContaining({
        conversation_id: CONV,
        step: "read",
        cause: "notice",
        fn: "group-log-read",
        limit: "per_ip",
        retry_after_ms: 366,
        // The server named 366 ms: the re-run waits the floor (RATE_LIMIT_MIN_WAIT_MS).
        rerun_in_ms: RATE_LIMIT_MIN_WAIT_MS,
      }),
    );
    // MUTATION (no re-run): nothing is scheduled; the entry waits for a day.
    expect(pending(w, "m1").map(t => t.ms)).toEqual([RATE_LIMIT_MIN_WAIT_MS]);
    expect(m1.runtime.waitsOnRateLimit(CONV)).toBe(true);
    expect(await w.tailOf("m1")).toBe(before);

    // Limited again at the re-run: it waits again, the server's new wait.
    let t = pending(w, "m1")[0];
    t.cleared = true;
    t.fn();
    await settle();
    await w.lifetime.idle();
    expect(error).not.toHaveBeenCalled();
    expect(pending(w, "m1").map(x => x.ms)).toEqual([RATE_LIMIT_MIN_WAIT_MS]);

    // The server lets it through: the entry is read.
    jest.mocked(m1.reader.catchUpMarked).mockRestore();
    t = pending(w, "m1")[0];
    t.cleared = true;
    t.fn();
    await settle();
    await w.lifetime.idle();
    expect(await w.tailOf("m1")).toBe(ownTail);
    expect(said(info, "glog.read_after_rate_limit")).toContainEqual(
      expect.objectContaining({ conversation_id: CONV, read: true }),
    );
    expect(m1.runtime.waitsOnRateLimit(CONV)).toBe(false);
    expect(pending(w, "m1")).toEqual([]);
    expect(error).not.toHaveBeenCalled();
  });

  it("the observed case: the notice's page is read, its reach meets the box-index limit — a wait, no ERROR", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const pass = jest
      .spyOn(m1.reach, "pass")
      .mockRejectedValueOnce(limited("group-log-box-index", 366));
    const ownTail = await noticeToM1(w);
    expect(await w.tailOf("m1")).toBe(ownTail);
    expect(error).not.toHaveBeenCalled();
    expect(said(warn, "glog.notice_entry_unread")).toEqual([]);
    expect(said(warn, "glog.rate_limit_wait")).toContainEqual(
      expect.objectContaining({ step: "reach", fn: "group-log-box-index", retry_after_ms: 366 }),
    );
    const calls = pass.mock.calls.length;
    const t = pending(w, "m1")[0];
    expect(t.ms).toBe(RATE_LIMIT_MIN_WAIT_MS);
    t.cleared = true;
    t.fn();
    await settle();
    await w.lifetime.idle();
    expect(pass.mock.calls.length).toBe(calls + 1);
    expect(pending(w, "m1")).toEqual([]);
    expect(error).not.toHaveBeenCalled();
  });

  it("a limit that names no wait is run again after the client's own bound", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    jest.spyOn(m1.reader, "catchUpMarked").mockRejectedValueOnce(limited("group-log-read", null));
    await noticeToM1(w);
    expect(pending(w, "m1").map(t => t.ms)).toEqual([RATE_LIMIT_UNNAMED_WAIT_MS]);
    expect(error).not.toHaveBeenCalled();
  });

  it("a real read failure stays an ERROR, said by name, and schedules nothing", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const boom = new Error("applier exploded");
    jest.spyOn(m1.reader, "catchUpMarked").mockRejectedValueOnce(boom);
    await noticeToM1(w);
    expect(error).toHaveBeenCalledWith("after_commit.failed", boom, {
      label: "glog.read_on_notice",
    });
    expect(said(warn, "glog.notice_entry_unread")).toHaveLength(1);
    expect(pending(w, "m1")).toEqual([]);
  });

  it("the stack's stop cancels the wait", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    jest.spyOn(m1.reader, "catchUpMarked").mockRejectedValueOnce(limited("group-log-read", 366));
    await noticeToM1(w);
    expect(pending(w, "m1")).toHaveLength(1);
    m1.runtime.stop();
    expect(pending(w, "m1")).toEqual([]);
    expect(m1.runtime.waitsOnRateLimit(CONV)).toBe(false);
  });
});

describe("a reach pass rate-limited (group-log-box-index)", () => {
  it("is a named wait, and the pass runs again with its slot at the server's retry_after", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const pass = jest
      .spyOn(m1.reach, "pass")
      .mockRejectedValueOnce(limited("group-log-box-index", 2_000));
    // MUTATION (rethrown): the reach rejects and its starter says an ERROR.
    await expect(m1.runtime.reachNow(CONV, "page", true)).resolves.toBeUndefined();
    expect(said(warn, "glog.rate_limit_wait")).toContainEqual(
      expect.objectContaining({
        step: "reach",
        cause: "page",
        fn: "group-log-box-index",
        retry_after_ms: 2_000,
      }),
    );
    expect(pending(w, "m1").map(t => t.ms)).toEqual([2_000]);
    // A second limit with a shorter wait joins it: one timer, the later due time holds.
    pass.mockRejectedValueOnce(limited("group-log-box-index", 500));
    await m1.runtime.reachNow(CONV, "slot", false);
    expect(pending(w, "m1").map(t => t.ms)).toEqual([2_000]);
    const t = pending(w, "m1")[0];
    t.cleared = true;
    t.fn();
    await settle();
    await w.lifetime.idle();
    expect(pass).toHaveBeenLastCalledWith(CONV, { writeSlot: true });
    expect(said(info, "glog.read_after_rate_limit")).toContainEqual(
      expect.objectContaining({ read: false, reach: true }),
    );
    expect(said(info, "glog.reach_pass")).toContainEqual(
      expect.objectContaining({ reason: "after-rate-limit" }),
    );
    expect(pending(w, "m1")).toEqual([]);
    expect(error).not.toHaveBeenCalled();
  });

  it("a longer wait named while one waits replaces the earlier timer", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    jest
      .spyOn(m1.reach, "pass")
      .mockRejectedValueOnce(limited("group-log-box-index", 500))
      .mockRejectedValueOnce(limited("group-log-box-index", 2_000));
    await m1.runtime.reachNow(CONV, "page", false);
    await m1.runtime.reachNow(CONV, "slot", false);
    // MUTATION (an earlier timer kept): the re-run goes at 500 ms, inside the server's wait.
    expect(pending(w, "m1").map(t => t.ms)).toEqual([2_000]);
  });

  it("a real reach failure still rejects (its starter says the ERROR)", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const boom = new Error("box unreadable");
    jest.spyOn(m1.reach, "pass").mockRejectedValueOnce(boom);
    await expect(m1.runtime.reachNow(CONV, "page", false)).rejects.toBe(boom);
    expect(pending(w, "m1")).toEqual([]);
  });
});

describe("a key's read and a roster advance's read rate-limited (catchUpMeasured)", () => {
  it("wait by name and read at the server's retry_after, never their job's ERROR", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const catchUp = jest
      .spyOn(m1.reader, "catchUpMarked")
      .mockRejectedValueOnce(limited("group-log-read", 700));
    // MUTATION (catchUp straight): readForKey rejects; `glog.read_for_key_failed` is an ERROR.
    await expect(m1.runtime.readForKey(CONV)).resolves.toBeUndefined();
    expect(said(warn, "glog.rate_limit_wait")).toContainEqual(
      expect.objectContaining({ step: "read", cause: "glog.read_for_key", retry_after_ms: 700 }),
    );
    expect(said(info, "glog.read_for_key")).toEqual([]);
    const t = pending(w, "m1")[0];
    expect(t.ms).toBe(RATE_LIMIT_MIN_WAIT_MS);
    t.cleared = true;
    t.fn();
    await settle();
    await w.lifetime.idle();
    expect(catchUp).toHaveBeenCalledTimes(2);
    expect(error).not.toHaveBeenCalled();
  });
});

describe("a start's read of a group rate-limited", () => {
  it("is the group's wait, never its failure: the read and the look run at the server's time", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const catchUp = jest
      .spyOn(m1.reader, "catchUpMarked")
      .mockRejectedValueOnce(limited("group-log-read", 1_500));
    // MUTATION (catchUp straight): the limit is thrown, the group fails, and its log is not
    //   read again until the next launch.
    await expect(m1.runtime.dailyRead(CONV, "start")).resolves.toBe("waiting");
    expect(said(warn, "glog.rate_limit_wait")).toContainEqual(
      expect.objectContaining({ step: "read", conversation_id: CONV }),
    );
    const pass = jest.spyOn(m1.reach, "pass");
    const t = pending(w, "m1")[0];
    t.cleared = true;
    t.fn();
    await settle();
    await w.lifetime.idle();
    // The wait reads the log and then looks at the slots and boxes, as the check would have.
    expect(catchUp).toHaveBeenCalledTimes(2);
    expect(pass).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
  });
});

describe("The re-run's bounds and what a failure must not lose", () => {
  it("bounds the server's wait by facts: a floor of a second, a cap of a day", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    jest.spyOn(m1.reach, "pass").mockRejectedValueOnce(limited("group-log-box-index", 1));
    // MUTATION (taken as named): a 1 ms timer — a near-hot loop of refused calls.
    await m1.runtime.reachNow(CONV, "page", false);
    expect(pending(w, "m1").map(t => t.ms)).toEqual([RATE_LIMIT_MIN_WAIT_MS]);
    m1.runtime.stop();
    const w2 = await connectedGroup();
    const n1 = w2.devices.get("m1")!;
    jest
      .spyOn(n1.reach, "pass")
      .mockRejectedValueOnce(limited("group-log-box-index", 30 * 86_400_000));
    // MUTATION (taken as named): 30 days overflows setTimeout, which fires at once.
    await n1.runtime.reachNow(CONV, "page", false);
    expect(pending(w2, "m1").map(t => t.ms)).toEqual([RATE_LIMIT_MAX_WAIT_MS]);
    expect(RATE_LIMIT_MAX_WAIT_MS).toBeLessThan(2 ** 31 - 1);
  });

  it("a re-run whose read fails for real still runs the reach it held, with its slot", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const boom = new Error("applier exploded");
    const catchUp = jest
      .spyOn(m1.reader, "catchUpMarked")
      .mockRejectedValueOnce(limited("group-log-read", 2_000))
      .mockRejectedValueOnce(boom);
    const pass = jest
      .spyOn(m1.reach, "pass")
      .mockRejectedValueOnce(limited("group-log-box-index", 2_000));
    await m1.runtime.readForKey(CONV);
    await m1.runtime.reachNow(CONV, "set-moved", true);
    expect(pending(w, "m1").map(t => t.ms)).toEqual([2_000]);
    const t = pending(w, "m1")[0];
    t.cleared = true;
    t.fn();
    await settle();
    await w.lifetime.idle();
    expect(catchUp).toHaveBeenCalledTimes(2);
    // MUTATION (the reach skipped on a failed read): the reach and its slot are lost.
    expect(pass).toHaveBeenLastCalledWith(CONV, { writeSlot: true });
    expect(said(info, "glog.reach_pass")).toContainEqual(
      expect.objectContaining({ reason: "after-rate-limit" }),
    );
    // The read's failure is still said as the job's ERROR.
    expect(error).toHaveBeenCalledWith("glog.job_failed", boom, {
      label: "glog.read_after_rate_limit",
    });
  });

  it("a roster advance whose read only waits is not recorded: the next proof asks again", async () => {
    const w = await connectedGroup();
    const own = w.devices.get("own")!;
    const catchUp = jest
      .spyOn(own.reader, "catchUpMarked")
      .mockRejectedValueOnce(limited("group-log-read", 2_000));
    // MUTATION (recorded and counted): 1, and the second proof below reads nothing.
    expect(await own.runtime.readOnRosterAdvance(accountOf("m1"), 4)).toBe(0);
    expect(await own.runtime.readOnRosterAdvance(accountOf("m1"), 4)).toBe(1);
    expect(catchUp).toHaveBeenCalledTimes(2);
  });

  it("a secret want's re-read rate-limited (glog.secret_reread) is the same named wait", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const logId = (await m1.db.runInTransaction(tx => m1.store.load(CONV, tx)))!.logId;
    jest.spyOn(m1.memberKeys, "onSecret").mockResolvedValue("new");
    jest
      .spyOn(m1.runtime as unknown as { oweSecretWant: () => Promise<boolean> }, "oweSecretWant")
      .mockResolvedValue(true);
    const settleSpy = jest
      .spyOn(m1.runtime, "settleSecretWant")
      .mockRejectedValueOnce(limited("group-log-read", 3_000));
    await m1.db.runInTransaction((tx: Tx) =>
      m1.runtime.onControl(
        { userId: accountOf("m1"), deviceId: "d2" },
        { type: "group.secret", logId, secrets: [], ownerRoots: [] } as never,
        tx,
      ),
    );
    for (const work of w.afterQueues.get("m1")!.splice(0)) {
      await w.lifetime.job("after_commit", work, err =>
        logStepFailure("after_commit.failed", err, { label: "glog.secret_reread" }),
      );
    }
    // MUTATION (settleSecretWant straight): `after_commit.failed` is an ERROR, no wait.
    expect(error).not.toHaveBeenCalled();
    expect(said(warn, "glog.rate_limit_wait")).toContainEqual(
      expect.objectContaining({ step: "secret-want", cause: "secret", retry_after_ms: 3_000 }),
    );
    const t = pending(w, "m1").find(x => x.ms === 3_000)!;
    t.cleared = true;
    t.fn();
    await settle();
    await w.lifetime.idle();
    expect(settleSpy).toHaveBeenCalledTimes(2);
    expect(said(info, "glog.secret_want_settled")).toContainEqual(
      expect.objectContaining({ conversation_id: CONV }),
    );
    expect(error).not.toHaveBeenCalled();
  });
});

describe("a re-run's failed read never skips the secret want it held", () => {
  it("settles the held want (and says the read's failure as the job's ERROR)", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const logId = (await m1.db.runInTransaction(tx => m1.store.load(CONV, tx)))!.logId;
    const boom = new Error("applier exploded");
    const catchUp = jest
      .spyOn(m1.reader, "catchUpMarked")
      .mockRejectedValueOnce(limited("group-log-read", 3_000))
      .mockRejectedValueOnce(boom);
    // The wait holds a read (a key's read, limited)…
    await m1.runtime.readForKey(CONV);
    // …and the owed secret want (its re-read, limited).
    jest.spyOn(m1.memberKeys, "onSecret").mockResolvedValue("new");
    jest
      .spyOn(m1.runtime as unknown as { oweSecretWant: () => Promise<boolean> }, "oweSecretWant")
      .mockResolvedValue(true);
    const settleSpy = jest
      .spyOn(m1.runtime, "settleSecretWant")
      .mockRejectedValueOnce(limited("group-log-read", 3_000));
    await m1.db.runInTransaction((tx: Tx) =>
      m1.runtime.onControl(
        { userId: accountOf("m1"), deviceId: "d2" },
        { type: "group.secret", logId, secrets: [], ownerRoots: [] } as never,
        tx,
      ),
    );
    for (const work of w.afterQueues.get("m1")!.splice(0)) {
      await w.lifetime.job("after_commit", work, err =>
        logStepFailure("after_commit.failed", err, { label: "glog.secret_reread" }),
      );
    }
    expect(pending(w, "m1").map(t => t.ms)).toEqual([3_000]);
    const t = pending(w, "m1")[0];
    t.cleared = true;
    t.fn();
    await settle();
    await w.lifetime.idle();
    expect(catchUp).toHaveBeenCalledTimes(2);
    // MUTATION (the want in the read's try): the want is never settled again.
    expect(settleSpy).toHaveBeenCalledTimes(2);
    expect(said(info, "glog.secret_want_settled")).toContainEqual(
      expect.objectContaining({ conversation_id: CONV }),
    );
    expect(error).toHaveBeenCalledWith("glog.job_failed", boom, {
      label: "glog.read_after_rate_limit",
    });
  });
});
