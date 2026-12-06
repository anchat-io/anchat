/**
 * The follow-up to `session-recovery-banner-call`: a call cold-starts the app over the keyguard, the
 * session parks `locked` (the wallet's password is under the history key), and the person
 * unlocks the phone while the call screen is up. The activity shown over the keyguard stays
 * resumed, so there is no AppState edge, and with the App Lock off nothing asked the session
 * again: it stayed locked after the call until Retry. The phone's unlock, heard as a
 * registered history vault opening, is now a third retry signal. The real controller and the
 * real vault registry; the keychain read decides.
 */
import { randomBytes } from "node:crypto";

const mockAppStateHandlers = new Set<(s: string) => void>();
jest.mock("react-native", () => ({
  AppState: {
    addEventListener: (_: string, h: (s: string) => void) => {
      mockAppStateHandlers.add(h);
      return { remove: () => mockAppStateHandlers.delete(h) };
    },
  },
}));
jest.mock("@/state/stores/authStore", () => ({
  authStore: {
    getState: () => ({ status: "authenticated", rootId: "root-a" }),
    getIsLoggingOut: () => false,
    clearSession: jest.fn(async () => undefined),
  },
}));
jest.mock("@/data/crypto/mnemonic/SeedStorage", () => ({
  SeedStorage: { hasSeed: async () => true },
}));
const mockPhone = { locked: true, reads: 0 };
jest.mock("@/features/auth/services/WalletAuthService", () => ({
  readInternalPassword: async () => {
    mockPhone.reads += 1;
    if (mockPhone.locked) {
      const { KeychainLockedError } = jest.requireActual("@/shared/keychain/keychainLock");
      throw new KeychainLockedError();
    }
    return "pwd";
  },
}));
jest.mock("@/infrastructure/sdk/PrefixedWalletStorage", () => ({
  walletStorage: { runExclusive: (fn: () => Promise<unknown>) => fn(), setPrefix: () => undefined },
}));
jest.mock("@/infrastructure/sync/connection/ConnectionLayer", () => ({
  getConnectionLayer: () => ({ setSessionAccount: () => undefined }),
}));
jest.mock("@/infrastructure/auth/JwtSessionManager", () => ({
  getJwtSessionManager: () => ({ on: () => undefined, off: () => undefined }),
}));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
}));

import { sessionRecoveryController } from "@/infrastructure/auth/SessionRecoveryController";
import {
  HistoryVault,
  HistoryLockedError,
  forgetHistoryVault,
  mintInboxKey,
  registerHistoryVault,
  type HistoryKeySource,
} from "@/data/crypto/v2/historyVault";
import { onHistoryVaultUnlocked } from "@/data/crypto/v2/historyUnlockSignal";

/** A vault whose key is readable only while the mock phone is unlocked. */
function phoneVault(rootId: string): HistoryVault {
  const key = new Uint8Array(randomBytes(32));
  const source: HistoryKeySource = {
    read: async () => {
      if (mockPhone.locked) throw new HistoryLockedError("the history key");
      return key.slice();
    },
    store: async () => undefined,
    delete: async () => undefined,
  };
  const inbox = mintInboxKey(key);
  return new HistoryVault(rootId, inbox.publicKey, inbox.secretSealed, source);
}

const flush = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

const unlockFn = jest.fn(async (_pwd: string) => undefined);

/** Park the controller `locked`, as the cold start over the keyguard does. */
async function parkLocked(): Promise<void> {
  mockPhone.locked = true;
  await sessionRecoveryController.recover();
  expect(sessionRecoveryController.getState()).toBe("locked");
}

beforeAll(() => {
  // The unlock's 10 s bound (a pending timer per attempt) must not hold the run open.
  jest.useFakeTimers({ doNotFake: ["nextTick", "queueMicrotask", "setImmediate"] });
  sessionRecoveryController.setWalletRefs(unlockFn, () => false, () => undefined);
  // The controller starts BEFORE any vault exists (the agent mounts before the stack).
  sessionRecoveryController.start();
});

afterAll(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
});

beforeEach(() => {
  mockPhone.reads = 0;
  unlockFn.mockClear();
});

