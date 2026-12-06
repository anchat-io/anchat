/**
 * The gateway refusing the session as a REVOKED DEVICE erases the device
 * (option A), where every other definitive
 * sign-in refusal still just signs the session out.
 *
 * Until now `DEVICE_REVOKED` met `isDefinitiveSignInFailure` and was merged
 * with every other 401/403 into `authStore.clearSession()`: two facts, one
 * representation. A removed device stayed on the phone with its seed.
 *
 * Runs the REAL JwtSessionManager and the REAL authStore. The tiers' network
 * calls are scripted: tier 1 is rejected, so tier 2 (the SIWE re-sign) runs and
 * is refused the way the gateway refuses it — the SDK's own error, built by
 * `SDKError.fromResponse` from the status and body Orama sends.
 */
import { SDKError } from "@orama-network/orama";

const ROOT = "root-a";
const USER = "user-a";
const WALLET = "SoLWalletAddress111";

function setup() {
  const erased: Array<[string, string]> = [];
  // What a release build shows (logger) and what only a development build does.
  const visible: string[] = [];
  const devOnly: string[] = [];
  let eraseSettles: "never" | "ok" | "fails" | "busy" = "ok";
  let inFlightError!: new (message: string) => Error;
  let vanishing = false;
  let siweError: unknown = null;
  // The revocation check has its own specs
  // (gateway-revocation.test.ts); here it is scripted, and the accounts it was
  // asked about are kept.
  let revocationHolds = true;
  // The basis the judge answers an erase with (a phone never admitted names its path).
  let erasedAs: Record<string, unknown> = { act: "erase", basis: "account_statement" };
  const judged: Array<{ address: string; rootId: string | null; userId: string | null }> = [];
  const erasedOpts: unknown[] = [];
  // The open infra the stop of a recovery is recorded through.
  const stops: Array<{ userId: string; path: string; status: string }> = [];
  const discarded: string[] = [];
  let infraAccount: string | null = USER;
  jest.doMock("@/infrastructure/CompositionRoot", () => ({
    tryGetLocalFirstInfra: () => ({
      selfUserId: () => infraAccount,
      db: { runInTransaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn({}) },
      ownDeviceAdmissionRepo: {
        setStatus: async (userId: string, path: string, status: string) =>
          void stops.push({ userId, path, status }),
      },
      profileEscrow: { discardOpeningKey: async (why: string) => void discarded.push(why) },
    }),
  }));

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
      info: (msg: string) => void devOnly.push(msg),
      warn: (msg: string) => void devOnly.push(msg),
      error: (msg: string) => void devOnly.push(msg),
    },
  }));
  jest.doMock("@/shared/vanishInProgress", () => ({ isVanishInProgress: () => vanishing }));
  jest.doMock("@/infrastructure/auth/gatewayRevocationLive", () => ({
    judgeRefusalForAccount: async (
      _err: unknown,
      account: { address: string; rootId: string | null; userId: string | null },
    ) => {
      judged.push(account);
      return revocationHolds
        ? erasedAs
        : { act: "withhold", kind: "no_statement", reason: "scripted", gatewayMisbehaving: false };
    },
  }));

  jest.doMock("@/infrastructure/sync/connection", () => ({
    getConnectionLayer: () => ({
      on: () => undefined,
      isInitialized: () => true,
      getJwt: () => null,
      getClient: () => ({ auth: {} }),
      hasRefreshToken: async () => true,
      getSessionAccount: () => ROOT,
    }),
  }));
  jest.doMock("@/infrastructure/sync/connection/ConnectionLayer", () => ({
    setSessionRenewer: () => undefined,
  }));
  jest.doMock("@/features/auth/services/WalletAuthService", () => ({
    siweReauth: async () => {
      throw siweError;
    },
  }));
  // Tier 1 is refused with a verdict, not a transient failure: tier 2 runs.
  jest.doMock("@/infrastructure/auth/deviceSessionKey", () => ({
    refreshWithDeviceKey: async () => {
      throw SDKError.fromResponse(401, { error: "refresh refused", code: "AUTH_REFRESH_INVALID" });
    },
  }));
  jest.doMock("@/infrastructure/auth/deviceAttestation", () => ({
    attestSession: async () => undefined,
    refreshAssertionFor: () => undefined,
  }));
  jest.doMock("@/features/auth/appLock/appLockDestruct", () => ({
    eraseAfterRemoval: (rootId: string, userId: string, opts?: unknown) => {
      erased.push([rootId, userId]);
      erasedOpts.push(opts ?? {});
      if (eraseSettles === "fails") return Promise.reject(new Error("keychain locked"));
      if (eraseSettles === "busy") {
        return Promise.reject(new inFlightError("a teardown is already running"));
      }
      return eraseSettles === "never" ? new Promise<void>(() => undefined) : Promise.resolve();
    },
  }));

  let manager!: import("@/infrastructure/auth/JwtSessionManager").JwtSessionManager;
  let store!: typeof import("@/state/stores/authStore");
  jest.isolateModules(() => {
    store = require("@/state/stores/authStore");
    inFlightError = require("@/shared/teardownInFlightError").TeardownInFlightError;
    const { JwtSessionManager } = require("@/infrastructure/auth/JwtSessionManager");
    manager = new JwtSessionManager();
  });
  store.authStore.setState({
    status: "authenticated",
    userId: USER,
    rootId: ROOT,
    walletAddress: WALLET,
    chainType: "solana",
  });
  manager.attachWallet({
    getState: () => ({ isUnlocked: true }),
    getActiveAccount: () => ({ id: "acct", addresses: { solana: WALLET } }),
    signMessage: async () => null,
    onStateChange: () => () => undefined,
  });

  return {
    erased,
    erasedOpts,
    stops,
    discarded,
    judgedAs: (j: Record<string, unknown>) => (erasedAs = j),
    infraOf: (account: string | null) => (infraAccount = account),
    judged,
    revocationDoesNotHold: () => (revocationHolds = false),
    visible,
    devOnly,
    vanishNow: () => (vanishing = true),
    eraseFails: () => (eraseSettles = "fails"),
    eraseRefusedBusy: () => (eraseSettles = "busy"),
    store,
    manager,
    refusedWith: (status: number, code: string) => {
      siweError = SDKError.fromResponse(status, { error: "refused", code });
      return siweError as SDKError;
    },
    refusedWithError: (err: unknown) => {
      siweError = err;
    },
    eraseNeverSettles: () => (eraseSettles = "never"),
    flush: () => new Promise<void>(r => setImmediate(r)),
  };
}

beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.resetModules();
});

describe("tier-2 sign-in refused by the gateway", () => {
  it("a 403 DEVICE_REVOKED takes the removal erase for the signed-in account, not a plain logout", async () => {
    const t = setup();
    const refusal = t.refusedWith(403, "DEVICE_REVOKED");

    await expect(t.manager.requestRefresh()).rejects.toBe(refusal);
    await t.flush();

    // MUTATION: the DEVICE_REVOKED branch removed — it falls into the plain
    // definitive-failure logout and the seed stays on the phone.
    expect(t.erased).toEqual([[ROOT, USER]]);
    // The manager does not sign the session out itself: the erase does, in its
    // own order. A session cleared first would leave the erase nothing to act for.
    expect(t.store.authStore.getState().status).toBe("authenticated");
  });

  // The revocation is checked before the erase.
  it("asks the check about the signed-in account before it erases, and erases only when it holds", async () => {
    const t = setup();
    const refusal = t.refusedWith(403, "DEVICE_REVOKED");

    await expect(t.manager.requestRefresh()).rejects.toBe(refusal);
    await t.flush();

    // The account named is the one whose session was refused: its address (the
    // device key's name), its root and its user.
    expect(t.judged).toEqual([{ address: WALLET, rootId: ROOT, userId: USER }]);
  });

  it("a DEVICE_REVOKED that does not hold up is not an erase: the refresh still fails with it", async () => {
    const t = setup();
    t.revocationDoesNotHold();
    const refusal = t.refusedWith(403, "DEVICE_REVOKED");

    // MUTATION: the verdict not read — the gateway's word alone erases the account.
    await expect(t.manager.requestRefresh()).rejects.toBe(refusal);
    await t.flush();

    expect(t.judged).toHaveLength(1);
    expect(t.erased).toEqual([]);
    // Not a sign-out either: nothing proves this device was removed, and nothing
    // proves it was not. The refusal recurs on the next refresh and is judged again.
    expect(t.store.authStore.getState().status).toBe("authenticated");
  });

  it.each([
    [403, "SIGN_IN_CLOSED"],
    [403, "NAMESPACE_NOT_OWNED"],
    [401, "AUTH_SIGNATURE_INVALID"],
    [403, "DEVICE_KEY_TAKEN"],
  ])("a %i %s signs the session out, and erases nothing", async (status, code) => {
    const t = setup();
    const refusal = t.refusedWith(status, code);

    await expect(t.manager.requestRefresh()).rejects.toBe(refusal);
    await t.flush();

    // MUTATION: every definitive refusal erased — a closed sign-in takes the
    // seed of an account nobody removed anything from.
    expect(t.erased).toEqual([]);
    expect(t.store.authStore.getState().status).toBe("unauthenticated");
  });

  it("a transient failure does neither: the session stays", async () => {
    const t = setup();
    const refusal = t.refusedWith(503, "AUTH_UNAVAILABLE");

    await expect(t.manager.requestRefresh()).rejects.toBe(refusal);
    await t.flush();

    expect(t.erased).toEqual([]);
    expect(t.store.authStore.getState().status).toBe("authenticated");
  });

  it("a DEVICE_REVOKED that lost its status is not a removal", async () => {
    const t = setup();
    t.refusedWithError(Object.assign(new Error("device revoked"), { code: "DEVICE_REVOKED" }));

    await expect(t.manager.requestRefresh()).rejects.toThrow("device revoked");
    await t.flush();

    expect(t.erased).toEqual([]);
  });

  it("does not wait for the erase: the refresh settles while the erase is still running", async () => {
    const t = setup();
    t.eraseNeverSettles();
    const refusal = t.refusedWith(403, "DEVICE_REVOKED");

    // A Forget that began with its own requestRefresh and joined this one is
    // the teardown the erase would wait on. MUTATION: the erase awaited —
    // this call never returns.
    await expect(t.manager.requestRefresh()).rejects.toBe(refusal);
    expect(t.erased).toEqual([[ROOT, USER]]);
  });
});

