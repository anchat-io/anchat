/**
 * The history key refused in the moment the Android Keystore lags the phone's unlock.
 *
 * The key is a Keystore key usable only while the device is unlocked. The keyguard lets go
 * before the Keystore counts the device unlocked, and the app's foreground or the unlock event
 * can land in between: the read was refused "User not authenticated" with the keyguard already
 * saying unlocked, so it was not HISTORY_LOCKED but `atrest.history_key_unavailable`, and no
 * trigger asked again. The vault stayed closed, so the session parked `locked`, the media stayed
 * locked, and the bootstrap and the maintenance failed, until the NEXT lock and unlock.
 *
 * Now that refusal is its own code (HISTORY_UNLOCK_PENDING), a wait like the lock's, and the
 * vault registry asks again shortly until the Keystore catches up; the vault's opening is the one
 * signal everything that waits for the unlock hears. The real vault, the real registry wiring,
 * the real native mapping over the device-key stub, the real session controller.
 */
import { randomBytes } from "node:crypto";
import * as deviceKey from "anchat-device-key";

jest.mock("@/state/stores/authStore", () => ({
  authStore: {
    getState: () => ({ status: "authenticated", rootId: "root-s" }),
    getIsLoggingOut: () => false,
    clearSession: jest.fn(async () => undefined),
  },
}));
jest.mock("@/data/crypto/mnemonic/SeedStorage", () => ({
  SeedStorage: { hasSeed: async () => true },
}));
// The wallet password opens under the wallet's history key: read through the real native
// mapping, a held-back key is the keychain's lock error, as `walletHistoryKey` makes it.
jest.mock("@/features/auth/services/WalletAuthService", () => ({
  readInternalPassword: async () => {
    const { nativeHistoryKeySource } = jest.requireActual(
      "@/infrastructure/keychain/historyKeyNative",
    );
    const { HistoryLockedError } = jest.requireActual("@/data/crypto/v2/historyVault");
    const { KeychainLockedError } = jest.requireActual("@/shared/keychain/keychainLock");
    try {
      await nativeHistoryKeySource.read("wallet");
    } catch (err) {
      if (err instanceof HistoryLockedError) throw new KeychainLockedError(err);
      throw err;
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
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { logger } from "@/infrastructure/logger";
import { nativeHistoryKeySource } from "@/infrastructure/keychain/historyKeyNative";
import {
  HistoryLockedError,
  HistoryVault,
  forgetHistoryVault,
  mintInboxKey,
  registerHistoryVault,
} from "@/data/crypto/v2/historyVault";
import { onHistoryVaultUnlocked } from "@/data/crypto/v2/historyUnlockSignal";
import { wireHistoryVault } from "@/infrastructure/db/historyDrain";
import { clearReopenWork } from "@/infrastructure/db/historyReopenWork";
import {
  UNLOCK_SETTLE_SLOW_MS,
  UNLOCK_SETTLE_WAITS_MS,
  historyKeyHeldBack,
  onHistoryKeyHeldBackChanged,
  stopHistoryKeySettle,
} from "@/infrastructure/keychain/historyKeySettle";
import { unlockRegisteredVaults } from "@/infrastructure/db/historyDrain";
import { AppState } from "react-native";
import { sessionRecoveryController } from "@/infrastructure/auth/SessionRecoveryController";

const stub = deviceKey as unknown as {
  __historyCalls: () => { reads: number; probes: number };
  __setLocked: (locked: boolean) => void;
  __setUnlockPending: (pending: boolean) => void;
  __resetHistory: () => void;
};

/** The timers of the asks: every timer but the opening's own work (`historyReopenWork.ts`). */
const asksPending = () => jest.getTimerCount();
const flush = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

const unwires: Array<() => void> = [];

/** A vault of `rootId` over the native mapping, its key in the stub, registered and wired. */
async function wiredVault(rootId: string): Promise<HistoryVault> {
  const key = new Uint8Array(randomBytes(32));
  await deviceKey.historyKeyStore(rootId, key);
  const inbox = mintInboxKey(key);
  const vault = new HistoryVault(
    rootId,
    inbox.publicKey,
    inbox.secretSealed,
    nativeHistoryKeySource,
  );
  registerHistoryVault(vault);
  unwires.push(
    wireHistoryVault(vault, {
      holdMediaKey: () => undefined,
      mediaLocked: () => undefined,
      drain: async () => ({ outcome: "drained", values: 0, batches: 0, refused: 0 }),
      keyRefused: () => undefined,
    }),
  );
  return vault;
}

/** The phone locks, then unlocks while the Keystore still refuses. */
async function unlockWithKeystoreLagging(): Promise<void> {
  stub.__setLocked(true);
  stub.__setUnlockPending(true);
  stub.__setLocked(false);
  await flush();
}

beforeAll(async () => {
  // The session's 10 s unlock bound must not hold the run open.
  jest.useFakeTimers({ doNotFake: ["nextTick", "queueMicrotask", "setImmediate"] });
  sessionRecoveryController.setWalletRefs(
    async () => undefined,
    () => false,
    () => undefined,
  );
  sessionRecoveryController.start();
});

afterAll(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
});

beforeEach(async () => {
  stub.__resetHistory();
  await deviceKey.historyKeyStore("wallet", randomBytes(32));
  jest.mocked(logger.info).mockClear();
  jest.mocked(logger.warn).mockClear();
  jest.mocked(logger.error).mockClear();
});

afterEach(() => {
  while (unwires.length > 0) unwires.pop()!();
  stopHistoryKeySettle();
  (AppState as { currentState: string }).currentState = "active";
  for (const root of ["root-a", "root-b", "root-c", "root-s"]) forgetHistoryVault(root);
  clearReopenWork();
  jest.clearAllTimers();
});

describe("the native refusal while the Keystore lags the unlock", () => {
  it("is the lock's wait, marked pending — never `atrest.history_key_unavailable`", async () => {
    stub.__setUnlockPending(true);
    const refused = await nativeHistoryKeySource.read("wallet").catch(err => err);
    // MUTATION: HISTORY_UNLOCK_PENDING left to the default — a HistoryKeyError no unlock retries.
    expect(refused).toBeInstanceOf(HistoryLockedError);
    expect((refused as HistoryLockedError).pending).toBe(true);
    stub.__setLocked(true);
    const locked = await nativeHistoryKeySource.read("wallet").catch(err => err);
    expect(locked).toBeInstanceOf(HistoryLockedError);
    expect((locked as HistoryLockedError).pending).toBe(false);
  });
});

describe("a vault refused before the Keystore counts the unlock is asked again, and opens", () => {
  it("the unlock event lands first: refused pending, asked again, open, the signal heard once", async () => {
    const vault = await wiredVault("root-a");
    const heard: string[] = [];
    const off = onHistoryVaultUnlocked(root => heard.push(root));
    await unlockWithKeystoreLagging();
    expect(vault.isOpen()).toBe(false);
    expect(logger.info).toHaveBeenCalledWith("atrest.vault_unlock", {
      trigger: "device_unlocked",
      outcome: "pending",
    });

    // The Keystore catches up; no lock, no unlock, no foreground happens again.
    stub.__setUnlockPending(false);
    jest.advanceTimersByTime(UNLOCK_SETTLE_WAITS_MS[0]);
    await flush();
    // MUTATION: no ask after a pending answer — the vault stays closed until the next unlock.
    expect(vault.isOpen()).toBe(true);
    expect(heard).toEqual(["root-a"]);
    expect(logger.error).not.toHaveBeenCalled();
    off();
  });

  it("asks on the waits while it stays pending; the vault is asked once the key is readable", async () => {
    const vault = await wiredVault("root-b");
    await unlockWithKeystoreLagging();
    jest.advanceTimersByTime(UNLOCK_SETTLE_WAITS_MS[0]);
    await flush();
    jest.advanceTimersByTime(UNLOCK_SETTLE_WAITS_MS[1]);
    await flush();
    expect(vault.isOpen()).toBe(false);
    stub.__setUnlockPending(false);
    jest.advanceTimersByTime(UNLOCK_SETTLE_WAITS_MS[2]);
    await flush();
    expect(vault.isOpen()).toBe(true);
    const asks = jest
      .mocked(logger.info)
      .mock.calls.filter(([event]) => event === "atrest.vault_unlock");
    expect(asks.map(([, f]) => (f as { trigger: string }).trigger)).toEqual([
      "device_unlocked",
      "unlock_settling",
    ]);
  });

  it("past the waits: an ERROR once, then a slow repeat in the foreground that opens it", async () => {
    const vault = await wiredVault("root-c");
    await unlockWithKeystoreLagging();
    for (const waitMs of UNLOCK_SETTLE_WAITS_MS) {
      jest.advanceTimersByTime(waitMs);
      await flush();
    }
    expect(vault.isOpen()).toBe(false);
    // MUTATION: said as a warning — a vault that stays closed is a failure the person sees.
    const said = jest
      .mocked(logger.error)
      .mock.calls.filter(([event]) => event === "atrest.vault_unlock_still_pending");
    expect(said).toHaveLength(1);
    // MUTATION: nothing after the give-up — a person who stays in the app waits for a trigger.
    expect(asksPending()).toBe(1);
    jest.advanceTimersByTime(UNLOCK_SETTLE_SLOW_MS);
    await flush();
    expect(vault.isOpen()).toBe(false);
    expect(asksPending()).toBe(1);
    stub.__setUnlockPending(false);
    jest.advanceTimersByTime(UNLOCK_SETTLE_SLOW_MS);
    await flush();
    expect(vault.isOpen()).toBe(true);
    expect(asksPending()).toBe(0);
    // Said once, however many slow asks.
    expect(
      jest
        .mocked(logger.error)
        .mock.calls.filter(([event]) => event === "atrest.vault_unlock_still_pending"),
    ).toHaveLength(1);
  });

  it("the slow repeat is bounded by the foreground", async () => {
    const vault = await wiredVault("root-c");
    await unlockWithKeystoreLagging();
    for (const waitMs of UNLOCK_SETTLE_WAITS_MS) {
      jest.advanceTimersByTime(waitMs);
      await flush();
    }
    expect(asksPending()).toBe(1);
    (AppState as { currentState: string }).currentState = "background";
    jest.advanceTimersByTime(UNLOCK_SETTLE_SLOW_MS);
    await flush();
    // MUTATION: the foreground not asked — a background app reads its Keystore every 30 s.
    expect(asksPending()).toBe(0);
    expect(vault.isOpen()).toBe(false);
  });

  it("the device locking again stops the asks", async () => {
    const vault = await wiredVault("root-c");
    await unlockWithKeystoreLagging();
    expect(asksPending()).toBe(1);
    stub.__setUnlockPending(false);
    stub.__setLocked(true);
    // MUTATION: the lock leaves the timer — a locked phone reads its Keystore on a schedule.
    expect(asksPending()).toBe(0);
    expect(vault.isOpen()).toBe(false);
  });

  it("the last stack going stops the asks, the slow repeat included", async () => {
    await wiredVault("root-c");
    await unlockWithKeystoreLagging();
    for (const waitMs of UNLOCK_SETTLE_WAITS_MS) {
      jest.advanceTimersByTime(waitMs);
      await flush();
    }
    expect(asksPending()).toBe(1);
    while (unwires.length > 0) unwires.pop()!();
    expect(asksPending()).toBe(0);
  });
});

describe("held back past the waits is a state of its own", () => {
  async function pastTheWaits(): Promise<void> {
    for (const waitMs of UNLOCK_SETTLE_WAITS_MS) {
      jest.advanceTimersByTime(waitMs);
      await flush();
    }
  }

  it("eight pending answers: exposed, heard once, one probe per ask", async () => {
    await wiredVault("root-a");
    await wiredVault("root-b");
    const heard: boolean[] = [];
    const off = onHistoryKeyHeldBackChanged(b => heard.push(b));
    await unlockWithKeystoreLagging();
    const probes = stub.__historyCalls().probes;
    expect(historyKeyHeldBack()).toBe(false);
    await pastTheWaits();
    // MUTATION: not exposed — the screens can only say "locked" of an unlocked phone.
    expect(historyKeyHeldBack()).toBe(true);
    expect(heard).toEqual([true]);
    // MUTATION: every root probed at each ask — two vaults, twice the Keystore operations.
    expect(stub.__historyCalls().probes - probes).toBe(UNLOCK_SETTLE_WAITS_MS.length);
    off();
  });

  it("a trigger asks again from the first wait, the state standing until an answer", async () => {
    const vault = await wiredVault("root-c");
    await unlockWithKeystoreLagging();
    await pastTheWaits();
    expect(historyKeyHeldBack()).toBe(true);
    const probes = stub.__historyCalls().probes;
    // The app lock released, the app's return: a trigger.
    unlockRegisteredVaults("app_lock_unlocked");
    await flush();
    expect(historyKeyHeldBack()).toBe(true);
    // MUTATION: no re-ask on a trigger — the slow repeat's 30 s instead of the shortest wait.
    jest.advanceTimersByTime(UNLOCK_SETTLE_WAITS_MS[0]);
    await flush();
    expect(stub.__historyCalls().probes).toBe(probes + 1);
    stub.__setUnlockPending(false);
    jest.advanceTimersByTime(UNLOCK_SETTLE_WAITS_MS[1]);
    await flush();
    expect(vault.isOpen()).toBe(true);
    expect(historyKeyHeldBack()).toBe(false);
  });

  it("the device locking ends it", async () => {
    await wiredVault("root-c");
    await unlockWithKeystoreLagging();
    await pastTheWaits();
    expect(historyKeyHeldBack()).toBe(true);
    stub.__setLocked(true);
    expect(historyKeyHeldBack()).toBe(false);
  });
});

describe("the session parked by the lag reaches live with no second lock and unlock", () => {
  it("with a stack up: parked `locked` by the refused read; live once the Keystore catches up", async () => {
    const vault = await wiredVault("root-s");
    await unlockWithKeystoreLagging();
    // The app's foreground in the same moment: the session's read meets the lag too.
    await sessionRecoveryController.recover();
    expect(sessionRecoveryController.getState()).toBe("locked");
    expect(logger.warn).not.toHaveBeenCalledWith(
      "session.recovery.unlock_failed",
      expect.anything(),
    );

    stub.__setUnlockPending(false);
    jest.advanceTimersByTime(UNLOCK_SETTLE_WAITS_MS[0]);
    await flush();
    expect(vault.isOpen()).toBe(true);
    // MUTATION: the pending answer not asked again — no vault opening, no signal, and the session
    // stays `locked` until the phone is locked and unlocked once more.
    expect(sessionRecoveryController.getState()).toBe("live");
  });

  it("a cold start right after the unlock, no stack up: the wallet's own read is asked again", async () => {
    // No vault is registered: the session's read of the wallet's history key is the only one.
    stub.__setUnlockPending(true);
    await sessionRecoveryController.recover();
    expect(sessionRecoveryController.getState()).toBe("locked");
    const heard: string[] = [];
    const off = onHistoryVaultUnlocked(root => heard.push(root));

    stub.__setUnlockPending(false);
    jest.advanceTimersByTime(UNLOCK_SETTLE_WAITS_MS[0]);
    await flush();
    // MUTATION: only registered vaults asked again — with no stack, nothing produces the signal.
    expect(heard).toEqual(["wallet"]);
    expect(sessionRecoveryController.getState()).toBe("live");
    off();
  });
});
