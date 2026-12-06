/**
 * The push hook (`useOramaPushRegistration`): nothing is registered under the
 * account. What it does is the device's own side, and each outcome is its own:
 *   - a device of its account starts its receiver ONCE per signed-in account;
 *   - a device waiting for approval (or a recovery, no key-set id yet) starts nothing and leaves
 *     nothing: it has no mailbox, so no wake can reach it (design risk 3);
 *   - a stopped device or an inactive companion leaves the account's topics (cleared under its
 *     session, the pair deleted) and stops its receiver, once;
 *   - a new provider token is a keeper pass; a sign-out stops the receiver.
 * Runs the hook's effect directly (no renderer in this repo's tests).
 */
type Auth = { status: string; userId: string | null };

function mountHook(opts: {
  standing: "receives" | "leaves" | "waits";
  stopped?: boolean;
  platform?: "ios" | "android";
}) {
  const did: string[] = [];
  const auth: Auth = { status: "authenticated", userId: "user-A" };
  const listeners: Array<(a: Auth) => void> = [];
  const emitted = new Map<string, Array<() => void>>();
  const replaced: Array<() => void> = [];
  const granted: Array<(c: unknown) => void> = [];
  let standing = opts.standing;
  jest.doMock("react", () => ({ useEffect: (fn: () => void) => fn() }));
  jest.doMock("react-native", () => ({ Platform: { OS: opts.platform ?? "android" } }));
  jest.doMock("@/state/stores/authStore", () => ({
    authStore: {
      getState: () => ({ ...auth }),
      subscribe: (l: (a: Auth) => void) => {
        listeners.push(l);
        return () => undefined;
      },
    },
  }));
  jest.doMock("@/infrastructure/logger", () => ({
    logger: { info() {}, warn() {}, error() {} },
  }));
  jest.doMock("@/calling/native/CallKeepService", () => ({
    __esModule: true,
    default: { getInstance: () => ({ on() {}, off() {} }) },
  }));
  jest.doMock("@/infrastructure/CompositionRoot", () => ({
    subscribeInfraChange: () => () => undefined,
    tryGetLocalFirstInfra: () => ({
      ownRosterRepo: {},
      emitter: {
        on: (topic: string, fn: () => void) => {
          emitted.set(topic, [...(emitted.get(topic) ?? []), fn]);
          return () => undefined;
        },
      },
    }),
  }));
  jest.doMock("@/infrastructure/permissions", () => ({
    subscribePermissionChanges: (fn: (c: unknown) => void) => {
      granted.push(fn);
      return () => undefined;
    },
  }));
  jest.doMock("@/infrastructure/crypto/deviceRemoved", () => ({
    thisDeviceStop: async () => (opts.stopped ? { kind: "removed" } : null),
  }));
  jest.doMock("@/infrastructure/crypto/deviceStanding", () => ({
    thisDeviceStandingTopic: () => "standing",
  }));
  jest.doMock("@/infrastructure/notify/pushStanding", () => ({
    thisDevicePushStanding: async () => standing,
  }));
  jest.doMock("@/infrastructure/notify/pushTopicRuntime", () => ({
    leavePushTopics: async (userId: string, o: { clear: boolean }) => {
      did.push(`leave:${userId}:${o.clear ? "clear" : "forget"}`);
      return "cleared";
    },
    pushTopicKeeper: () => ({
      refreshSaid: async (reason: string) => void did.push(`keeper:${reason}`),
    }),
  }));
  jest.doMock("@/channels/push", () => ({
    pushChannel: {
      syncReceiver: async (userId: string) => void did.push(`receiver:start:${userId}`),
      stopReceiver: async () => void did.push("receiver:stop"),
      onRegistrationReplaced: (fn: () => void) => {
        replaced.push(fn);
        return () => undefined;
      },
    },
  }));
  jest.doMock("anchat-ntfy", () => ({
    setNtfyActiveUser: async (id: string | null) => void did.push(`active:${id}`),
  }));
  let hook!: () => void;
  jest.isolateModules(() => {
    hook = require("@/shared/hooks/useOramaPushRegistration").useOramaPushRegistration;
  });
  hook();
  return {
    did,
    auth,
    emit: (topic: string) => (emitted.get(topic) ?? []).forEach(fn => fn()),
    setStanding: (s: typeof standing) => {
      standing = s;
    },
    signIn: (userId: string | null, status = "authenticated") => {
      auth.userId = userId;
      auth.status = status;
      listeners.forEach(l => l({ ...auth }));
    },
    replaceToken: () => replaced.forEach(fn => fn()),
    grant: () => granted.forEach(fn => fn({ kind: "notifications", status: { state: "granted" } })),
  };
}

const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r));
};

afterEach(() => jest.resetModules());

