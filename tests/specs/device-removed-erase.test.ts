/**
 * A device its account REMOVED erases itself with no button; one that merely
 * lapsed or was displaced still waits to be signed out by hand.
 *
 * `thisDeviceStop` (the device's own verified roster) names the stop;
 * `silentEraseFact` is the line between "erases itself" and "shows a screen";
 * the eraser is the REAL `makeSilentEraser` the gate runs. The erase itself
 * (`eraseAfterRemoval`) is checked here against a recording teardown, and end
 * to end in removed-device-erase.test.ts.
 */
import type { ThisDeviceStop } from "@/infrastructure/crypto/deviceRemoved";

const ROOT = "root-a";
const USER = "user-a";

type RosterRow = Partial<
  Record<"account_vanished_at" | "self_revoked_at" | "self_displaced_at" | "self_lapsed_at", string>
>;

function setupGate(
  row: RosterRow,
  opts: { infra?: boolean; eraseFails?: "vanish" | "removal" | null } = {},
) {
  const calls: string[] = [];
  // What reached a release build (logger) and what only a development build
  // shows (teardownLog).
  const visible: string[] = [];
  const devOnly: string[] = [];
  jest.doMock("@/infrastructure/logger", () => ({
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: (msg: string) => void visible.push(msg),
    },
  }));
  jest.doMock("@/infrastructure/logger/teardownLog", () => ({
    teardownLog: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: (msg: string) => void devOnly.push(msg),
    },
  }));
  jest.doMock("@/infrastructure/CompositionRoot", () => ({
    tryGetLocalFirstInfra: () =>
      opts.infra === false ? null : { ownRosterRepo: { find: async () => row } },
  }));
  jest.doMock("@/features/auth/appLock/appLockDestruct", () => ({
    eraseAfterVerifiedVanish: async () => {
      if (opts.eraseFails === "vanish") throw new Error("keychain locked");
      calls.push("erase.vanish");
    },
    eraseAfterRemoval: async (rootId: string, userId: string) => {
      if (opts.eraseFails === "removal") throw new Error("keychain locked");
      calls.push(`erase.removal:${rootId}:${userId}`);
    },
  }));
  let mod!: typeof import("@/providers/deviceStopEraser");
  let stop!: typeof import("@/infrastructure/crypto/deviceRemoved");
  let store!: typeof import("@/state/stores/authStore");
  let ended!: typeof import("@/infrastructure/account/accountEnded");
  jest.isolateModules(() => {
    mod = require("@/providers/deviceStopEraser");
    stop = require("@/infrastructure/crypto/deviceRemoved");
    store = require("@/state/stores/authStore");
    ended = require("@/infrastructure/account/accountEnded");
  });
  store.authStore.setState({
    status: "authenticated",
    userId: USER,
    rootId: ROOT,
    walletAddress: null,
    chainType: null,
  });
  /** What the gate does for this roster: the erase it starts on its own, if any. */
  const gate = async (): Promise<{
    kind: ThisDeviceStop["kind"] | null;
    outcome: string | null;
  }> => {
    const found = await stop.thisDeviceStop(
      { find: async () => row as never } as never,
      USER,
      "fresh",
    );
    if (!found) return { kind: null, outcome: null };
    const fact = mod.silentEraseFact(found.kind);
    if (!fact) return { kind: found.kind, outcome: null };
    return { kind: found.kind, outcome: await mod.silentEraserFor(fact).run() };
  };
  return { calls, visible, devOnly, gate, mod, store, ended };
}

afterEach(() => {
  jest.resetModules();
});

