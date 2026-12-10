/**
 * infraLifecycle invariants.
 *
 * Runs the REAL lifecycle against the REAL authStore; only the infra it builds
 * is a fake, so the test can see every build, shutdown and promotion in order.
 *
 * RULE FOR THIS FILE: every assertion traces to a shipped bug
 * or to an invariant stated in a code comment, never to behaviour inferred while
 * writing the test.
 */

type Event = string;

function setup() {
  const events: Event[] = [];
  // `events` plus the live calls' ends, kept apart so the
  // build/teardown lists the tests below assert stay what they were.
  const trace: Event[] = [];
  const note = (e: Event) => {
    events.push(e);
    trace.push(e);
  };
  let builds = 0;
  let promoted: { id: number } | null = null;
  let releaseShutdown: (() => void) | null = null;
  let holdShutdown = false;
  let releaseBuild: (() => void) | null = null;
  let holdBuild = false;
  let releaseLive: (() => void) | null = null;
  let holdLive = false;
  // goLive calls, kept apart from `events` so the build/teardown order the
  // tests below assert stays what it was.
  const lives: string[] = [];
  // Builds whose call inbox was told it serves no call manager, with the
  // number of live starts seen at that moment.
  const headless: string[] = [];
  let failLive = false;
  let failCallEnd = false;
  // What the lifecycle reported through teardownLog.warn, by message.
  const warned: string[] = [];
  let onPromote: ((id: number) => void) | null = null;
  // Builds still to be refused for the lock (a new database's layout needs the history key).
  let lockedBuilds = 0;
  let lockedPending = true;

  jest.doMock("@/config/env", () => ({
    ENV: {
      GATEWAY_URL: "https://gateway.test",
      NAMESPACE: "anchat-unit",
    },
  }));
  jest.doMock("@/auth/getAuthToken", () => ({ getAuthToken: async () => null }));
  // No stack and no vault here: the settle loop asks the registry only whether a root has one.
  // The real registry would load the crypto core's native library once per isolated registry,
  // a handle no spec can release (the worker then fails to exit).
  jest.doMock("@/data/crypto/v2/historyVault", () => ({ findHistoryVault: () => null }));
  jest.doMock("@/calling/delivery/headlessRingWiring", () => ({
    headlessCallJudgeFor: () => ({}),
  }));
  jest.doMock("@/infrastructure/CompositionRoot", () => ({
    createLocalFirstInfra: async (opts: { currentUserId: string }) => {
      const id = ++builds;
      note(`build#${id}:${opts.currentUserId}`);
      if (lockedBuilds > 0) {
        lockedBuilds -= 1;
        throw Object.assign(new Error("HISTORY_LOCKED: the history key waits"), {
          code: "HISTORY_LOCKED",
          pending: lockedPending,
        });
      }
      if (holdBuild) await new Promise<void>(r => (releaseBuild = r));
      return {
        id,
        callInbox: {
          serveHeadless: () => headless.push(`headless#${id}@lives=${lives.length}`),
        },
        goLive: async () => {
          if (holdLive) await new Promise<void>(r => (releaseLive = r));
          if (failLive) throw new Error("live start failed");
          lives.push(`live#${id}:${opts.currentUserId}`);
        },
        shutdown: async () => {
          note(`shutdown.start#${id}`);
          if (holdShutdown) await new Promise<void>(r => (releaseShutdown = r));
          note(`shutdown.done#${id}`);
        },
      };
    },
    setLocalFirstInfra: (infra: { id: number } | null) => {
      promoted = infra;
      note(infra ? `promote#${infra.id}` : "promote:null");
      if (infra) onPromote?.(infra.id);
    },
  }));

  // The early end keeps the CallManager (the sign-out may be reversed); the
  // end in step 1 resets it. The mock records which one ran.
  jest.doMock("@/calling/managers/CallManager", () => ({
    endLiveCallKeepManager: async (userId: string) => {
      trace.push(`call.end.keep:${userId}`);
      if (failCallEnd) throw new Error("call end failed");
    },
    endCallsForAccountTeardown: async (userId: string) => {
      trace.push(`call.end:${userId}`);
      if (failCallEnd) throw new Error("call end failed");
    },
  }));
  jest.doMock("@/infrastructure/logger/teardownLog", () => ({
    teardownLog: {
      debug: () => undefined,
      info: () => undefined,
      warn: (msg: string) => void warned.push(msg),
      error: () => undefined,
    },
  }));

  let lifecycle!: typeof import("@/infrastructure/infraLifecycle");
  let store!: typeof import("@/state/stores/authStore");
  let unlockSignal!: typeof import("@/data/crypto/v2/historyUnlockSignal");
  let settleLoop!: typeof import("@/infrastructure/keychain/historyKeySettle");
  let deviceKey!: {
    __setLocked: (locked: boolean) => void;
    __historyKeys: () => Map<string, string>;
    __resetHistory: () => void;
  };
  // The app's foreground, as the settle loop hears it.
  const foregroundHandlers = new Set<(s: string) => void>();
  jest.isolateModules(() => {
    const rn = require("react-native");
    rn.AppState.addEventListener = (_: string, h: (s: string) => void) => {
      foregroundHandlers.add(h);
      return { remove: () => foregroundHandlers.delete(h) };
    };
    deviceKey = require("anchat-device-key");
    deviceKey.__resetHistory();
    lifecycle = require("@/infrastructure/infraLifecycle");
    store = require("@/state/stores/authStore");
    unlockSignal = require("@/data/crypto/v2/historyUnlockSignal");
    settleLoop = require("@/infrastructure/keychain/historyKeySettle");
  });

  const signIn = (
    userId: string,
    status: "authenticated" | "pending_encryption" = "authenticated",
  ) =>
    store.authStore.setState({
      status,
      userId,
      rootId: userId,
      walletAddress: null,
      chainType: null,
    });
  const signOut = () =>
    store.authStore.setState({
      status: "unauthenticated",
      userId: null,
      rootId: null,
      walletAddress: null,
      chainType: null,
    });

  return {
    events,
    trace,
    warned,
    failCallEnd: (v: boolean) => (failCallEnd = v),
    headless,
    lives,
    failLive: (v: boolean) => (failLive = v),
    onPromote: (cb: (id: number) => void) => (onPromote = cb),
    lifecycle,
    signIn,
    signOut,
    lockBuilds: (n: number, opts: { pending?: boolean } = {}) => {
      lockedBuilds = n;
      lockedPending = opts.pending ?? true;
    },
    deviceKey,
    toFront: () => {
      for (const h of [...foregroundHandlers]) h("active");
    },
    historyKeyReadable: (rootId: string) => unlockSignal.emitHistoryVaultUnlocked(rootId),
    signalListeners: () => unlockSignal.historyVaultUnlockListenerCount(),
    onSignal: (cb: (root: string) => void) => unlockSignal.onHistoryVaultUnlocked(cb),
    notePending: (root: string) => settleLoop.noteHistoryKeyPending(root),
    foregroundListeners: () => foregroundHandlers.size,
    promoted: () => promoted,
    builds: () => builds,
    holdShutdowns: () => (holdShutdown = true),
    holdBuilds: () => (holdBuild = true),
    holdLives: () => (holdLive = true),
    releaseLive: () => {
      holdLive = false;
      releaseLive?.();
    },
    releaseBuild: () => {
      holdBuild = false;
      releaseBuild?.();
    },
    releaseShutdown: () => releaseShutdown?.(),
  };
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0));
};