describe("the push hook: the device's own side", () => {
  it("a device of its account starts its receiver once, whatever triggers again", async () => {
    const t = mountHook({ standing: "receives" });
    await settle();
    t.emit("own_device_registered");
    t.emit("standing");
    t.replaceToken();
    await settle();
    // MUTATION: started on every trigger — the APK's stream reconnects a few times per boot.
    expect(t.did.filter(d => d.startsWith("receiver:start"))).toEqual(["receiver:start:user-A"]);
    expect(t.did).toContain("active:user-A");
    // A new token is a keeper pass (the topics re-registered with it), never a device row.
    expect(t.did).toContain("keeper:token");
    expect(t.did.some(d => d.startsWith("leave"))).toBe(false);
  });

  it("a device waiting for approval starts nothing and leaves nothing (no mailbox, no wake)", async () => {
    const t = mountHook({ standing: "waits" });
    await settle();
    // MUTATION: `waits` read as `receives` — a pending phone holds a subscriber (and a wake lock)
    // for an account it is not a device of.
    expect(t.did.filter(d => d.startsWith("receiver") || d.startsWith("leave"))).toEqual([]);
    // Approved: the roster write that lists it is the moment.
    t.setStanding("receives");
    t.emit("own_device_registered");
    await settle();
    expect(t.did.filter(d => d.startsWith("receiver"))).toEqual(["receiver:start:user-A"]);
  });

  it.each([
    ["an inactive companion", { standing: "leaves" as const }],
    ["a stopped device", { standing: "receives" as const, stopped: true }],
  ])(
    "%s leaves the account's topics once, stops listening, and names no account",
    async (_n, o) => {
      const t = mountHook(o);
      await settle();
      t.emit("standing");
      await settle();
      // MUTATION: the leave not called — the device stays named on its mailbox row and pushed.
      expect(t.did.filter(d => d.startsWith("leave"))).toEqual(["leave:user-A:clear"]);
      expect(t.did).toContain("receiver:stop");
      expect(t.did.filter(d => d.startsWith("receiver:start"))).toEqual([]);
      // MUTATION: the active account not cleared — a wake still composes its names.
      expect(t.did.filter(d => d.startsWith("active")).at(-1)).toBe("active:null");
    },
  );

  it("a sign-out stops the receiver; another account signed in starts its own", async () => {
    const t = mountHook({ standing: "receives" });
    await settle();
    t.signIn(null, "unauthenticated");
    await settle();
    expect(t.did).toContain("receiver:stop");
    expect(t.did.at(-1)).toBe("active:null");
    t.signIn("user-B");
    await settle();
    // MUTATION: `listeningFor` kept across the sign-out — the next account never listens.
    expect(t.did.filter(d => d.startsWith("receiver:start"))).toEqual([
      "receiver:start:user-A",
      "receiver:start:user-B",
    ]);
  });

  it("a notification grant is a keeper pass with the first token there is", async () => {
    const t = mountHook({ standing: "receives", platform: "ios" });
    await settle();
    t.grant();
    await settle();
    expect(t.did).toContain("keeper:token");
  });
});

describe("thisDevicePushStanding: which device listens", () => {
  async function standingOf(
    standing: Record<string, unknown> | null,
    o: { signedIn?: string; infra?: boolean; deviceId?: string | null } = {},
  ) {
    // The hook's cases above stand a mock in for the module under test here.
    jest.dontMock("@/infrastructure/notify/pushStanding");
    // Each case's own records: the dynamic imports inside resolve from a fresh registry.
    jest.resetModules();
    jest.doMock("@/state/stores/authStore", () => ({
      authStore: { getState: () => ({ userId: o.signedIn ?? "user-A" }) },
    }));
    jest.doMock("@/infrastructure/CompositionRoot", () => ({
      tryGetLocalFirstInfra: () =>
        o.infra === false
          ? null
          : { serverClock: { nowMs: () => 0 }, db: {}, devicePrekeySecretRepo: {} },
    }));
    jest.doMock("@/data/crypto/v2/deviceInstallId", () => ({
      readDeviceInstallId: async () => (o.deviceId === undefined ? "dev-1" : o.deviceId),
    }));
    jest.doMock("@/infrastructure/crypto/deviceStanding", () => ({
      thisDeviceStanding: async () => standing,
    }));
    jest.doMock("@/data/repositories/AccountRestoreRepository", () => ({
      openRestorePath: async () => null,
    }));
    let fn!: (u: string) => Promise<string>;
    jest.isolateModules(() => {
      fn = require("@/infrastructure/notify/pushStanding").thisDevicePushStanding;
    });
    return fn("user-A");
  }

  it("a member, or an inactive primary, receives; an inactive companion leaves", async () => {
    expect(await standingOf({ kind: "member" })).toBe("receives");
    expect(await standingOf({ kind: "inactive", role: "primary" })).toBe("receives");
    expect(await standingOf({ kind: "inactive", role: "companion" })).toBe("leaves");
  });

  it.each([
    ["waiting for approval (a join)", { kind: "admission", path: "join" }],
    ["a recovery", { kind: "admission", path: "recovery" }],
    ["nothing recorded yet", { kind: "unknown" }],
    ["removed (the hook's own stop check leaves it)", { kind: "removed" }],
  ])("%s waits: it has no mailbox, nothing listens", async (_n, standing) => {
    // MUTATION: anything but a member taken as `receives` — a pending phone listens.
    expect(await standingOf(standing)).toBe("waits");
  });

  it("another account signed in, no infra, or no key-set id yet: waits, and reads nothing", async () => {
    expect(await standingOf({ kind: "member" }, { signedIn: "user-B" })).toBe("waits");
    expect(await standingOf({ kind: "member" }, { infra: false })).toBe("waits");
    expect(await standingOf({ kind: "member" }, { deviceId: null })).toBe("waits");
  });
});