describe("a phone refused on its way in", () => {
  it("a stopped recovery is recorded for its own screen, never erased behind it", async () => {
    // Recovery.cancel denied the recovering session; the screen said
    // "Couldn't check on the recovery" (ADM-009) for ever.
    // MUTATION: `not_a_member` on the recovery path erased like any other — the phone is wiped
    // and the login screen tells it "someone else has your recovery phrase".
    const t = setup();
    t.judgedAs({ act: "erase", basis: "not_a_member", path: "recovery" });
    t.refusedWith(403, "DEVICE_REVOKED");
    await expect(t.manager.requestRefresh()).rejects.toBeDefined();
    for (let i = 0; i < 5; i++) await t.flush();
    expect(t.erased).toEqual([]);
    expect(t.stops).toEqual([{ userId: USER, path: "recovery", status: "stopped" }]);
    expect(t.discarded).toEqual(["recovery-stopped"]);
  });

  it("a stopped recovery with another account's infra open is erased as never admitted", async () => {
    const t = setup();
    t.judgedAs({ act: "erase", basis: "not_a_member", path: "recovery" });
    t.infraOf("user-b");
    t.refusedWith(403, "DEVICE_REVOKED");
    await expect(t.manager.requestRefresh()).rejects.toBeDefined();
    for (let i = 0; i < 5; i++) await t.flush();
    // MUTATION: the account not compared — the stop is written into another account's database.
    expect(t.stops).toEqual([]);
    expect(t.erased).toEqual([[ROOT, USER]]);
    expect(t.erasedOpts).toEqual([{ neverAdmitted: true }]);
  });

  it("a denied join is erased as never admitted; a removed member as removed", async () => {
    const join = setup();
    join.judgedAs({ act: "erase", basis: "not_a_member", path: "join" });
    join.refusedWith(403, "DEVICE_REVOKED");
    await expect(join.manager.requestRefresh()).rejects.toBeDefined();
    await join.flush();
    // MUTATION: the basis dropped — a denied join is told its phrase may be in other hands.
    expect(join.erasedOpts).toEqual([{ neverAdmitted: true }]);
    jest.resetModules();

    const member = setup();
    member.refusedWith(403, "DEVICE_REVOKED");
    await expect(member.manager.requestRefresh()).rejects.toBeDefined();
    await member.flush();
    expect(member.erasedOpts).toEqual([{}]);
  });
});

