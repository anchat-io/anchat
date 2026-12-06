/**
 * Logout teardown is single-flight.
 *
 * Measured on device: two teardowns started in the same millisecond, and the
 * second ran its cache wipe after the first had already cleared the session and
 * shut the infra down. This runs the REAL `logoutAndForget` against the REAL
 * authStore; everything it reaches across the network or the native layer is a
 * recording fake, so the test can count how many teardowns actually ran.
 *
 * RULE FOR THIS FILE: every assertion traces to a shipped bug
 * or to an invariant stated in a code comment.
 */

function setup(signing: "no-connection" | "not-a-member" = "not-a-member") {
  const counts = { rpcStop: 0, flusherStop: 0, wipe: 0, connectionLogout: 0 };
  // The module registry the teardown runs in (isolateModules): an RpcError
  // must come from it for the teardown's instanceof to see it.
  let rpcTypes!: typeof import("@/infrastructure/sync/types");
  const armed: string[] = [];
  const vanishedWith: Array<string | null> = [];

  const fakeInfra = {
    outboxRepo: { clearBackoffForCurrentUser: async () => ({ updated: 0 }) },
    outboxFlusher: {
      flushAndWait: async () => ({ drained: true, leftover: 0 }),
      stop: async () => void counts.flusherStop++,
    },
    rpc: { stop: async () => void counts.rpcStop++ },
    // The vanish signer's first read. "no-connection": the RPC queue gave up
    // (transient); "not-a-member": no identity on this device (permanent).
    devicePrekeySecretRepo: {
      findIdentity: async () => {
        if (signing === "no-connection") {
          throw new rpcTypes.RpcError({ code: "NOT_CONNECTED", message: "not sent" });
        }
        return null;
      },
    },
    syncEngine: { stop: async () => undefined },
    quiesce: async () => undefined,
    db: {
      execute: async () => ({ rowsAffected: 0 }),
      wipeAccount: async () => void counts.wipe++,
    },
  };

  jest.doMock("@/infrastructure/CompositionRoot", () => ({
    getLocalFirstInfra: () => fakeInfra,
    // The presence farewell asks for the live infra; there is none here.
    tryGetLocalFirstInfra: () => null,
  }));
  jest.doMock("@/data/crypto", () => ({
    SeedStorage: {},
  }));
  jest.doMock("@/calling/state/callStore", () => ({
    clearCallStoreForAccountChange: async () => undefined,
  }));
  // The live call's end has its own tests; the real manager pulls in
  // WebRTC, which cannot load under Node.
  jest.doMock("@/calling/managers/CallManager", () => ({
    endCallsForAccountTeardown: async () => undefined,
  }));
  // expo-notifications and expo-crypto ship ESM and cannot load under Node; the
  // teardown imports these modules statically.
  jest.doMock("@/features/settings/services/lapseWarnings", () => ({
    cancelLapseWarnings: async () => undefined,
  }));
  jest.doMock("@/shared/persistentCache", () => ({
    __esModule: true,
    default: { clearAll: async () => undefined },
  }));
  jest.doMock("@/shared/avatarCache", () => ({ clearAllCachedAvatars: async () => undefined }));
  jest.doMock("@/infrastructure/sync/connection", () => ({
    getConnectionLayer: () => ({ logout: async () => void counts.connectionLogout++ }),
  }));
  jest.doMock("@/infrastructure/auth", () => ({
    getJwtSessionManager: () => ({ requestRefresh: async () => undefined }),
  }));
  jest.doMock("@/data/crypto/keys/KeyStore", () => ({
    keyStore: { clearPersisted: async () => undefined, clearMemory: () => undefined },
  }));
  jest.doMock("@/presentation/hooks/useMessages", () => ({ clearMessageCaches: () => undefined }));
  jest.doMock("@/presentation/hooks/useConversation", () => ({
    clearConversationHeaderCache: () => undefined,
  }));
  jest.doMock("@/features/settings/services/vanishUserService", () => ({
    vanishUserAccount: async (_userId: string, rootId: string | null) =>
      void vanishedWith.push(rootId),
  }));
  jest.doMock("@/shared/purgeLedger", () => ({
    PENDING_PURGE_KEY: "@anchat:pending-purge:v1",
    armPendingPurge: async (rootId: string) => void armed.push(rootId),
  }));
  jest.doMock("@/features/settings/services/walletArtifacts", () => ({
    purgeWalletArtifactsDurable: async () => undefined,
  }));
  jest.doMock("@/core/use-cases/settings", () => ({ vanishAccount: async () => undefined }));
  // The roster self-revocation on Forget has its own tests; this file
  // is about the teardown running once.
  jest.doMock("@/features/settings/services/forgetSelfRevoke", () => ({
    revokeThisDeviceBeforeForget: async () => undefined,
  }));

  let teardown!: typeof import("@/features/settings/services/accountTeardown");
  let store!: typeof import("@/state/stores/authStore");
  jest.isolateModules(() => {
    teardown = require("@/features/settings/services/accountTeardown");
    store = require("@/state/stores/authStore");
    rpcTypes = require("@/infrastructure/sync/types");
  });

  store.authStore.setState({
    status: "authenticated",
    userId: "u1",
    rootId: "r1",
    walletAddress: null,
    chainType: null,
  });

  const logout = (forgetSeed: boolean) =>
    teardown.logoutAndForget({ forgetSeed, userId: "u1", lockWallet: () => undefined });
  const erase = (over: { rootId?: string; beforeErase?: () => Promise<void> } = {}) =>
    teardown.eraseVanishedAccountHere({
      userId: "u1",
      rootId: "r1",
      silent: true,
      lockWallet: () => undefined,
      ...over,
    });

  return { counts, logout, erase, armed, vanishedWith, store, teardown };
}

beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  jest.resetModules();
});

describe("logoutAndForget", () => {
  it("runs ONE teardown when two start at once, and both callers see it finish", async () => {
    const t = setup();

    await Promise.all([t.logout(false), t.logout(false)]);

    expect(t.counts.rpcStop).toBe(1);
    expect(t.counts.flusherStop).toBe(1);
    expect(t.counts.connectionLogout).toBe(1);
    expect(t.store.authStore.getState().status).toBe("unauthenticated");
  });

  it("lets a plain logout join a running Forget — the Forget already does more", async () => {
    const t = setup();

    await Promise.all([t.logout(true), t.logout(false)]);

    expect(t.counts.rpcStop).toBe(1);
    expect(t.counts.wipe).toBe(1);
  });

  it("refuses a Forget while a plain logout runs, rather than leaving the seed behind", async () => {
    const t = setup();

    const plain = t.logout(false);
    // A plain logout never wipes. Merging a Forget into it would report success
    // for a wipe that did not happen — the destruct path depends on it happening.
    await expect(t.logout(true)).rejects.toThrow(/refusing a conflicting one/);
    await plain;

    expect(t.counts.wipe).toBe(0);
  });

  it("runs again once the previous teardown has finished", async () => {
    const t = setup();

    await t.logout(false);
    t.store.authStore.setState({
      status: "authenticated",
      userId: "u1",
      rootId: "r1",
      walletAddress: null,
      chainType: null,
    });
    await t.logout(false);

    expect(t.counts.rpcStop).toBe(2);
  });
});

// The erase of a vanished account shares the one teardown
// guard, and takes the seed of the account it was verified for — never another.
describe("eraseVanishedAccountHere", () => {
  it("joins a Forget of the same account already running — one wipe", async () => {
    const t = setup();
    await Promise.all([t.logout(true), t.erase()]);
    expect(t.counts.rpcStop).toBe(1);
  });

  it("is refused while a plain logout runs — that would leave the seed", async () => {
    const t = setup();
    const plain = t.logout(false);
    await expect(t.erase()).rejects.toThrow(/refusing a vanish erase/);
    await plain;
    expect(t.vanishedWith).toEqual([]);
  });

  it("lets a logout of either kind join it — it already does more", async () => {
    const t = setup();
    await Promise.all([t.erase(), t.logout(true), t.logout(false)]);
    expect(t.counts.rpcStop).toBe(1);
    expect(t.vanishedWith).toEqual(["r1"]);
  });

  it("arms and erases the rootId it was handed", async () => {
    const t = setup();
    await t.erase();
    expect(t.armed).toEqual(["r1"]);
    expect(t.vanishedWith).toEqual(["r1"]);
  });

  it("touches nothing when the signed-in account is not the one it is for", async () => {
    const t = setup();
    await expect(t.erase({ rootId: "rX" })).rejects.toThrow(/not the one this erase is for/);
    expect(t.counts.connectionLogout).toBe(0);
    expect(t.armed).toEqual([]);
    expect(t.store.authStore.getState().status).toBe("authenticated");
  });

  it("runs what waits for the commit (the app lock) only once committed", async () => {
    const t = setup();
    const seen: Array<{ covered: boolean; connectionDown: boolean; wiped: boolean }> = [];
    await t.erase({
      beforeErase: async () =>
        void seen.push({
          covered: t.store.authStore.getIsLoggingOut(),
          connectionDown: t.counts.connectionLogout > 0,
          wiped: t.vanishedWith.length > 0,
        }),
    });
    // After the commit (cover up), before anything is torn down or wiped.
    expect(seen).toEqual([{ covered: true, connectionDown: false, wiped: false }]);
  });
});

describe("vanishAccountEverywhere under duress", () => {
  it("lowers its blank cover and keeps the app lock when the vanish cannot be signed", async () => {
    // Offline under coercion: the signer throws before anything is queued. A
    // cover left up stranded the phone; an app lock cleared up front left it
    // open to whoever held it after a restart.
    const t = setup("no-connection");
    let lockCleared = false;
    let held = 0;
    await expect(
      t.teardown.vanishAccountEverywhere({
        userId: "u1",
        silent: true,
        lockWallet: () => undefined,
        beforeErase: async () => {
          lockCleared = true;
        },
        onCoverAbandoned: () => void held++,
      }),
    ).rejects.toBeInstanceOf(t.teardown.VanishNotSentError);
    // The teardown gate is down (a later erase must not wait behind it) and
    // the blank is handed to the hold — never a blank turning back into the
    // PIN pad.
    expect(t.store.authStore.getIsLoggingOut()).toBe(false);
    expect(held).toBe(1);
    expect(lockCleared).toBe(false);
    expect(t.vanishedWith).toEqual([]);
  });

  it("names a vanish this device can never send as refused, not as waiting", async () => {
    // Not a device of its account: every later try would fail the same way.
    const t = setup("not-a-member");
    await expect(
      t.teardown.vanishAccountEverywhere({
        userId: "u1",
        silent: true,
        lockWallet: () => undefined,
      }),
    ).rejects.toBeInstanceOf(t.teardown.VanishRefusedError);
    expect(t.store.authStore.getIsLoggingOut()).toBe(false);
  });
});
