/**
 * An iPhone cold start sometimes never got a session: the wallet was
 * unlocked on the sign-in screen, the first refresh found it "not available",
 * and every refresh after that said the same for minutes.
 *
 * What the code did, in the order the log showed it:
 *
 *  1. The manager kept a COPY of three React hook values and read the copy at
 *     tier 2. A locked wallet has no active account, so the check "account or
 *     signer missing" caught it first, threw "wallet not available", and never
 *     reached the branch that asks SessionRecoveryController to unlock it.
 *  2. The state it left, `wallet_locked`, was turned into `expired_wait` one
 *     tick later by the post-refresh evaluate (no JWT on a cold start), so the
 *     memory that a refresh was waiting for the wallet was gone.
 *  3. The wallet becoming ready afterwards re-evaluated and re-fired nothing.
 *
 * These run the REAL JwtSessionManager and the REAL authStore against a
 * scripted wallet that can be locked, unlocked and given an account in any
 * order — including the order the device showed.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SDKError } from "@orama-network/orama";

const ROOT = "root-a";
const USER = "user-a";
const WALLET = "SoLWalletAddress111";

type Listener = () => void;

/**
 * The SDK wallet as the manager sees it, built the way the SDK builds it: a
 * CLASS whose methods read `this` (the real signMessage starts with
 * `this.ensureUnlocked()`). A wallet of closures hid the bare
 * `wallet.signMessage` that threw a TypeError on every device.
 */
class FakeSdkWallet {
  unlocked: boolean;
  hasAccount: boolean;
  address = WALLET;
  readonly signedBy: string[] = [];
  private readonly listeners = new Set<Listener>();

  constructor(initial: { unlocked: boolean; account: boolean }) {
    this.unlocked = initial.unlocked;
    this.hasAccount = initial.account;
  }

  private ensureUnlocked(): void {
    if (!this.unlocked)
      throw Object.assign(new Error("Wallet is locked"), { code: "WALLET_LOCKED" });
  }

  getState() {
    return { isUnlocked: this.unlocked };
  }

  getActiveAccount() {
    return this.unlocked && this.hasAccount
      ? { id: "acct", addresses: { solana: this.address } }
      : undefined;
  }

  async signMessage(input: { accountId?: string }) {
    this.ensureUnlocked();
    this.signedBy.push(input.accountId ?? "");
    return { signature: "sig", address: this.address };
  }