describe("the phone's unlock recovers a parked session, with no AppState edge and no Retry", () => {
  it("a vault created after the controller opens → the session goes live", async () => {
    await parkLocked();
    const vault = phoneVault("root-a");
    registerHistoryVault(vault);
    // MUTATION: no onHistoryVaultUnlocked subscription in start() — stays `locked`.
    mockPhone.locked = false;
    await vault.unlock();
    await flush();
    expect(mockAppStateHandlers.size).toBe(1); // the AppState listener exists and was not fired
    expect(sessionRecoveryController.getState()).toBe("live");
    expect(unlockFn).toHaveBeenCalledWith("pwd");
    forgetHistoryVault("root-a");
  });

  it("the signal only prompts: a vault opening while the keychain still refuses stays `locked`", async () => {
    await parkLocked();
    const vault = phoneVault("root-b");
    registerHistoryVault(vault);
    // The vault's own read succeeds, the session's keychain read is the verdict.
    mockPhone.locked = false;
    const reread = jest.spyOn(
      jest.requireMock("@/features/auth/services/WalletAuthService"),
      "readInternalPassword",
    );
    reread.mockImplementationOnce(async () => {
      const { KeychainLockedError } = jest.requireActual("@/shared/keychain/keychainLock");
      throw new KeychainLockedError();
    });
    await vault.unlock();
    await flush();
    expect(sessionRecoveryController.getState()).toBe("locked");
    expect(unlockFn).not.toHaveBeenCalled();
    reread.mockRestore();
    forgetHistoryVault("root-b");
  });

  it("an edge, once per opening: an open vault asked again fires nothing", async () => {
    await parkLocked();
    let signals = 0;
    const off = onHistoryVaultUnlocked(() => {
      signals += 1;
    });
    const vault = phoneVault("root-c");
    registerHistoryVault(vault);
    mockPhone.locked = false;
    await vault.unlock();
    await flush();
    expect(signals).toBe(1);
    expect(sessionRecoveryController.getState()).toBe("live");
    // MUTATION: the signal fired on every unlock() call — a hot edge for every trigger
    // (each app-active, each device event) that asks an already-open vault.
    await vault.unlock();
    await vault.unlock();
    await flush();
    expect(signals).toBe(1);
    // Locked and unlocked again: a new edge, one more signal.
    vault.lock();
    await vault.unlock();
    expect(signals).toBe(2);
    off();
    forgetHistoryVault("root-c");
  });

  it("an unlock heard while an attempt is in flight asks once more after it settles `locked`", async () => {
    await parkLocked();
    // An attempt that reads the keychain while still locked, held open across the unlock.
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    const svc = jest.requireMock("@/features/auth/services/WalletAuthService");
    const spy = jest.spyOn(svc, "readInternalPassword").mockImplementationOnce(async () => {
      await gate;
      const { KeychainLockedError } = jest.requireActual("@/shared/keychain/keychainLock");
      throw new KeychainLockedError();
    });
    const running = sessionRecoveryController.recover();
    await flush();
    const vault = phoneVault("root-d");
    registerHistoryVault(vault);
    mockPhone.locked = false;
    await vault.unlock();
    release();
    await running;
    await flush();
    // MUTATION: the in-flight race ignored — the unlock is lost and the session stays locked.
    expect(sessionRecoveryController.getState()).toBe("live");
    spy.mockRestore();
    forgetHistoryVault("root-d");
  });
});

describe("the signal belongs to the registry: no dead vault speaks, any live one does", () => {
  it("a forgotten or replaced vault's opening fires nothing; the registered one fires", async () => {
    const heard: string[] = [];
    const off = onHistoryVaultUnlocked(root => heard.push(root));
    mockPhone.locked = false;

    // MUTATION: emit without the registry check — a forgotten vault (a closed stack) speaks.
    const forgotten = phoneVault("root-e");
    registerHistoryVault(forgotten);
    forgetHistoryVault("root-e");
    await forgotten.unlock();

    // Replaced across an account's stack rebuild: only the new vault speaks.
    const old = phoneVault("root-f");
    registerHistoryVault(old);
    const fresh = phoneVault("root-f");
    registerHistoryVault(fresh);
    await old.unlock();
    expect(heard).toEqual([]);
    await fresh.unlock();
    expect(heard).toEqual(["root-f"]);

    off();
    forgetHistoryVault("root-f");
  });
});