describe("what the gate does for each stop", () => {
  it("a removed device erases itself, with no press", async () => {
    const t = setupGate({ self_revoked_at: "2026-10-28T10:00:00.000Z" });

    const result = await t.gate();

    // MUTATION: `removed` mapped to null — the screen and its button return.
    expect(result).toEqual({ kind: "removed", outcome: "erased" });
    expect(t.calls).toEqual([`erase.removal:${ROOT}:${USER}`]);
  });

  it.each([
    ["lapsed", { self_lapsed_at: "2026-10-28T10:00:00.000Z" }],
    ["displaced", { self_displaced_at: "2026-10-28T10:00:00.000Z" }],
  ] as const)("a %s device does not: it shows its screen and waits", async (kind, row) => {
    const t = setupGate(row);

    const result = await t.gate();

    // MUTATION: every stop erased — a phone unused for months, or one whose
    // slot another key took, loses its data on the roster's word.
    expect(result).toEqual({ kind, outcome: null });
    expect(t.calls).toEqual([]);
  });

  it("a vanished account still erases through its own path, not the removal's", async () => {
    const t = setupGate({ account_vanished_at: "2026-10-28T10:00:00.000Z" });

    const result = await t.gate();

    expect(result).toEqual({ kind: "vanished", outcome: "erased" });
    expect(t.calls).toEqual(["erase.vanish"]);
  });

  it("the mapping itself", () => {
    const t = setupGate({});
    expect(t.mod.silentEraseFact("vanished")).toBe("vanish");
    expect(t.mod.silentEraseFact("removed")).toBe("removal");
    expect(t.mod.silentEraseFact("displaced")).toBeNull();
    expect(t.mod.silentEraseFact("lapsed")).toBeNull();
  });

  it("the removal eraser erases only while the roster still says removed", async () => {
    // The cover is up for a stale `removed`; the roster now says something else.
    const t = setupGate({ self_lapsed_at: "2026-10-28T10:00:00.000Z" });

    const outcome = await t.mod.silentEraserFor("removal").run();

    expect(outcome).toBe("not-this-account");
    expect(t.calls).toEqual([]);
  });

  it("stands down while another teardown owns the screen, then erases", async () => {
    const t = setupGate({ self_revoked_at: "2026-10-28T10:00:00.000Z" });
    t.store.authStore.setLoggingOut(true);

    expect(await t.mod.silentEraserFor("removal").run()).toBe("busy");
    expect(t.calls).toEqual([]);

    t.store.authStore.setLoggingOut(false);
    expect(await t.mod.silentEraserFor("removal").run()).toBe("erased");
  });

  it("an absent infra is a read that could not be made, not 'not this account'", async () => {
    const t = setupGate({ self_revoked_at: "2026-10-28T10:00:00.000Z" }, { infra: false });

    // MUTATION: `return false` for an absent infra — the cover reads it as
    // nothing to erase and never looks again.
    expect(await t.mod.silentEraserFor("removal").run()).toBe("failed");
    expect(t.calls).toEqual([]);
  });
});

describe("a failed erase is reported where it can be seen", () => {
  const revoked = { self_revoked_at: "2026-10-28T10:00:00.000Z" };

  it("a failed removal erase reaches the release-visible logger", async () => {
    const t = setupGate(revoked, { eraseFails: "removal" });

    expect(await t.mod.silentEraserFor("removal").run()).toBe("failed");

    // MUTATION: the removal eraser on teardownLog — a device that kept the seed
    // of an account that refused it leaves no line in a release build.
    expect(t.visible).toEqual(["removal.silent_erase_failed"]);
  });

  it("a failed vanish erase stays development-only: a duress wipe must not leave a trace", async () => {
    const t = setupGate(
      { account_vanished_at: "2026-10-28T10:00:00.000Z" },
      { eraseFails: "vanish" },
    );

    expect(await t.mod.silentEraserFor("vanish").run()).toBe("failed");

    expect(t.visible).toEqual([]);
    expect(t.devOnly).toEqual(["vanish.silent_erase_failed"]);
  });
});