  onStateChange(l: Listener) {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  emit(): void {
    this.listeners.forEach(l => l());
  }

  listenerCount(): number {
    return this.listeners.size;
  }
}

function makeWallet(initial: { unlocked: boolean; account: boolean }) {
  const wallet = new FakeSdkWallet(initial);
  return {
    wallet,
    listenerCount: () => wallet.listenerCount(),
    /** The wallet changes AND tells its listeners, as the SDK's setState does. */
    set(next: { unlocked?: boolean; account?: boolean; address?: string }) {
      this.setSilently(next);
      wallet.emit();
    },
    /** The wallet changes and says nothing: a copy of it would now be wrong. */
    setSilently(next: { unlocked?: boolean; account?: boolean; address?: string }) {
      if (next.unlocked !== undefined) wallet.unlocked = next.unlocked;
      if (next.account !== undefined) wallet.hasAccount = next.account;
      if (next.address !== undefined) wallet.address = next.address;
    },
  };
}

/** A JWT the manager can read the claims of (no signature is checked). */
function jwtFor(sub: string, expInSeconds = 3600): string {
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${enc({ alg: "none" })}.${enc({ sub, exp: Math.floor(Date.now() / 1000) + expInSeconds })}.x`;
}

function setup(opts: { refreshToken?: boolean } = {}) {
  const warned: Array<{ msg: string; fields: unknown }> = [];
  const siweCalls: Array<{ accountId?: string; address: string; chain: string }> = [];
  let siewImpl: () => Promise<void> = async () => undefined;
  let hasRefreshToken = opts.refreshToken ?? false;
  const refreshCalls: string[] = [];
  const verifies: string[] = [];
  let slot: string | null = ROOT;
  let vanishing = false;
  let resident: string | null = null;

  jest.doMock("@/infrastructure/logger", () => ({
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: (msg: string, fields: unknown) => void warned.push({ msg, fields }),
      error: () => undefined,
    },
  }));
  jest.doMock("@/infrastructure/logger/teardownLog", () => ({
    teardownLog: { debug: () => 0, info: () => 0, warn: () => 0, error: () => 0 },
  }));
  jest.doMock("@/shared/vanishInProgress", () => ({ isVanishInProgress: () => vanishing }));
  jest.doMock("@/infrastructure/sync/connection", () => ({
    getConnectionLayer: () => ({
      on: () => undefined,
      isInitialized: () => true,
      getJwt: () => resident,
      getClient: () => ({ auth: {} }),
      hasRefreshToken: async () => hasRefreshToken,
      getSessionAccount: () => slot,
    }),
  }));
  jest.doMock("@/infrastructure/sync/connection/ConnectionLayer", () => ({
    setSessionRenewer: () => undefined,
  }));
  jest.doMock("@/features/auth/services/WalletAuthService", () => ({
    // Signs through the function it is handed, as the real one does, so what
    // the manager passes as `signMessage` is actually called.
    siweReauth: async (p: {
      signMessage: (i: object) => Promise<unknown>;
      accountId?: string;
      address: string;
      chain: string;
    }) => {
      siweCalls.push({ accountId: p.accountId, address: p.address, chain: p.chain });
      await p.signMessage({ message: "m", chain: p.chain, password: "p", accountId: p.accountId });
      // Past this line the real siweReauth sends the signature to the gateway.
      verifies.push(p.address);
      return siewImpl();
    },
  }));
  // Tier 1 is refused with a verdict, so tier 2 runs when tier 1 is asked at all.
  jest.doMock("@/infrastructure/auth/deviceSessionKey", () => ({
    refreshWithDeviceKey: async () => {
      refreshCalls.push("tier1");
      throw SDKError.fromResponse(401, { error: "refused", code: "AUTH_REFRESH_INVALID" });
    },
  }));
  jest.doMock("@/infrastructure/auth/deviceAttestation", () => ({
    attestSession: async () => undefined,
    refreshAssertionFor: () => undefined,
  }));
  jest.doMock("@/features/auth/appLock/appLockDestruct", () => ({
    eraseAfterRemoval: async () => undefined,
  }));

  let manager!: import("@/infrastructure/auth/JwtSessionManager").JwtSessionManager;
  let store!: typeof import("@/state/stores/authStore");
  jest.isolateModules(() => {
    store = require("@/state/stores/authStore");
    const { JwtSessionManager } = require("@/infrastructure/auth/JwtSessionManager");
    manager = new JwtSessionManager();
  });
  const signIn = () =>
    store.authStore.setState({
      status: "authenticated",
      userId: USER,
      rootId: ROOT,
      walletAddress: WALLET,
      chainType: "solana",
    });
  const needsUnlock = jest.fn();
  manager.on("wallet_needs_unlock", needsUnlock);

  return {
    manager,
    store,
    signIn,
    needsUnlock,
    warned,
    siweCalls,
    refreshCalls,
    verifies,
    holdsRefreshToken: (v: boolean) => (hasRefreshToken = v),
    /** The SDK storage's session slot: setSessionAccount(B) during a switch. */
    sessionSlot: (v: string | null) => (slot = v),
    vanish: (v: boolean) => (vanishing = v),
    residentJwt: (v: string | null) => (resident = v),
    siweFails: (err: unknown) => (siewImpl = async () => Promise.reject(err)),
    flush: async () => {
      for (let i = 0; i < 6; i++) await new Promise<void>(r => setImmediate(r));
    },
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

describe("a refresh that could not sign for want of the wallet runs when the wallet can", () => {
  it("a LOCKED wallet asks for the unlock, keeps wallet_locked, and the unlock runs the refresh", async () => {
    const t = setup();
    const w = makeWallet({ unlocked: false, account: false });
    t.manager.attachWallet(w.wallet);
    t.signIn();

    await expect(t.manager.requestRefresh()).rejects.toMatchObject({ code: "WALLET_LOCKED" });
    await t.flush();

    // MUTATION: the "account missing" check back above the locked check — the
    // locked wallet throws a generic error, and nothing is asked to unlock it.
    expect(t.needsUnlock).toHaveBeenCalledTimes(1);
    // MUTATION: the post-refresh evaluate turning wallet_locked into
    // expired_wait again — the owed refresh is forgotten within the same tick.
    expect(t.manager.getState()).toBe("wallet_locked");
    expect(t.manager.getDiagnostics().refreshBlockedOnWallet).toBe("locked");
    expect(t.siweCalls).toEqual([]);

    // The recovery unlocks the wallet: the wallet says so, the refresh runs.
    w.set({ unlocked: true, account: true });
    await t.flush();

    // MUTATION: onWalletChanged not running the owed refresh.
    expect(t.siweCalls).toEqual([{ accountId: "acct", address: WALLET, chain: "solana" }]);
    expect(t.manager.getDiagnostics().refreshBlockedOnWallet).toBeNull();
    expect(t.manager.getDiagnostics().lastRefreshSuccess).toBe(true);
  });

  it("the order the device showed: the wallet reaches the manager AFTER the refresh already failed", async () => {
    const t = setup();
    t.signIn();

    // No wallet has been handed over yet: the first refresh cannot sign.
    await expect(t.manager.requestRefresh()).rejects.toThrow(/has not been handed the wallet/);
    await t.flush();
    expect(t.manager.getState()).toBe("wallet_locked");
    expect(t.manager.getDiagnostics().refreshBlockedOnWallet).toBe("not_attached");
    // Not the locked wallet's signal: nobody should be asked to unlock a wallet
    // the manager has simply not been given.
    expect(t.needsUnlock).not.toHaveBeenCalled();

    const w = makeWallet({ unlocked: true, account: true });
    t.manager.attachWallet(w.wallet);
    await t.flush();

    expect(t.siweCalls).toHaveLength(1);
    expect(t.manager.getDiagnostics().refreshBlockedOnWallet).toBeNull();
  });

  it("an unlocked wallet with no account is its own fact: named, not forced, and re-run when an account arrives", async () => {
    const t = setup();
    const w = makeWallet({ unlocked: true, account: false });
    t.manager.attachWallet(w.wallet);
    t.signIn();

    await expect(t.manager.requestRefresh()).rejects.toThrow(/unlocked but has no active account/);
    await t.flush();

    expect(t.manager.getDiagnostics().refreshBlockedOnWallet).toBe("no_account");
    expect(t.needsUnlock).not.toHaveBeenCalled();
    const blocked = t.warned.find(w2 => w2.msg === "jwt.tier2_blocked_on_wallet");
    expect(blocked?.fields).toMatchObject({ fact: "no_account" });

    w.set({ account: true });
    await t.flush();
    expect(t.siweCalls).toHaveLength(1);
  });

  it("the three facts are told apart in the diagnostics and in the log", async () => {
    const seen: Array<[string | null, unknown]> = [];
    for (const [initial, fact] of [
      [null, "not_attached"],
      [{ unlocked: false, account: false }, "locked"],
      [{ unlocked: true, account: false }, "no_account"],
    ] as const) {
      const t = setup();
      if (initial) t.manager.attachWallet(makeWallet(initial).wallet);
      t.signIn();
      await t.manager.requestRefresh().catch(() => undefined);
      await t.flush();
      seen.push([
        t.manager.getDiagnostics().refreshBlockedOnWallet,
        t.warned.find(x => x.msg === "jwt.tier2_blocked_on_wallet")?.fields,
      ]);
      expect(t.manager.getDiagnostics().walletFact).toBe(fact);
      jest.resetModules();
    }
    expect(seen.map(s => s[0])).toEqual(["not_attached", "locked", "no_account"]);
  });
});

describe("nothing is owed, nothing runs (no timer, no polling, no loop)", () => {
  it("a wallet that becomes ready when no refresh is owed runs no refresh", async () => {
    const t = setup();
    const w = makeWallet({ unlocked: false, account: false });
    t.manager.attachWallet(w.wallet);
    t.signIn();

    w.set({ unlocked: true, account: true });
    await t.flush();

    expect(t.siweCalls).toEqual([]);
    expect(t.refreshCalls).toEqual([]);
  });

  it("an owed refresh that is blocked again waits for the NEXT wallet change, not for time", async () => {
    const t = setup();
    const w = makeWallet({ unlocked: false, account: false });
    t.manager.attachWallet(w.wallet);
    t.signIn();
    await t.manager.requestRefresh().catch(() => undefined);
    expect(t.needsUnlock).toHaveBeenCalledTimes(1);

    // The wallet reports unlocked, but its signing layer is locked: the SDK
    // refuses the signature (it locks on its own when iOS backgrounds the app).
    t.siweFails(Object.assign(new Error("Wallet is locked"), { code: "WALLET_LOCKED" }));
    w.set({ unlocked: true, account: true });
    await t.flush();
    expect(t.siweCalls).toHaveLength(1);
    expect(t.needsUnlock).toHaveBeenCalledTimes(2);
    expect(t.manager.getDiagnostics().refreshBlockedOnWallet).toBe("locked");

    // Time passes: nothing runs.
    await t.flush();
    await t.flush();
    expect(t.siweCalls).toHaveLength(1);

    // The recovery's unlock is the next wallet change: it runs once more.
    w.set({ unlocked: true, account: true });
    await t.flush();
    expect(t.siweCalls).toHaveLength(2);
  });

  it("signing out forgets what was owed: a wallet that is ready afterwards runs nothing", async () => {
    const t = setup();
    const w = makeWallet({ unlocked: false, account: false });
    t.manager.attachWallet(w.wallet);
    t.signIn();
    await t.manager.requestRefresh().catch(() => undefined);
    expect(t.manager.getDiagnostics().refreshBlockedOnWallet).toBe("locked");

    await t.store.authStore.clearSession();
    expect(t.manager.getDiagnostics().refreshBlockedOnWallet).toBeNull();

    w.set({ unlocked: true, account: true });
    await t.flush();
    expect(t.siweCalls).toEqual([]);
  });

  it("detaching the wallet stops listening to it", () => {
    const t = setup();
    const w = makeWallet({ unlocked: true, account: true });
    const detach = t.manager.attachWallet(w.wallet);
    expect(w.listenerCount()).toBe(1);
    detach();
    expect(w.listenerCount()).toBe(0);
    expect(t.manager.getDiagnostics().walletFact).toBe("not_attached");
  });
});

describe("the wallet is read where it is used, never from a copy", () => {
  it("a wallet that locked without saying so is seen locked at tier 2", async () => {
    const t = setup();
    const w = makeWallet({ unlocked: true, account: true });
    t.manager.attachWallet(w.wallet);
    t.signIn();

    // No event: a copy made when the wallet last spoke would still say ready.
    w.setSilently({ unlocked: false });
    await expect(t.manager.requestRefresh()).rejects.toMatchObject({ code: "WALLET_LOCKED" });

    // MUTATION: a remembered `ready` — tier 2 signs with a locked wallet.
    expect(t.siweCalls).toEqual([]);
    expect(t.needsUnlock).toHaveBeenCalledTimes(1);
  });

  it("JwtRefreshAdapter hands over the wallet once and copies no hook values", () => {
    const src = readFileSync(
      join(__dirname, "..", "..", "src/features/auth/components/JwtRefreshAdapter.tsx"),
      "utf8",
    );
    expect(src).toContain("attachWallet(wallet)");
    expect(src).not.toContain("setWalletAccess");
    expect(src).not.toMatch(/useAccount|useMessageSigning|useWallet\(/);
  });
});

describe("is asked only when there is a refresh token to spend", () => {
  it("with none stored, tier 1 is not asked and is not counted as a failure", async () => {
    const t = setup({ refreshToken: false });
    t.manager.attachWallet(makeWallet({ unlocked: true, account: true }).wallet);
    t.signIn();

    await t.manager.requestRefresh();

    expect(t.refreshCalls).toEqual([]);
    const d = t.manager.getDiagnostics();
    expect(d.tier1Failures).toBe(0);
    expect(d.lastTier1Error).toBeNull();
    expect(d.lastTier1Skipped).toBe("no_refresh_token");
    expect(t.siweCalls).toHaveLength(1);
    const said = t.warned.find(x => x.msg === "jwt.tier1_skipped_no_refresh_token");
    expect(said?.fields).toEqual({ slot_is_auth_root: true, slot_set: true });
  });

  it("with one stored, tier 1 is asked, and its refusal IS a tier-1 failure", async () => {
    const t = setup({ refreshToken: true });
    t.manager.attachWallet(makeWallet({ unlocked: true, account: true }).wallet);
    t.signIn();

    await t.manager.requestRefresh();

    expect(t.refreshCalls).toEqual(["tier1"]);
    const d = t.manager.getDiagnostics();
    expect(d.tier1Failures).toBe(1);
    expect(d.lastTier1Skipped).toBeNull();
    expect(t.siweCalls).toHaveLength(1);
  });
});

describe("the SDK wallet is a class: signing is a method call", () => {
  it("tier 2 signs through the wallet instance, not a detached function", async () => {
    const t = setup();
    const w = makeWallet({ unlocked: true, account: true });
    t.manager.attachWallet(w.wallet);
    t.signIn();

    await t.manager.requestRefresh();

    // MUTATION: `signMessage: wallet.signMessage` handed over bare — `this` is
    // undefined inside the SDK's signMessage and every tier 2 throws a TypeError.
    expect(w.wallet.signedBy).toEqual(["acct"]);
    expect(t.manager.getDiagnostics().lastRefreshSuccess).toBe(true);
    expect(t.manager.getDiagnostics().tier2Failures).toBe(0);
  });
});

describe("an owed refresh stands down during an account switch", () => {
  it("while the storage slot names another account, neither an owed run nor a request spends B's token with A's address", async () => {
    const t = setup({ refreshToken: true });
    const w = makeWallet({ unlocked: false, account: false });
    t.manager.attachWallet(w.wallet);
    t.signIn();
    await t.manager.requestRefresh().catch(() => undefined);
    expect(t.manager.getDiagnostics().refreshBlockedOnWallet).toBe("locked");
    t.refreshCalls.length = 0;

    // handleAccountTap: setSessionAccount(B) while authStore still names A.
    t.sessionSlot("root-b");
    w.set({ unlocked: true, account: true });
    await t.flush();

    // MUTATION: no slot check in onWalletChanged — the owed run starts here.
    expect(t.refreshCalls).toEqual([]);
    expect(t.siweCalls).toEqual([]);
    expect(t.manager.getDiagnostics().refreshBlockedOnWallet).toBe("locked");
    expect(t.warned.find(x => x.msg === "jwt.owed_refresh_stood_down")?.fields).toMatchObject({
      reason: "session_slot_is_not_the_signed_in_account",
    });

    // A request in the same window (a 401, a WS reconnect) stands down as well.
    await t.manager.requestRefresh();
    // MUTATION: no slot check at the top of runRefresh — tier 1 runs here.
    expect(t.refreshCalls).toEqual([]);
    expect(t.siweCalls).toEqual([]);

    // The switch ends (the slot is the signed-in account again): the next wallet
    // change runs the refresh that was still owed.
    t.sessionSlot(ROOT);
    w.set({ unlocked: true, account: true });
    await t.flush();
    expect(t.siweCalls).toHaveLength(1);
  });
});

describe("an owed refresh never mints a session mid-wipe", () => {
  type T = ReturnType<typeof setup>;
  it.each([
    [
      "a logout, Forget or duress wipe",
      (t: T) => t.store.authStore.setLoggingOut(true),
      "logging_out",
    ],
    ["a vanish", (t: T) => t.vanish(true), "vanish"],
  ])("%s: the owed run stays owed, and runs once the wipe is over", async (_n, begin, reason) => {
    const t = setup();
    const w = makeWallet({ unlocked: false, account: false });
    t.manager.attachWallet(w.wallet);
    t.signIn();
    await t.manager.requestRefresh().catch(() => undefined);

    begin(t);
    w.set({ unlocked: true, account: true });
    await t.flush();

    // MUTATION: no logging-out / vanish stand-down — a session is minted mid-wipe.
    expect(t.siweCalls).toEqual([]);
    expect(t.manager.getDiagnostics().refreshBlockedOnWallet).toBe("locked");
    expect(t.warned.find(x => x.msg === "jwt.owed_refresh_stood_down")?.fields).toMatchObject({
      reason,
    });

    t.store.authStore.setLoggingOut(false);
    t.vanish(false);
    w.set({ unlocked: true, account: true });
    await t.flush();
    expect(t.siweCalls).toHaveLength(1);
  });

  it("a teardown's OWN refresh is an explicit request and still runs (its fresh JWT is what the logout calls need)", async () => {
    const t = setup();
    t.manager.attachWallet(makeWallet({ unlocked: true, account: true }).wallet);
    t.signIn();
    t.store.authStore.setLoggingOut(true);

    await t.manager.requestRefresh();

    expect(t.siweCalls).toHaveLength(1);
    // Begun inside the teardown, it is the teardown's own and reaches the gateway.
    expect(t.verifies).toHaveLength(1);
    t.store.authStore.setLoggingOut(false);
  });
});

describe("wallet_locked never labels a wallet that can sign", () => {
  it("a stale block is cleared by the next refresh that finds the wallet ready", async () => {
    const t = setup();
    const w = makeWallet({ unlocked: false, account: false });
    t.manager.attachWallet(w.wallet);
    t.signIn();
    await t.manager.requestRefresh().catch(() => undefined);
    expect(t.manager.getState()).toBe("wallet_locked");

    // The wallet unlocks and the event is missed: the block is now stale.
    w.setSilently({ unlocked: true, account: true });
    // Any re-evaluation must not call a ready wallet locked.
    t.signIn();
    expect(t.manager.getState()).toBe("expired_wait");

    await t.manager.requestRefresh();
    // MUTATION: no clear once the wallet reads ready — the flag outlives the fact.
    expect(t.manager.getDiagnostics().refreshBlockedOnWallet).toBeNull();
  });

  it("an owed block does not outlive the wallet: a refresh that finds it ready and then fails for another reason owes nothing to the wallet", async () => {
    const t = setup();
    const w = makeWallet({ unlocked: false, account: false });
    t.manager.attachWallet(w.wallet);
    t.signIn();
    await t.manager.requestRefresh().catch(() => undefined);
    expect(t.manager.getDiagnostics().refreshBlockedOnWallet).toBe("locked");

    w.setSilently({ unlocked: true, account: true });
    t.siweFails(new Error("nonce fetch failed"));
    await t.manager.requestRefresh().catch(() => undefined);

    // MUTATION: no clear once tier 2 reads the wallet ready — a stale "locked"
    // stays on a wallet that signed and was refused for another reason.
    expect(t.manager.getDiagnostics().refreshBlockedOnWallet).toBeNull();
    expect(t.manager.getState()).toBe("expired_wait");
  });

  it("a refresh aborted for a resident JWT of another account drops a block on a ready wallet, and keeps one on a locked wallet", async () => {
    const t = setup();
    const w = makeWallet({ unlocked: false, account: false });
    t.manager.attachWallet(w.wallet);
    t.signIn();
    await t.manager.requestRefresh().catch(() => undefined);
    t.residentJwt(jwtFor("SomeoneElse"));

    await t.manager.requestRefresh();
    // Still locked: still owed.
    expect(t.manager.getDiagnostics().refreshBlockedOnWallet).toBe("locked");

    w.setSilently({ unlocked: true, account: true });
    await t.manager.requestRefresh();
    // MUTATION: no clear in the sub_mismatch branch.
    expect(t.manager.getDiagnostics().refreshBlockedOnWallet).toBeNull();
    expect(t.siweCalls).toEqual([]);
    // A ready wallet and a valid JWT arm the proactive timer: end it.
    t.manager.dispose();
  });
});

describe("the wrong-account branch keeps the refresh owed", () => {
  it("a wallet whose active account is not the signed-in one is owed a run at the end of the switch", async () => {
    const t = setup();
    const w = makeWallet({ unlocked: true, account: true });
    w.setSilently({ address: "SomeOtherAddress" });
    t.manager.attachWallet(w.wallet);
    t.signIn();

    await t.manager.requestRefresh();

    expect(t.siweCalls).toEqual([]);
    expect(t.manager.getDiagnostics().refreshBlockedOnWallet).toBe("wrong_account");
    // Nothing about the wallet is locked.
    expect(t.manager.getState()).toBe("expired_wait");
    expect(t.needsUnlock).not.toHaveBeenCalled();

    // The switch ends: the wallet's state changes, the account is the right one.
    w.set({ address: WALLET });
    await t.flush();
    // MUTATION: wrong_account not recorded as owed — a cold start waits for a 401.
    expect(t.siweCalls).toHaveLength(1);
    expect(t.manager.getDiagnostics().refreshBlockedOnWallet).toBeNull();
  });
});

describe("a valid JWT and a wallet that cannot sign yet is its own state", () => {
  it("is wallet_not_ready when nothing is owed, wallet_locked when a refresh is", async () => {
    const t = setup();
    t.residentJwt(jwtFor(WALLET));
    const w = makeWallet({ unlocked: false, account: false });
    t.manager.attachWallet(w.wallet);
    t.signIn();

    expect(t.manager.getState()).toBe("wallet_not_ready");
    expect(t.manager.getDiagnostics().lastTransitionReason).toContain("wallet_locked");

    await t.manager.requestRefresh().catch(() => undefined);
    expect(t.manager.getState()).toBe("wallet_locked");
    t.manager.dispose();
  });
});

describe("a wallet sign that never returns cannot hold a refresh for ever", () => {
  afterEach(() => jest.useRealTimers());

  it("fails the refresh with its own error after the budget, keeps the session, and drops a late signature", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick"] });
    const t = setup();
    const w = makeWallet({ unlocked: true, account: true });
    let answerLate!: (v: { signature: string; address: string }) => void;
    w.wallet.signMessage = () =>
      new Promise(resolve => {
        answerLate = resolve;
      });
    t.manager.attachWallet(w.wallet);
    t.signIn();
    const refreshed = jest.fn();
    t.manager.on("refresh_succeeded", refreshed);

    const settled = t.manager.requestRefresh().then(
      () => "resolved",
      (e: Error) => e.message,
    );
    await t.flush();
    // Not yet: the budget has not run out.
    jest.advanceTimersByTime(14_999);
    await t.flush();
    expect(t.manager.getDiagnostics().tier2Failures).toBe(0);

    jest.advanceTimersByTime(1);
    // MUTATION: signWithinBudget removed — the refresh never settles.
    expect(await settled).toBe("JWT refresh: the wallet did not sign within 15000ms");

    const d = t.manager.getDiagnostics();
    expect(d.tier2Failures).toBe(1);
    expect(d.lastRefreshSuccess).toBe(false);
    // An error of its own: not a locked wallet, not a missing signature, not a
    // verdict — the session is kept and nobody is asked to unlock anything.
    expect(t.store.authStore.getState().status).toBe("authenticated");
    expect(t.needsUnlock).not.toHaveBeenCalled();

    // The wallet answers after the refresh gave up: the answer goes nowhere.
    answerLate({ signature: "late", address: WALLET });
    await t.flush();
    expect(refreshed).not.toHaveBeenCalled();
    expect(t.manager.getDiagnostics().lastRefreshSuccess).toBe(false);
    expect(t.siweCalls).toHaveLength(1);
  });
});

describe("a signature is dropped, not sent, when the account is gone by the time it arrives", () => {
  type T = ReturnType<typeof setup>;
  it.each([
    ["a logout or wipe", (t: T) => t.store.authStore.setLoggingOut(true), "teardown_started"],
    ["a vanish", (t: T) => t.vanish(true), "teardown_started"],
    ["a sign-out", (t: T) => void t.store.authStore.clearSession(), "account_changed"],
    [
      "an account switch",
      (t: T) => t.sessionSlot("root-b"),
      "session_slot_is_not_the_signed_in_account",
    ],
  ])("%s that begins while the wallet is signing writes no session", async (_n, begin, reason) => {
    const t = setup();
    const w = makeWallet({ unlocked: true, account: true });
    let signed!: (v: { signature: string; address: string }) => void;
    w.wallet.signMessage = () =>
      new Promise(resolve => {
        signed = resolve;
      });
    t.manager.attachWallet(w.wallet);
    t.signIn();

    const refresh = t.manager.requestRefresh();
    await t.flush();
    begin(t);
    signed({ signature: "sig", address: WALLET });
    await refresh;
    await t.flush();

    // MUTATION: no re-check after the sign — the signature reaches the gateway
    // and a session is written after the logout cleared it.
    expect(t.verifies).toEqual([]);
    expect(t.warned.find(x => x.msg === "jwt.refresh_abandoned_before_verify")?.fields).toEqual({
      reason,
    });
    // Not a failure of the wallet or the gateway.
    expect(t.manager.getDiagnostics().tier2Failures).toBe(0);
    expect(t.manager.getDiagnostics().lastRefreshSuccess).toBe(false);
    t.store.authStore.setLoggingOut(false);
  });

  it("a sign that stays valid goes to the gateway", async () => {
    const t = setup();
    t.manager.attachWallet(makeWallet({ unlocked: true, account: true }).wallet);
    t.signIn();
    await t.manager.requestRefresh();
    expect(t.verifies).toEqual([WALLET]);
  });
});

describe("a session slot that was never set is told apart from another account's", () => {
  it("stands down with no_session_slot, for the owed run and for a request", async () => {
    const t = setup();
    const w = makeWallet({ unlocked: false, account: false });
    t.manager.attachWallet(w.wallet);
    t.signIn();
    await t.manager.requestRefresh().catch(() => undefined);

    t.sessionSlot(null);
    w.set({ unlocked: true, account: true });
    await t.flush();
    await t.manager.requestRefresh();

    // MUTATION: one reason for both — the log cannot tell a switch from a slot never set.
    const reasons = t.warned.filter(x => x.msg.endsWith("stood_down")).map(x => x.fields);
    expect(reasons).toEqual([
      { reason: "no_session_slot", owed: "locked" },
      { reason: "no_session_slot" },
    ]);
    expect(t.siweCalls).toEqual([]);
  });
});