describe("the JWT path stands down while another teardown owns the screen", () => {
  it("does nothing during a vanish: the refusal recurs on the next refresh", async () => {
    const t = setup();
    t.vanishNow();
    const refusal = t.refusedWith(403, "DEVICE_REVOKED");

    await expect(t.manager.requestRefresh()).rejects.toBe(refusal);
    await t.flush();

    // MUTATION: the stand-down removed — the erase joins the vanish (or a
    // duress Forget) and the notice follows a wipe it did not run.
    expect(t.erased).toEqual([]);
    expect(t.devOnly).toContain("jwt.device_revoked_stood_down");
    expect(t.store.authStore.getState().status).toBe("authenticated");
  });

  it("does nothing during a logout or a duress Forget", async () => {
    const t = setup();
    t.store.authStore.setLoggingOut(true);
    const refusal = t.refusedWith(403, "DEVICE_REVOKED");

    await expect(t.manager.requestRefresh()).rejects.toBe(refusal);
    await t.flush();

    expect(t.erased).toEqual([]);
  });
});

describe("what the JWT path says", () => {
  it("names the revoke only in a development build", async () => {
    const t = setup();
    t.refusedWith(403, "DEVICE_REVOKED");

    await t.manager.requestRefresh().catch(() => undefined);
    await t.flush();

    // MUTATION: `console.error` back — a release build logs that this device was revoked.
    expect(console.error).not.toHaveBeenCalled();
    expect(t.visible).toEqual([]);
    expect(t.devOnly).toContain("jwt.device_revoked_erasing");
  });

  it("a FAILED erase is visible in a release build: it is not stealth", async () => {
    const t = setup();
    t.eraseFails();
    t.refusedWith(403, "DEVICE_REVOKED");

    await t.manager.requestRefresh().catch(() => undefined);
    await t.flush();

    // MUTATION: the failure on teardownLog or swallowed.
    expect(t.visible).toEqual(["removal.silent_erase_failed"]);
  });
});

describe("a removal erase refused because a teardown is already running", () => {
  it("is not a failure: nothing in a release build, a development line, no retry owed", async () => {
    const t = setup();
    t.eraseRefusedBusy();
    t.refusedWith(403, "DEVICE_REVOKED");

    await t.manager.requestRefresh().catch(() => undefined);
    await t.flush();

    // MUTATION: every rejection logged as a failed erase — a timer refresh that
    // met the refusal just before a plain logout raised its gate reports a
    // failure although that logout escalates and erases.
    expect(t.visible).toEqual([]);
    expect(t.devOnly).toContain("jwt.device_revoked_deferred_to_running_teardown");
  });
});
