/**
 * Every transport's own deadline, passed while the app was suspended, is an interruption.
 *
 * On an iPhone back from about a minute in the background, a dev build drew a red box for
 * `profile.open_failed`: "door socket: door.keys had no answer [timeout]". The door socket's
 * request timer is its own, not the RPC clients', and fired at the return as a timeout of a
 * door that never answered. The same return warned `glog.daily_group_failed` and
 * `presence.update.failed` for calls already marked interrupted. A deadline that fires far
 * past its due time was held back by the device (`suspension.ts`): the door socket's request,
 * its upgrade, and a bounded fetch are interrupted, recognised by `isInterruption`, and every
 * line that says one is an info; the next pass does the work. A deadline that fires on time
 * keeps its name and its level.
 */
import { relationsBy } from "../helpers/profileFixture";
import {
  DoorSocketError,
  DoorSocketPool,
  type DoorSocketLike,
} from "@/infrastructure/delivery/DoorSocketPool";
import type { HeldDoor } from "@/infrastructure/delivery/interfaces";
import { MailboxPuller } from "@/infrastructure/delivery/MailboxPuller";
import { PresenceByDoor } from "@/infrastructure/delivery/presenceByDoor";
import { fetchWithin, RequestDeadlineError } from "@/infrastructure/sdk/boundedFetch";
import { Logger, logger } from "@/infrastructure/logger";
import { ProfileSync } from "@/infrastructure/profile/ProfileSync";
import { InfraLifetime } from "@/infrastructure/infraLifetime";
import { ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { SUSPENSION_GAP_MS, isInterruption } from "@/infrastructure/sync/suspension";
import { STEP_INTERRUPTED_EVENT, logStepFailure } from "@/infrastructure/sync/failureLog";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { fakeSealer } from "../helpers/profileFixture";
import { SELF } from "../helpers/profileDistributionHarness";

const door = (id: string): HeldDoor => ({
  doorId: id,
  token: `${id}.mac`,
  expiresMin: 99_999_999,
  handshake: null,
});

class FakeSocket implements DoorSocketLike {
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  sent: string[] = [];
  send(data: string) {
    this.sent.push(data);
  }
  close() {}
}

const BUDGET = 1_000;
/** The wall clock's jump while no JS ran: a minute in the background. */
const SUSPENDED = 60_000;

let sockets: FakeSocket[];
/** What the wall clock gained while the app was suspended. */
let suspendedMs: number;
const pool = () =>
  new DoorSocketPool({
    socketUrl: "wss://gw/v1/functions/rpc-router/ws",
    namespace: "ns",
    open: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
    now: () => Date.now() + suspendedMs,
    config: { requestTimeoutMs: BUDGET },
  });

/** A call on an open socket, its frame written. */
async function sentCall(p: DoorSocketPool): Promise<{ failed: Promise<unknown> }> {
  const failed = p.call(door("a"), "door.keys", {}, { cls: "background" }).catch(e => e);
  await jest.advanceTimersByTimeAsync(1);
  sockets[0].onopen?.();
  await jest.advanceTimersByTimeAsync(1);
  expect(sockets[0].sent).toHaveLength(1);
  return { failed };
}

let errorLog: jest.SpyInstance;
let warnLog: jest.SpyInstance;
let infoLog: jest.SpyInstance;
const named = (spy: jest.SpyInstance, msg: string) => spy.mock.calls.filter(c => c[0] === msg);

beforeEach(() => {
  sockets = [];
  suspendedMs = 0;
  errorLog = jest.spyOn(logger, "error").mockImplementation(() => undefined);
  warnLog = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  infoLog = jest.spyOn(logger, "info").mockImplementation(() => undefined);
  jest.spyOn(logger, "debug").mockImplementation(() => undefined);
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe("the door socket's request deadline", () => {
  beforeEach(() => jest.useFakeTimers());

  it("passed while the app was suspended, fails the call interrupted", async () => {
    const p = pool();
    const { failed } = await sentCall(p);
    suspendedMs = SUSPENDED;
    await jest.advanceTimersByTimeAsync(BUDGET);
    const err = (await failed) as DoorSocketError;
    expect(err).toBeInstanceOf(DoorSocketError);
    // MUTATION: left a timeout — the return from the background reads as a door that never answered.
    expect(err.failure).toBe("interrupted");
    expect(isInterruption(err)).toBe(true);
  });

  it("passed while the app ran, stays a timeout", async () => {
    const p = pool();
    const { failed } = await sentCall(p);
    // Late by less than the gap: a busy thread, not a suspension.
    suspendedMs = SUSPENSION_GAP_MS - 10;
    await jest.advanceTimersByTimeAsync(BUDGET);
    const err = (await failed) as DoorSocketError;
    expect(err.failure).toBe("timeout");
    expect(isInterruption(err)).toBe(false);
  });

  it("a socket that closed at the return, past the call's budget, fails it interrupted", async () => {
    const p = pool();
    const { failed } = await sentCall(p);
    suspendedMs = SUSPENDED;
    // MUTATION: always `closed` — whichever fires first decides what a suspension is.
    sockets[0].onclose?.({});
    expect(((await failed) as DoorSocketError).failure).toBe("interrupted");
  });

  it("a socket that closed within the call's budget fails it closed, as before", async () => {
    const p = pool();
    const { failed } = await sentCall(p);
    sockets[0].onclose?.({});
    const err = (await failed) as DoorSocketError;
    expect(err.failure).toBe("closed");
    expect(isInterruption(err)).toBe(false);
  });

  it("an upgrade held back by a suspension fails interrupted, and puts the door in no backoff", async () => {
    const p = pool();
    const failed = p.call(door("a"), "door.keys", {}, { cls: "background" }).catch(e => e);
    await jest.advanceTimersByTimeAsync(1);
    suspendedMs = SUSPENDED;
    await jest.advanceTimersByTimeAsync(BUDGET);
    expect(((await failed) as DoorSocketError).failure).toBe("interrupted");
    // MUTATION: counted as a failed upgrade — the next call fails `backing_off` without a try.
    p.call(door("a"), "door.keys", {}, { cls: "background" }).catch(() => undefined);
    await jest.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(2);
  });

  it("an upgrade that timed out while the app ran stays open_timeout", async () => {
    const p = pool();
    const failed = p.call(door("a"), "door.keys", {}, { cls: "background" }).catch(e => e);
    await jest.advanceTimersByTimeAsync(BUDGET + 1);
    expect(((await failed) as DoorSocketError).failure).toBe("open_timeout");
  });

  it("a step failing with it is said at info; a genuine door timeout keeps its WARN", () => {
    logStepFailure("deposit", new DoorSocketError("interrupted", "door.keys had no answer"));
    expect(named(infoLog, STEP_INTERRUPTED_EVENT)).toHaveLength(1);
    expect(named(warnLog, "deposit")).toEqual([]);
    logStepFailure("deposit", new DoorSocketError("timeout", "door.keys had no answer"));
    expect(named(warnLog, "deposit")).toHaveLength(1);
    expect(errorLog).not.toHaveBeenCalled();
  });
});

describe("a bounded fetch's deadline", () => {
  /** `fetch` that hangs until aborted; the wall clock jumps `jumpMs` while it hangs. */
  function hanging(jumpMs: number) {
    const realNow = Date.now.bind(Date);
    let offset = 0;
    jest.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
    return fetchWithin(
      ((_url: string, init: { signal: AbortSignal }) =>
        new Promise<Response>((_resolve, reject) => {
          offset = jumpMs;
          init.signal.addEventListener("abort", () => reject(new Error("aborted")));
        })) as never,
      20,
    );
  }

  it("passed while the app was suspended, is marked interrupted", async () => {
    const err = await hanging(SUSPENDED)("https://ipfs.io/ipfs/x").catch(e => e);
    expect(err).toBeInstanceOf(RequestDeadlineError);
    // MUTATION: never marked — a gateway read across a suspension is a red ERROR.
    expect(err.interrupted).toBe(true);
    expect(isInterruption(err)).toBe(true);
  });

  it("passed while the app ran, is a plain deadline", async () => {
    const err = await hanging(0)("https://ipfs.io/ipfs/x").catch(e => e);
    expect(err).toBeInstanceOf(RequestDeadlineError);
    expect(err.interrupted).toBe(false);
    expect(isInterruption(err)).toBe(false);
  });

  it("only the transports' own errors read as one", () => {
    // MUTATION: any error with the field or the failure — another layer's error read as ours.
    expect(isInterruption(Object.assign(new Error("x"), { interrupted: true }))).toBe(false);
    expect(isInterruption(Object.assign(new Error("x"), { failure: "interrupted" }))).toBe(false);
  });
});

describe("the logger", () => {
  /** A logger of its own, its console quiet: the level each line was written at. */
  function fresh() {
    for (const m of ["log", "debug", "info", "warn", "error"] as const) {
      jest.spyOn(console, m).mockImplementation(() => undefined);
    }
    const l = new Logger();
    const levels = (msg: string) => l.snapshot().filter(e => e.msg === msg);
    return { l, levels };
  }

  it("says an error that was an interruption at info, with the same key", () => {
    const { l, levels } = fresh();
    const err = new DoorSocketError(
      "interrupted",
      "door.keys had no answer: the app was suspended",
    );
    l.error("profile.open_failed", err, { userId: "u1" });
    // MUTATION: written as an error — the device's red box after a minute in the background.
    expect(levels("profile.open_failed")).toEqual([
      expect.objectContaining({
        level: "info",
        fields: { userId: "u1", interrupted: true, error: err.message },
      }),
    ]);
  });

  it("keeps a genuine timeout and any other error at ERROR", () => {
    const { l, levels } = fresh();
    l.error("profile.open_failed", new DoorSocketError("timeout", "door.keys had no answer"));
    l.error("profile.open_failed", new Error("boom"));
    expect(levels("profile.open_failed").map(e => e.level)).toEqual(["error", "error"]);
  });
});

describe("the lines said on the return", () => {
  it("presence by door: an interrupted poll is said at info, a real failure warns", async () => {
    const watcher = new PresenceByDoor({
      doors: {} as never,
      caller: {} as never,
      db: {} as never,
      setInterval: () => 0,
      clearInterval: () => undefined,
    });
    const poll = jest.spyOn(watcher, "pollOnce");
    poll.mockRejectedValueOnce(new DoorSocketError("interrupted", "door.presence had no answer"));
    watcher.watchOpenChat("peer")();
    await Promise.resolve();
    await Promise.resolve();
    // MUTATION: said as before — a WARN for every peer polled at the return.
    expect(named(warnLog, "presence.door_poll_failed")).toEqual([]);
    expect(named(infoLog, "presence.door_poll_failed")).toEqual([
      ["presence.door_poll_failed", { interrupted: true }],
    ]);
    poll.mockRejectedValueOnce(new DoorSocketError("timeout", "door.presence had no answer"));
    watcher.watchOpenChat("peer")();
    await Promise.resolve();
    await Promise.resolve();
    expect(named(warnLog, "presence.door_poll_failed")).toHaveLength(1);
  });

  it("the mailbox pull: an interrupted pull is said at info, a real failure warns", async () => {
    const puller = new MailboxPuller({} as never);
    const pull = jest.spyOn(puller, "pull");
    pull.mockRejectedValueOnce(new DoorSocketError("interrupted", "had no answer"));
    await puller.pullSaid("foreground");
    // MUTATION: said as before — a WARN at every return from the background.
    expect(named(warnLog, "mailbox.pull_failed")).toEqual([]);
    expect(named(infoLog, "mailbox.pull_failed")).toEqual([
      ["mailbox.pull_failed", { reason: "foreground", interrupted: true }],
    ]);
    pull.mockRejectedValueOnce(new Error("boom"));
    await puller.pullSaid("foreground");
    expect(named(warnLog, "mailbox.pull_failed")).toHaveLength(1);
  });

  describe("a profile read through a door", () => {
    let f: LocalDbFixture;
    let lifetime: InfraLifetime;
    let sync: ProfileSync | null = null;

    beforeAll(() => runRngHealthCheck());
    beforeEach(async () => {
      f = await makeLocalDb();
      lifetime = new InfraLifetime();
    });
    afterEach(async () => {
      sync?.stop();
      await f.close();
    });

    /** The level `profile.door_read_failed` was written at, through the real logger's rule. */
    async function readFailingWith(err: unknown): Promise<string[]> {
      for (const m of ["log", "debug", "info", "warn", "error"] as const) {
        jest.spyOn(console, m).mockImplementation(() => undefined);
      }
      const real = new Logger();
      errorLog.mockImplementation((m: string, e: unknown, fields?: Record<string, unknown>) =>
        real.error(m, e, fields),
      );
      sync = new ProfileSync({
        selfUserId: () => SELF,
        acts: () => true,
        readRelationsOf: relationsBy(() => "delivery"),
        doorProfiles: {
          read: async () => {
            throw err;
          },
        },
        rpc: {
          invoke: (async (_op: string, payload: { user_ids: string[] }) => ({
            profiles: payload.user_ids.map(id => ({ user_id: id, status: "not_published" })),
          })) as never,
        },
        db: f.db,
        keys: new ProfileKeyRepository(f.db as never, fakeSealer),
        signerKey: async () => null,
        carriedFields: async () => [],
        queueKeyring: async () => undefined,
        run: (label, work, onFailure) => lifetime.run(label, work, onFailure),
        isRunning: () => !lifetime.closing,
      });
      sync.start();
      sync.request(["carol"], "profile-screen");
      await lifetime.idle();
      return real
        .snapshot()
        .filter(e => e.msg === "profile.door_read_failed")
        .map(e => e.level);
    }

    it("cut off by a suspension, it is said at info", async () => {
      // MUTATION: the logger's rule removed — the door socket's interruption is a red box.
      expect(
        await readFailingWith(new DoorSocketError("interrupted", "door.profile had no answer")),
      ).toEqual(["info"]);
    });

    it("a genuine door timeout stays an error", async () => {
      expect(
        await readFailingWith(new DoorSocketError("timeout", "door.profile had no answer")),
      ).toEqual(["error"]);
    });
  });
});