describe("eraseAfterRemoval", () => {
  function setupErase(outcome: "ran" | "joined" = "ran") {
    const order: string[] = [];
    let teardownOpts: Record<string, unknown> | null = null;
    let failTeardown = false;
    // The gate's setup above mocks this module; mock registrations outlive resetModules.
    jest.dontMock("@/features/auth/appLock/appLockDestruct");
    jest.doMock("@/infrastructure/logger/teardownLog", () => ({
      teardownLog: {
        debug: () => undefined,
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      },
    }));
    jest.doMock("expo-router", () => ({
      router: { replace: (to: string) => order.push(`navigate:${to}`) },
    }));
    jest.doMock("@/features/settings/services/accountTeardown", () => ({
      eraseVanishedAccountHere: async () => undefined,
      vanishAccountEverywhere: async () => undefined,
      VanishNotSentError: class extends Error {},
      VanishRefusedError: class extends Error {},
      logoutAndForget: async (opts: Record<string, unknown>) => {
        teardownOpts = opts;
        order.push("logoutAndForget");
        if (failTeardown) throw new Error("wipe failed");
        (opts.navigate as () => void)();
        return outcome;
      },
    }));
    jest.doMock("@/infrastructure/CompositionRoot", () => ({ tryGetLocalFirstInfra: () => null }));
    jest.doMock("@/infrastructure/auth/SessionRecoveryController", () => ({
      sessionRecoveryController: { lockWallet: () => true },
    }));
    jest.doMock("@/features/auth/appLock/pinLock", () => ({
      clearPin: async (rootId: string) => void order.push(`clearPin:${rootId}`),
    }));
    jest.doMock("@/features/auth/appLock/appLockSettings", () => ({
      clearAppLockSettings: async (rootId: string) => void order.push(`clearSettings:${rootId}`),
    }));
    jest.doMock("@/features/auth/appLock/authOrigin", () => ({
      clearAuthOrigin: async (rootId: string) => void order.push(`clearOrigin:${rootId}`),
    }));
    let destruct!: typeof import("@/features/auth/appLock/appLockDestruct");
    let notice!: typeof import("@/state/stores/removedDeviceNotice").removedDeviceNotice;
    jest.isolateModules(() => {
      destruct = require("@/features/auth/appLock/appLockDestruct");
      notice = require("@/state/stores/removedDeviceNotice").removedDeviceNotice;
    });
    return {
      order,
      destruct,
      notice,
      opts: () => teardownOpts,
      failTeardown: () => (failTeardown = true),
    };
  }

  it("runs the removed Forget: silent, seed taken, for this root, landing on login", async () => {
    const t = setupErase();

    await t.destruct.eraseAfterRemoval(ROOT, USER);

    expect(t.opts()).toMatchObject({
      forgetSeed: true,
      removed: { rootId: ROOT },
      userId: USER,
      silent: true,
    });
    // MUTATION: `removed` left out — the Forget waits on a server that refuses it.
    expect(t.order).toContain("navigate:/login");
  });

  it("leaves the app-lock clear to the teardown, which owns it for every erase that takes the seed", async () => {
    const t = setupErase();

    await t.destruct.eraseAfterRemoval(ROOT, USER);

    // MUTATION: a copy of the clear here again — cleared before (or without) the
    // teardown, the lock is gone from an account whose removal it then refused,
    // and the callers that never carried a copy (Settings, the gates) keep theirs.
    expect(t.opts()?.beforeErase).toBeUndefined();
    expect(t.order.some(step => step.startsWith("clear"))).toBe(false);
  });

  it("leaves the notice to the teardown run: it alone knows who joined it", async () => {
    const t = setupErase("ran");

    await t.destruct.eraseAfterRemoval(ROOT, USER);

    // MUTATION: the notice shown here again — a silent caller (a duress Forget)
    // that joined the run is then told, by the notice, that it was a removal.
    // That the run shows it, and to whom it does not, is removed-device-erase.test.ts.
    expect(t.notice.get()).toBeNull();
  });

  it("says nothing when the erase failed", async () => {
    const t = setupErase();
    t.failTeardown();

    await expect(t.destruct.eraseAfterRemoval(ROOT, USER)).rejects.toThrow("wipe failed");

    expect(t.notice.get()).toBeNull();
  });
});

describe("the ended latch owns the erase hand-off", () => {
  const settle = async () => {
    for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r));
  };

  it("a sibling, or a vanish acked late: the account is erased silently, from outside its stack", async () => {
    const t = setupGate({});
    t.mod.installAccountEndedErase();
    expect(t.calls).toEqual([]);
    t.ended.markAccountEnded(USER, "vanish-verified");
    await settle();
    // MUTATION: nothing installed on the latch — a sibling (or a late ack, whose stack the gate
    // silenced) is never erased in this process, the seed left on the phone.
    expect(t.calls).toEqual(["erase.vanish"]);
  });

  it("another account ending is not this one's to erase", async () => {
    const t = setupGate({});
    t.mod.installAccountEndedErase();
    t.ended.markAccountEnded("someone-else", "vanished");
    await settle();
    expect(t.calls).toEqual([]);
  });

  it("busy is asked again later; a failure at the next foreground; erased ends it", async () => {
    const t = setupGate({});
    const outcomes: Array<"busy" | "failed" | "erased"> = ["busy", "failed", "erased"];
    const later: Array<() => void> = [];
    const fg: Array<() => void> = [];
    let offs = 0;
    t.mod.eraseEndedAccount({
      run: async () => outcomes.shift()!,
      later: fn => void later.push(fn),
      onForeground: fn => {
        fg.push(fn);
        return () => void offs++;
      },
    });
    await settle();
    expect(later).toHaveLength(1);
    later[0]();
    await settle();
    // MUTATION: a failure not asked again — under duress the blank cover holds the seed.
    expect(fg).toHaveLength(1);
    fg[0]();
    await settle();
    expect(outcomes).toEqual([]);
    expect(offs).toBe(1);
  });
});