// The lifecycle logs every build; expected here, kept out of the report.
beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  jest.resetModules();
});

describe("infraLifecycle", () => {
  it("builds once for a user, however many times it is asked", async () => {
    const t = setup();
    t.lifecycle.startInfraLifecycle();

    // What an import produced on device: authStore emits the same user more than
    // once, and a remounted AuthProvider starts the lifecycle again.
    t.signIn("u1", "pending_encryption");
    t.signIn("u1");
    t.lifecycle.startInfraLifecycle();
    t.signIn("u1");
    await settle();

    expect(t.builds()).toBe(1);
    expect(t.lifecycle.getInfraReadiness().userId).toBe("u1");
  });

  it("a build refused for the lock is built again, and goes live, once the history key is readable", async () => {
    const t = setup();
    t.lifecycle.startInfraLifecycle();
    t.lockBuilds(1);
    t.signIn("u1");
    await settle();
    expect(t.events).toEqual(["build#1:u1"]);
    expect(t.promoted()).toBeNull();

    // A cold start right after the unlock: the Keystore catches up, and its signal arrives
    // with no auth change to ask again.
    t.historyKeyReadable("u1");
    await settle();
    // MUTATION: no rebuild armed — the account waits for an auth change that never comes.
    expect(t.events).toEqual(["build#1:u1", "build#2:u1", "promote#2"]);
    expect(t.lives).toEqual(["live#2:u1"]);
    // One-shot: a later signal builds nothing more.
    t.historyKeyReadable("u1");
    await settle();
    expect(t.builds()).toBe(2);
  });

  it("a build refused for a plain lock: nothing built while locked; built once, live, after the unlock at the front", async () => {
    const t = setup();
    t.deviceKey.__historyKeys().set("u1", Buffer.alloc(32, 1).toString("base64"));
    t.deviceKey.__setLocked(true);
    t.lifecycle.startInfraLifecycle();
    t.lockBuilds(1, { pending: false });
    t.signIn("u1");
    await settle();
    expect(t.builds()).toBe(1);
    // Brought to the front while still locked: the probe finds the lock, nothing is built.
    t.toFront();
    await new Promise(r => setTimeout(r, 300));
    await settle();
    expect(t.builds()).toBe(1);
    expect(t.promoted()).toBeNull();
    t.deviceKey.__setLocked(false);
    t.toFront();
    await new Promise(r => setTimeout(r, 300));
    await settle();
    // MUTATION: the plain lock not held for the unlock — nothing signals, no rebuild.
    expect(t.events).toEqual(["build#1:u1", "build#2:u1", "promote#2"]);
    expect(t.lives).toEqual(["live#2:u1"]);
  });

  it("an account switch with a held root: the root is forgotten, its listeners let go, nothing signalled", async () => {
    const t = setup();
    t.deviceKey.__setLocked(true);
    t.lifecycle.startInfraLifecycle();
    t.lockBuilds(1, { pending: false });
    t.signIn("u1");
    await settle();
    expect(t.foregroundListeners()).toBe(1);
    const heard: string[] = [];
    const off = t.onSignal(root => heard.push(root));
    t.signIn("u2");
    await settle();
    // MUTATION: the held root kept — u1's root is probed and signalled after the switch.
    expect(t.foregroundListeners()).toBe(0);
    t.deviceKey.__setLocked(false);
    t.toFront();
    await new Promise(r => setTimeout(r, 300));
    await settle();
    expect(heard).toEqual([]);
    off();
  });

  it("a rebuild armed twice for the same account keeps its held root; the switch lets it go", async () => {
    const t = setup();
    t.deviceKey.__setLocked(true);
    t.lifecycle.startInfraLifecycle();
    // A plain lock (the root held), then the Keystore's lag on the next try (not held again).
    t.lockBuilds(2, { pending: false });
    t.signIn("u1");
    await settle();
    t.lockBuilds(1, { pending: true });
    t.historyKeyReadable("other");
    await settle();
    expect(t.builds()).toBe(2);
    expect(t.foregroundListeners()).toBe(1);
    t.signIn("u2");
    await settle();
    // MUTATION: the second arming drops the held root — the switch cannot let it go.
    expect(t.foregroundListeners()).toBe(0);
  });

  it("an account switch keeps another reader's pending entry for the held root", async () => {
    const t = setup();
    t.deviceKey.__setLocked(true);
    t.lifecycle.startInfraLifecycle();
    t.lockBuilds(1, { pending: false });
    t.signIn("u1");
    await settle();
    // Another reader of the same root met the Keystore's lag.
    t.notePending("u1");
    const heard: string[] = [];
    const off = t.onSignal(root => heard.push(root));
    t.signIn("u2");
    await settle();
    t.deviceKey.__setLocked(false);
    await new Promise(r => setTimeout(r, 300));
    await settle();
    // MUTATION: the switch forgets the root outright — the other reader is never signalled.
    expect(heard).toContain("u1");
    off();
  });

  it("a rebuild armed for an account that went asks nothing: the next account builds once", async () => {
    const t = setup();
    t.lifecycle.startInfraLifecycle();
    t.lockBuilds(1);
    t.signIn("u1");
    await settle();
    expect(t.signalListeners()).toBe(1);
    t.signIn("u2");
    await settle();
    expect(t.events).toEqual(["build#1:u1", "build#2:u2", "promote#2"]);
    // MUTATION: not released when the account goes — its listener lingers for the process.
    expect(t.signalListeners()).toBe(0);
    t.historyKeyReadable("u1");
    await settle();
    expect(t.builds()).toBe(2);
    t.signIn("u1");
    await settle();
    expect(t.builds()).toBe(3);
  });

  it("shuts the previous user's infra down completely before building the next", async () => {
    const t = setup();
    t.lifecycle.startInfraLifecycle();

    t.signIn("A");
    await settle();
    t.signIn("B");
    await settle();

    expect(t.events).toEqual([
      "build#1:A",
      "promote#1",
      "shutdown.start#1",
      "shutdown.done#1",
      "promote:null",
      "build#2:B",
      "promote#2",
    ]);
  });

  it("keeps the old infra as the singleton until its shutdown has finished", async () => {
    const t = setup();
    t.lifecycle.startInfraLifecycle();
    t.signIn("A");
    await settle();

    t.holdShutdowns();
    t.signOut();
    await settle();

    // Mid-shutdown: a render calling getLocalFirstInfra() synchronously must
    // still get the working infra, not null — null throws out of the render
    // and takes the JS runtime down (the logout crash class).
    expect(t.promoted()).not.toBeNull();

    t.releaseShutdown();
    await settle();
    expect(t.promoted()).toBeNull();
    expect(t.lifecycle.getInfraReadiness().userId).toBeNull();
    // The app's own stack has a call manager: never served headless.
    expect(t.headless).toEqual([]);
  });

  it("drops readiness BEFORE shutting down, so consumers stop before the database closes", async () => {
    const t = setup();
    t.lifecycle.startInfraLifecycle();
    t.signIn("A");
    await settle();
    t.lifecycle.subscribeInfraReadiness(() =>
      t.events.push(`ready:${t.lifecycle.getInfraReadiness().userId ?? "none"}`),
    );

    t.signOut();
    await settle();

    // Measured on device: with shutdown starting at the sign-out flip while
    // readiness still said "ready", hooks gated on it kept reading a LocalDb
    // that shutdown() was closing — `LocalDb not initialized`.
    const readyGone = t.events.indexOf("ready:none");
    const shutdownStarts = t.events.indexOf("shutdown.start#1");
    expect(readyGone).toBeGreaterThan(-1);
    expect(readyGone).toBeLessThan(shutdownStarts);
  });

  it("never runs two infra at once across a fast A → B → A", async () => {
    const t = setup();
    t.lifecycle.startInfraLifecycle();

    t.signIn("A");
    t.signIn("B");
    t.signIn("A");
    await settle();

    let alive = 0;
    let maxAlive = 0;
    for (const e of t.events) {
      if (e.startsWith("build#")) alive++;
      if (e.startsWith("shutdown.done#")) alive--;
      maxAlive = Math.max(maxAlive, alive);
    }
    expect(maxAlive).toBe(1);
    expect(t.lifecycle.getInfraReadiness().userId).toBe("A");
  });

  describe("the account's live call ends before its infra goes", () => {
    it("ends A's call before A's shutdown on a sign-out", async () => {
      const t = setup();
      t.lifecycle.startInfraLifecycle();
      t.signIn("A");
      await settle();

      t.signOut();
      await settle();

      // MUTATION: no call end in step 1 — the call outlived the infra it ran
      // on, the SFU reconnect threw "infra not initialized" and CallKit kept
      // the microphone.
      expect(t.trace).toEqual([
        "build#1:A",
        "promote#1",
        "call.end.keep:A",
        "call.end:A",
        "shutdown.start#1",
        "shutdown.done#1",
        "promote:null",
      ]);
    });

    it("ends A's call before A's shutdown on an account switch A to B", async () => {
      const t = setup();
      t.lifecycle.startInfraLifecycle();
      t.signIn("A");
      await settle();

      t.signIn("B");
      await settle();

      expect(t.trace).toEqual([
        "build#1:A",
        "promote#1",
        "call.end.keep:A",
        "call.end:A",
        "shutdown.start#1",
        "shutdown.done#1",
        "promote:null",
        "build#2:B",
        "promote#2",
      ]);
    });

    it("ends the call at once on a sign-out, not after the task ahead of it in the chain", async () => {
      const t = setup();
      t.lifecycle.startInfraLifecycle();
      // A's live start is under way and holds the chain.
      t.holdLives();
      t.signIn("A");
      await settle();

      t.signOut();
      await settle();

      // The retire is still queued behind the live start; the call end is not.
      // MUTATION: ending the call only in step 1 — it ran on, on a gone
      // account, for as long as the task ahead took.
      expect(t.trace).toEqual(["build#1:A", "promote#1", "call.end.keep:A"]);

      t.releaseLive();
      await settle();

      // Step 1 joined the early end rather than starting another, then reset.
      expect(t.trace).toEqual([
        "build#1:A",
        "promote#1",
        "call.end.keep:A",
        "call.end:A",
        "shutdown.start#1",
        "shutdown.done#1",
        "promote:null",
      ]);
    });

    it("keeps the manager when the sign-out is reversed before the chain runs", async () => {
      const t = setup();
      t.lifecycle.startInfraLifecycle();
      t.holdLives();
      t.signIn("A");
      await settle();

      t.signOut();
      t.signIn("A");
      await settle();
      t.releaseLive();
      await settle();

      // The call ended (it was ending anyway); the manager was NOT reset — A
      // is still signed in and must take the next call.
      // MUTATION: the early end resetting the manager.
      expect(t.trace.filter(e => e.startsWith("call.end"))).toEqual(["call.end.keep:A"]);
      expect(t.lifecycle.getInfraReadiness().userId).toBe("A");
    });

    it("ends the call again for a second sign-out of an account wanted again in between", async () => {
      const t = setup();
      t.lifecycle.startInfraLifecycle();
      t.holdLives();
      t.signIn("A");
      await settle();
      t.signOut();
      t.signIn("A");
      await settle();
      t.releaseLive();
      await settle();

      t.signOut();
      await settle();

      // MUTATION: not dropping the early end when A is wanted again — the
      // stale entry made the second sign-out join an end that finished long
      // ago, and the call of the new session ran on.
      expect(t.trace.filter(e => e.startsWith("call.end"))).toEqual([
        "call.end.keep:A",
        "call.end.keep:A",
        "call.end:A",
      ]);
    });

    it("still shuts the infra down, and says so, when the call end throws", async () => {
      const t = setup();
      t.lifecycle.startInfraLifecycle();
      t.signIn("A");
      await settle();
      t.failCallEnd(true);

      t.signOut();
      await settle();

      // MUTATION: letting the throw out of step 1 — the chain rejects and the
      // infra of a signed-out account is never shut down.
      expect(t.events).toEqual([
        "build#1:A",
        "promote#1",
        "shutdown.start#1",
        "shutdown.done#1",
        "promote:null",
      ]);
      expect(t.warned).toEqual(["lifecycle.call_end_failed", "lifecycle.call_reset_failed"]);
    });

    it("ends no call for a build that was superseded before it was promoted", async () => {
      const t = setup();
      t.lifecycle.startInfraLifecycle();
      t.holdBuilds();
      t.signIn("A");
      await settle();
      // B is wanted while A's build is still under way.
      t.signIn("B");
      t.releaseBuild();
      await settle();

      // A's build is retired in step 4, never promoted: it served no call, and
      // the CallManager belongs to the account, not to a build.
      // MUTATION: ending the call in step 4 as well.
      expect(t.trace).toEqual([
        "build#1:A",
        "shutdown.start#1",
        "shutdown.done#1",
        "build#2:B",
        "promote#2",
      ]);
    });
  });

  describe("an account goes live only once its signup has finished", () => {
    it("builds for onboarding without going live", async () => {
      const t = setup();
      t.lifecycle.startInfraLifecycle();
      t.signIn("u1", "pending_encryption");
      await settle();

      expect(t.builds()).toBe(1);
      // MUTATION: going live on any signed-in status — the onboarding account
      // synced, subscribed, took calls and was refused.
      expect(t.lives).toEqual([]);
      expect(t.lifecycle.getInfraReadiness()).toEqual({ userId: "u1", live: false, error: null });
    });

    it("goes live on the same infra when the signup finishes, once", async () => {
      const t = setup();
      t.lifecycle.startInfraLifecycle();
      t.signIn("u1", "pending_encryption");
      await settle();
      t.signIn("u1");
      t.signIn("u1");
      await settle();

      // MUTATION: rebuilding for the status change — the onboarding writes in
      // the outbox would be torn down with the stack.
      expect(t.builds()).toBe(1);
      expect(t.lives).toEqual(["live#1:u1"]);
      expect(t.lifecycle.getInfraReadiness().live).toBe(true);
    });

    it("goes live at once for an account already finished", async () => {
      const t = setup();
      t.lifecycle.startInfraLifecycle();
      t.signIn("u1");
      await settle();

      expect(t.events).toEqual(["build#1:u1", "promote#1"]);
      expect(t.lives).toEqual(["live#1:u1"]);
      expect(t.lifecycle.getInfraReadiness().live).toBe(true);
    });

    it("names a failed live start and tries again on the next status", async () => {
      const t = setup();
      t.lifecycle.startInfraLifecycle();
      t.failLive(true);
      t.signIn("u1");
      await settle();

      // MUTATION: reporting live after a failed start — every account hook
      // would start against an engine that is not running.
      const failed = t.lifecycle.getInfraReadiness();
      expect(failed.live).toBe(false);
      expect(failed.error?.message).toBe("live start failed");

      t.failLive(false);
      t.signIn("u1");
      await settle();
      expect(t.builds()).toBe(1);
      expect(t.lives).toEqual(["live#1:u1"]);
      expect(t.lifecycle.getInfraReadiness()).toEqual({ userId: "u1", live: true, error: null });
    });

    it("a failed live start that went live another way leaves no retry armed", async () => {
      jest.useFakeTimers();
      try {
        const t = setup();
        t.lifecycle.startInfraLifecycle();
        t.failLive(true);
        t.signIn("u1");
        await jest.advanceTimersByTimeAsync(0);
        expect(jest.getTimerCount()).toBe(1);
        t.failLive(false);
        t.signIn("u1");
        await jest.advanceTimersByTimeAsync(0);
        expect(t.lives).toEqual(["live#1:u1"]);
        // MUTATION: the retry left armed — a timer that outlives the need (and the test worker).
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });

    it("tries a failed live start again on its own, backing off", async () => {
      jest.useFakeTimers();
      try {
        const t = setup();
        t.lifecycle.startInfraLifecycle();
        t.failLive(true);
        t.signIn("u1");
        await jest.advanceTimersByTimeAsync(0);
        expect(t.lifecycle.getInfraReadiness().live).toBe(false);

        // Still failing at the first retry (2s), then it works: the next one
        // comes after a longer wait (4s), with no status change in between.
        await jest.advanceTimersByTimeAsync(2_000);
        expect(t.lives).toEqual([]);
        t.failLive(false);
        await jest.advanceTimersByTimeAsync(3_000);
        // MUTATION: retrying only on the next authStore emit — the account
        // stayed off for the whole session.
        expect(t.lives).toEqual([]);
        await jest.advanceTimersByTimeAsync(1_000);
        expect(t.lives).toEqual(["live#1:u1"]);
        expect(t.lifecycle.getInfraReadiness()).toEqual({ userId: "u1", live: true, error: null });
      } finally {
        jest.useRealTimers();
      }
    });

    it("acts on the status when it runs, not when it was asked", async () => {
      const t = setup();
      t.lifecycle.startInfraLifecycle();
      t.signIn("u1");
      // Back to onboarding before the queued live start has run.
      t.signIn("u1", "pending_encryption");
      await settle();

      // MUTATION: deciding from the status that queued the start.
      expect(t.lives).toEqual([]);
      expect(t.lifecycle.getInfraReadiness().live).toBe(false);
    });

    it("never goes live for an account already being replaced", async () => {
      const t = setup();
      t.lifecycle.startInfraLifecycle();
      // B is wanted the moment A's infra is promoted — after A's build, before
      // A's queued live start has run.
      t.onPromote(id => {
        if (id === 1) t.signIn("B");
      });
      t.signIn("A");
      await settle();

      // MUTATION: going live for the infra that is about to be torn down.
      expect(t.lives).toEqual(["live#2:B"]);
      expect(t.lifecycle.getInfraReadiness()).toEqual({ userId: "B", live: true, error: null });
    });

    it("is not live for the next user until that user's infra is", async () => {
      const t = setup();
      t.lifecycle.startInfraLifecycle();
      t.signIn("A");
      await settle();
      t.signIn("B", "pending_encryption");
      await settle();

      expect(t.lives).toEqual(["live#1:A"]);
      expect(t.lifecycle.getInfraReadiness()).toEqual({ userId: "B", live: false, error: null });
    });
  });
});

describe("a temporary infra for work with no app in the process [headless prekey look]", () => {
  it("builds, goes live, runs the work on it, shuts it down — and is never the app's singleton", async () => {
    const t = setup();
    t.signIn("u1");
    const seen: unknown[] = [];

    const result = await t.lifecycle.runWithTemporaryInfra("u1", async infra => {
      seen.push(infra);
      return "worked";
    });

    expect(result).toEqual({ ran: true, value: "worked" });
    expect(seen).toHaveLength(1);
    // The same builder and the same live start as a cold start, and the normal
    // shutdown. MUTATION: `setLocalFirstInfra` called — a render-less process has
    // a "promoted" infra, readiness moves, and the app's own build finds one.
    expect(t.events).toEqual(["build#1:u1", "shutdown.start#1", "shutdown.done#1"]);
    expect(t.lives).toEqual(["live#1:u1"]);
    expect(t.promoted()).toBeNull();
    expect(t.lifecycle.getInfraReadiness().userId).toBeNull();
    // No call manager runs on it: its call inbox judges call frames itself, set before the live
    // start (whose wakes may pull). MUTATION: not set — a ring pulled here is settled and lost.
    expect(t.headless).toEqual(["headless#1@lives=0"]);
  });

  it("is refused when the app already has an infra, and builds nothing", async () => {
    const t = setup();
    t.lifecycle.startInfraLifecycle();
    t.signIn("u1");
    await settle();
    expect(t.lifecycle.appOwnsInfra()).toBe(true);

    const result = await t.lifecycle.runWithTemporaryInfra("u1", async () => "never");

    // MUTATION: no `appOwnsInfra` check — two stacks open for one account.
    expect(result).toEqual({ ran: false, why: "app_running" });
    expect(t.builds()).toBe(1);
  });

  it("holds the chain: an app that starts meanwhile is told, and builds only after the shutdown", async () => {
    const t = setup();
    t.signIn("u1");
    let releaseWork!: () => void;
    let wantedSeen = false;
    const run = t.lifecycle.runWithTemporaryInfra("u1", async (_infra, app) => {
      expect(app.wantsInfra()).toBe(false);
      await app.whenWanted();
      wantedSeen = app.wantsInfra();
      await new Promise<void>(r => (releaseWork = r));
    });
    await settle();
    expect(t.events).toEqual(["build#1:u1"]);

    // The UI mounts and asks for the account's infra.
    t.lifecycle.startInfraLifecycle();
    await settle();
    expect(wantedSeen).toBe(true);
    // Its build waits for the temporary stack: not two open at once.
    // MUTATION: the temporary run off the chain — build#2 starts here.
    expect(t.events).toEqual(["build#1:u1"]);

    releaseWork();
    await run;
    await settle();
    expect(t.events).toEqual([
      "build#1:u1",
      "shutdown.start#1",
      "shutdown.done#1",
      "build#2:u1",
      "promote#2",
    ]);
  });

  it("builds nothing for an account that is not the authenticated one", async () => {
    const t = setup();
    t.signIn("u1");
    // MUTATION: no check — a stack for an account the phone has no session for.
    await expect(t.lifecycle.runWithTemporaryInfra("u2", async () => "x")).rejects.toThrow(
      /authenticated account only/,
    );
    t.signOut();
    await expect(t.lifecycle.runWithTemporaryInfra("u1", async () => "x")).rejects.toThrow(
      /authenticated account only/,
    );
    expect(t.builds()).toBe(0);
  });

  it("shuts the stack down when the work throws, hands the error on, and leaves the chain usable", async () => {
    const t = setup();
    t.signIn("u1");

    await expect(
      t.lifecycle.runWithTemporaryInfra("u1", async () => {
        throw new Error("the look failed");
      }),
    ).rejects.toThrow("the look failed");
    // MUTATION: the shutdown not in a finally — a stack left open under a failed look.
    expect(t.events).toEqual(["build#1:u1", "shutdown.start#1", "shutdown.done#1"]);

    // The chain is not poisoned: the app's own build goes through afterwards.
    t.lifecycle.startInfraLifecycle();
    await settle();
    expect(t.lifecycle.getInfraReadiness().userId).toBe("u1");
  });

  it("goes live before the work, and a failed live start is the caller's, after a shutdown", async () => {
    const t = setup();
    t.signIn("u1");
    t.failLive(true);

    await expect(t.lifecycle.runWithTemporaryInfra("u1", async () => "never")).rejects.toThrow(
      "live start failed",
    );
    expect(t.events).toEqual(["build#1:u1", "shutdown.start#1", "shutdown.done#1"]);
  });
});
