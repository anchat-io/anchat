/**
 * Presence must not go ONLINE while App Lock still covers the app.
 *
 * On a phone (Pixel, PIN and biometric): opening the app sent ONLINE
 * while the lock screen was up, so whoever picked the phone up showed its owner
 * online. Online is now foreground AND (no lock OR lock passed) AND not Ghost
 * Trail, decided in one place (presenceGate.onlineVerdict) and read by the
 * foreground request, the heartbeat, the reconnect reassert, the unlock, and the
 * deliverer that really sends.
 *
 * The lifecycle is exercised with a recording coalescer and a hand-driven
 * standing store; the deliverer with the same mocks presence-sender.test.ts uses.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  LockStandingStore,
  lockStanding,
  lockStandingOf,
  onlineVerdict,
  standingAllowsOnline,
  type LockStanding,
} from "@/shared/presenceGate";
import { PresenceLifecycle } from "@/shared/presenceLifecycle";
import { PresenceCoalescer, type PresenceStatus } from "@/shared/presenceCoalescer";
import { logger } from "@/infrastructure/logger";

const mockUpdatePresence = jest.fn();
const mockTryGetInfra = jest.fn();
jest.mock("@/core/use-cases/settings", () => ({
  updatePresence: (...args: unknown[]) => mockUpdatePresence(...args),
}));
jest.mock("@/infrastructure/CompositionRoot", () => ({
  tryGetLocalFirstInfra: () => mockTryGetInfra(),
}));
jest.mock("@/infrastructure/sdk/client", () => ({
  isClientReady: () => true,
}));

import { deliverPresence } from "@/shared/presenceSender";

type Request = { status: PresenceStatus; urgent: boolean; reassert: boolean };

function harness(
  initial: LockStanding,
  options: { incognito?: boolean; foreground?: boolean } = {},
) {
  const store = new LockStandingStore();
  store.set(initial);
  const requests: Request[] = [];
  const state = { foreground: options.foreground ?? true };
  const lifecycle = new PresenceLifecycle({
    presence: {
      request: (status, o = {}) =>
        requests.push({ status, urgent: !!o.urgent, reassert: !!o.reassert }),
    },
    standing: store,
    foreground: () => state.foreground,
    incognito: options.incognito ?? false,
  });
  const onlines = () => requests.filter(r => r.status === "ONLINE");
  return { store, requests, state, lifecycle, onlines };
}

describe("the one verdict", () => {
  it("lockStandingOf keeps locked, not-resolved-yet, passed and no lock apart", () => {
    expect(lockStandingOf({ resolving: true, holdsLock: true, unlocked: false })).toBe("resolving");
    // Resolving wins over everything: not knowing is not permission.
    expect(lockStandingOf({ resolving: true, holdsLock: false, unlocked: true })).toBe("resolving");
    expect(lockStandingOf({ resolving: false, holdsLock: true, unlocked: false })).toBe("locked");
    expect(lockStandingOf({ resolving: false, holdsLock: true, unlocked: true })).toBe("unlocked");
    expect(lockStandingOf({ resolving: false, holdsLock: false, unlocked: false })).toBe("no_lock");
    expect(lockStandingOf({ resolving: false, holdsLock: false, unlocked: true })).toBe("no_lock");
  });

  it("only a passed lock or no lock lets the account be shown online", () => {
    expect(standingAllowsOnline("no_lock")).toBe(true);
    expect(standingAllowsOnline("unlocked")).toBe(true);
    expect(standingAllowsOnline("locked")).toBe(false);
    expect(standingAllowsOnline("resolving")).toBe(false);
  });

  it("the verdict names why, and locked and resolving are two reasons", () => {
    const base = { foreground: true, incognito: false };
    expect(onlineVerdict({ ...base, standing: "unlocked" })).toEqual({ online: true });
    expect(onlineVerdict({ ...base, standing: "no_lock" })).toEqual({ online: true });
    expect(onlineVerdict({ ...base, standing: "locked" })).toEqual({
      online: false,
      reason: "locked",
    });
    expect(onlineVerdict({ ...base, standing: "resolving" })).toEqual({
      online: false,
      reason: "resolving",
    });
    expect(onlineVerdict({ ...base, standing: "unlocked", incognito: true })).toEqual({
      online: false,
      reason: "incognito",
    });
    expect(onlineVerdict({ ...base, standing: "unlocked", foreground: false })).toEqual({
      online: false,
      reason: "background",
    });
  });

  it("the device's store starts as not resolved: nothing is known before the provider speaks", () => {
    expect(new LockStandingStore().get()).toBe("resolving");
  });

  it("lock() turns an open session locked, and never a standing not yet known", () => {
    const s = new LockStandingStore();
    s.set("unlocked");
    s.lock();
    expect(s.get()).toBe("locked");
    s.set("no_lock");
    s.lock();
    expect(s.get()).toBe("locked");
    s.set("resolving");
    s.lock();
    expect(s.get()).toBe("resolving");
  });
});

describe("the store takes the resolver's results itself", () => {
  const at = (standing: LockStanding) => {
    const s = new LockStandingStore();
    s.set(standing);
    return s;
  };

  it("applied() — a lock that cannot hold is no_lock, a re-lock is locked, a refresh keeps the session as it is", () => {
    const cannotHold = at("resolving");
    cannotHold.applied({ held: false, lockNow: true });
    expect(cannotHold.get()).toBe("no_lock");

    const relock = at("unlocked");
    relock.applied({ held: true, lockNow: true });
    expect(relock.get()).toBe("locked");

    const refreshOpen = at("unlocked");
    refreshOpen.applied({ held: true, lockNow: false });
    expect(refreshOpen.get()).toBe("unlocked");

    const refreshLocked = at("locked");
    refreshLocked.applied({ held: true, lockNow: false });
    expect(refreshLocked.get()).toBe("locked");

    // Settings turned a lock ON on an open session: it stays open.
    const turnedOn = at("no_lock");
    turnedOn.applied({ held: true, lockNow: false });
    expect(turnedOn.get()).toBe("unlocked");
  });

  it("not knowing whether the session is open is not permission — resolving plus a held lock is locked", () => {
    const s = at("resolving");
    s.applied({ held: true, lockNow: false });
    expect(s.get()).toBe("locked");
  });

  it("switching() is resolving, unreadable() is locked", () => {
    const s = at("unlocked");
    s.switching();
    expect(s.get()).toBe("resolving");
    s.unreadable();
    expect(s.get()).toBe("locked");
  });

  it("time alone making the standing locked is logged once per episode, with its own event", () => {
    (logger.info as jest.Mock).mockClear();
    const s = at("unlocked");
    let springs = false;
    s.setReturnProbe(() => springs);
    const events = () =>
      (logger.info as jest.Mock).mock.calls.filter(([e]) => e === "presence.lock_standing_probe");
    expect(s.get()).toBe("unlocked");
    expect(events()).toHaveLength(0);
    springs = true;
    s.get();
    s.get();
    expect(events()).toHaveLength(1);
    expect(events()[0][1]).toEqual({ from: "unlocked", to: "locked" });
    springs = false; // the return was within the threshold after all
    expect(s.get()).toBe("unlocked");
    springs = true; // another episode
    s.get();
    expect(events()).toHaveLength(2);
  });

  it("a return probe makes an open session read locked, and a listener hears the change once", () => {
    const s = at("unlocked");
    const heard: Array<[LockStanding, LockStanding]> = [];
    s.subscribe((p, n) => heard.push([p, n]));
    let springs = false;
    s.setReturnProbe(() => springs);
    expect(s.get()).toBe("unlocked");
    springs = true;
    expect(s.get()).toBe("locked");
    // Only an open session is read through the probe: a locked, not-yet-known or
    // lock-free standing is what it is.
    s.set("resolving");
    expect(s.get()).toBe("resolving");
    s.set("no_lock");
    expect(s.get()).toBe("no_lock");
    expect(heard).toEqual([
      ["locked", "resolving"],
      ["resolving", "no_lock"],
    ]);
  });
});

describe("an ONLINE in the air when the lock comes down", () => {
  const infra = () => ({
    selfUserId: () => "u1",
    isThisDeviceMember: () => true,
    userRepo: { findById: jest.fn(async () => ({ ghost_trail_enabled: 0 })) },
    db: {},
    rpc: {},
  });

  beforeEach(() => {
    mockUpdatePresence.mockReset();
    mockTryGetInfra.mockReset().mockReturnValue(infra());
  });
  afterEach(() => lockStanding.set("resolving"));

  it("the flight lands, then peers are told OFFLINE last — through the real coalescer and the real deliverer", async () => {
    const written: string[] = [];
    const release: Array<() => void> = [];
    mockUpdatePresence.mockImplementation(async (input: { status: string }) => {
      written.push(input.status);
      if (input.status === "ONLINE") {
        await new Promise<void>(resolve => release.push(resolve));
      }
      return "published";
    });
    const timers = {
      pending: [] as Array<() => void>,
      set(fn: () => void) {
        this.pending.push(fn);
        return this.pending.length;
      },
      clear() {
        this.pending = [];
      },
    };
    const coalescer = new PresenceCoalescer(status => deliverPresence("u1", status), 1500, timers);
    lockStanding.set("unlocked");
    const lifecycle = new PresenceLifecycle({
      presence: coalescer,
      standing: lockStanding,
      foreground: () => true,
      incognito: false,
    });
    lifecycle.start();
    for (const fn of timers.pending) fn(); // the settle window passes: ONLINE leaves
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(written).toEqual(["ONLINE"]); // in the air, held

    lockStanding.set("locked"); // the lock comes down mid-flight
    for (let i = 0; i < 20; i++) await Promise.resolve();
    // The urgent OFFLINE does not wait behind the flight.
    expect(written).toEqual(["ONLINE", "OFFLINE"]);

    release.forEach(r => r()); // the flight lands
    await coalescer.idle();
    // ...and OFFLINE is sent again after it: the last thing peers heard.
    expect(written).toEqual(["ONLINE", "OFFLINE", "OFFLINE"]);
    lifecycle.stop();
  });

  it("an ONLINE still waiting for its flight when the lock lands never leaves", async () => {
    mockUpdatePresence.mockResolvedValue("published");
    const written: string[] = [];
    mockUpdatePresence.mockImplementation(async (input: { status: string }) => {
      written.push(input.status);
      return "published";
    });
    lockStanding.set("unlocked");
    // A deliverer asked for ONLINE just after the lock came down (a request that
    // was due before it): refused at the last stop.
    lockStanding.set("locked");
    expect(await deliverPresence("u1", "ONLINE")).toBe(false);
    expect(written).toEqual([]);
  });
});

describe("App Lock on", () => {
  it("foreground with the lock up asks for no ONLINE; unlock asks for it; re-lock asks OFFLINE urgent", () => {
    const h = harness("locked");
    h.lifecycle.start();
    h.lifecycle.foregrounded();
    expect(h.requests).toEqual([]);

    h.store.set("unlocked");
    expect(h.requests).toEqual([{ status: "ONLINE", urgent: false, reassert: false }]);

    h.store.set("locked");
    expect(h.requests[1]).toEqual({ status: "OFFLINE", urgent: true, reassert: false });
    expect(h.requests).toHaveLength(2);
  });

  it("starting on an already open session asks ONLINE; starting under the lock asks nothing", () => {
    const open = harness("unlocked");
    open.lifecycle.start();
    expect(open.onlines()).toHaveLength(1);
    const covered = harness("locked");
    covered.lifecycle.start();
    expect(covered.requests).toEqual([]);
  });

  it("the heartbeat never asks ONLINE while locked, and does once unlocked", () => {
    const h = harness("locked");
    h.lifecycle.start();
    h.lifecycle.heartbeat();
    h.lifecycle.heartbeat();
    expect(h.requests).toEqual([]);
    h.store.set("unlocked");
    h.requests.length = 0;
    h.lifecycle.heartbeat();
    expect(h.requests).toEqual([{ status: "ONLINE", urgent: false, reassert: true }]);
  });

  it("a reconnect while locked asks no ONLINE; unlocked it reasserts", () => {
    const h = harness("locked");
    h.lifecycle.start();
    h.lifecycle.reconnected();
    expect(h.requests).toEqual([]);
    h.store.set("unlocked");
    h.requests.length = 0;
    h.lifecycle.reconnected();
    expect(h.requests).toEqual([{ status: "ONLINE", urgent: false, reassert: true }]);
  });

  it("while the lock is resolving the device is not online, on every trigger", () => {
    const h = harness("resolving");
    h.lifecycle.start();
    h.lifecycle.foregrounded();
    h.lifecycle.heartbeat();
    h.lifecycle.reconnected();
    expect(h.requests).toEqual([]);
  });

  it("resolving to locked says nothing (the answer did not change); resolving to unlocked is ONLINE", () => {
    const h = harness("resolving");
    h.lifecycle.start();
    h.store.set("locked");
    expect(h.requests).toEqual([]);
    h.store.set("resolving");
    h.store.set("unlocked");
    expect(h.requests).toEqual([{ status: "ONLINE", urgent: false, reassert: false }]);
  });

  it("an open session that goes to resolving (an account switch) asks OFFLINE urgent", () => {
    const h = harness("unlocked");
    h.lifecycle.start();
    h.requests.length = 0;
    h.store.set("resolving");
    expect(h.requests).toEqual([{ status: "OFFLINE", urgent: true, reassert: false }]);
  });

  it("unlocking in the background asks no ONLINE; going to the background is still an urgent OFFLINE", () => {
    const h = harness("locked", { foreground: false });
    h.lifecycle.start();
    h.store.set("unlocked");
    expect(h.requests).toEqual([]);
    h.lifecycle.backgrounded();
    expect(h.requests).toEqual([{ status: "OFFLINE", urgent: true, reassert: false }]);
  });

  it("unlocking under Ghost Trail asks no ONLINE, the lock coming down still asks OFFLINE", () => {
    const h = harness("locked", { incognito: true });
    h.lifecycle.start();
    h.store.set("unlocked");
    h.lifecycle.heartbeat();
    expect(h.requests).toEqual([]);
    h.store.set("locked");
    expect(h.requests).toEqual([{ status: "OFFLINE", urgent: true, reassert: false }]);
  });

  it("stop() ends the follow of the lock", () => {
    const h = harness("locked");
    h.lifecycle.start();
    h.lifecycle.stop();
    h.store.set("unlocked");
    expect(h.requests).toEqual([]);
  });

  it("the log keeps locked and not-resolved-yet apart", () => {
    (logger.debug as jest.Mock).mockClear();
    const locked = harness("locked");
    locked.lifecycle.heartbeat();
    const resolving = harness("resolving");
    resolving.lifecycle.heartbeat();
    const withheld = (logger.debug as jest.Mock).mock.calls
      .filter(([event]) => event === "presence.online_withheld")
      .map(([, fields]) => [fields.reason, fields.standing]);
    expect(withheld).toEqual([
      ["locked", "locked"],
      ["resolving", "resolving"],
    ]);
  });
});

describe("App Lock off", () => {
  it("foreground, heartbeat and reconnect ask ONLINE as before (the lock gate does not regress them)", () => {
    const h = harness("no_lock");
    h.lifecycle.start();
    h.lifecycle.foregrounded();
    h.lifecycle.heartbeat();
    h.lifecycle.reconnected();
    expect(h.requests).toEqual([
      { status: "ONLINE", urgent: false, reassert: false },
      { status: "ONLINE", urgent: false, reassert: false },
      { status: "ONLINE", urgent: false, reassert: true },
      { status: "ONLINE", urgent: false, reassert: true },
    ]);
  });

  it("turning the lock off on an open session changes nothing", () => {
    const h = harness("unlocked");
    h.lifecycle.start();
    h.requests.length = 0;
    h.store.set("no_lock");
    expect(h.requests).toEqual([]);
  });
});

describe("through the real coalescer", () => {
  it("a lock that comes down inside the settle window replaces the pending ONLINE with an urgent OFFLINE", async () => {
    const sent: PresenceStatus[] = [];
    const timers = {
      pending: [] as Array<() => void>,
      set(fn: () => void) {
        this.pending.push(fn);
        return this.pending.length;
      },
      clear() {
        this.pending = [];
      },
    };
    const coalescer = new PresenceCoalescer(
      async status => {
        sent.push(status);
        return true;
      },
      1500,
      timers,
    );
    const store = new LockStandingStore();
    store.set("unlocked");
    const lifecycle = new PresenceLifecycle({
      presence: coalescer,
      standing: store,
      foreground: () => true,
      incognito: false,
    });
    lifecycle.start(); // ONLINE waits out its settle window
    store.set("locked"); // the lock lands first
    await coalescer.idle();
    for (const fn of timers.pending) fn();
    await coalescer.idle();
    expect(sent).toEqual(["OFFLINE"]);
  });
});

describe("the deliverer is the last stop", () => {
  const infra = () => ({
    selfUserId: () => "u1",
    isThisDeviceMember: () => true,
    userRepo: { findById: jest.fn(async () => ({ ghost_trail_enabled: 0 })) },
    db: {},
    rpc: {},
  });

  beforeEach(() => {
    mockUpdatePresence.mockReset().mockResolvedValue("published");
    mockTryGetInfra.mockReset();
  });
  afterEach(() => lockStanding.set("resolving"));

  const reasons = () =>
    (logger.debug as jest.Mock).mock.calls
      .filter(([event]) => event === "presence.withheld")
      .map(([, fields]) => fields.reason);

  it("ONLINE is not sent while locked (reason app_locked) nor while not resolved (lock_resolving)", async () => {
    (logger.debug as jest.Mock).mockClear();
    mockTryGetInfra.mockReturnValue(infra());
    lockStanding.set("locked");
    expect(await deliverPresence("u1", "ONLINE")).toBe(false);
    lockStanding.set("resolving");
    expect(await deliverPresence("u1", "ONLINE")).toBe(false);
    expect(mockUpdatePresence).not.toHaveBeenCalled();
    expect(reasons()).toEqual(["app_locked", "lock_resolving"]);
  });

  it("OFFLINE is always sent, locked or not", async () => {
    mockTryGetInfra.mockReturnValue(infra());
    lockStanding.set("locked");
    expect(await deliverPresence("u1", "OFFLINE")).toBe(true);
    expect(mockUpdatePresence).toHaveBeenCalledTimes(1);
  });

  it("ONLINE is sent once unlocked or when no lock stands", async () => {
    mockTryGetInfra.mockReturnValue(infra());
    lockStanding.set("unlocked");
    expect(await deliverPresence("u1", "ONLINE")).toBe(true);
    lockStanding.set("no_lock");
    expect(await deliverPresence("u1", "ONLINE")).toBe(true);
  });

  it("a lock that came down while the ghost flag was read stops the ONLINE before the write", async () => {
    (logger.debug as jest.Mock).mockClear();
    const i = infra();
    i.userRepo.findById = jest.fn(async () => {
      lockStanding.set("locked");
      return { ghost_trail_enabled: 0 };
    });
    mockTryGetInfra.mockReturnValue(i);
    lockStanding.set("unlocked");
    expect(await deliverPresence("u1", "ONLINE")).toBe(false);
    expect(mockUpdatePresence).not.toHaveBeenCalled();
    expect(reasons()).toEqual(["app_locked"]);
  });
});

describe("the wiring", () => {
  const src = (path: string) => readFileSync(join(__dirname, "..", "..", path), "utf8");
  const hook = src("src/shared/hooks/usePresenceManager.ts");

  it("the hook asks for ONLINE through the lifecycle only — no trigger decides on its own", () => {
    // MUTATION: a trigger that asks ONLINE straight from the hook reads AppState
    // alone again, which is the bug.
    expect(hook).not.toMatch(/presence\.request\("ONLINE"/);
    expect(hook).toContain("standing: lockStanding");
  });

  it("no hook but usePresenceManager sends presence — the unguarded usePresence is gone", () => {
    // Its unguarded updateMyStatus went with the lock gate; the hook had no caller left
    // and the file went with the dead-code sweep. MUTATION: the
    // file back.
    expect(existsSync(join(__dirname, "..", "..", "src/presentation/hooks/usePresence.ts"))).toBe(
      false,
    );
  });

  it("no room ping — 'in this chat now' told the server who sat in which chat", () => {
    const chat = src("src/presentation/hooks/useChatPresence.ts");
    // MUTATION: a presence.update (room ping) back in the hook, or the sender back.
    expect(chat).not.toContain("presence.update");
    expect(existsSync(join(__dirname, "..", "..", "src/shared/roomPresenceSender.ts"))).toBe(false);
    expect(chat).toContain("relations.presence.watchOpenChat(");
  });

  it("the room ping waits for a membership the SERVER has confirmed, as the keys and history do", () => {
    const root = src("src/infrastructure/CompositionRoot.ts");
    // MUTATION: the local row's ACCEPTED, which an Accept still in the outbox sets
    // at the tap (refused "only members ... say they are in it").
    expect(root).toMatch(
      /isConversationMember: async \([^)]*\) =>\s*\(\s*await senderKeyReconcileGate\(/,
    );
  });
});
