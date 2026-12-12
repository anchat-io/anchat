/**
 * The history key across the phone's lock and unlock, as a matrix: every state transition,
 * every native outcome in every phase, the lock as a hard gate, two accounts, the callers,
 * the counters, the probe, the iOS path and the teardown.
 *
 * The REAL settle loop (`historyKeySettle.ts`), the REAL native mapping
 * (`historyKeyNative.ts`), REAL vaults wired by the REAL vault wiring (`historyDrain.ts`), the
 * REAL session controller and the REAL media-key epoch; the native module is the stub, whose
 * switches say what the OS and the Keystore answer. Fake timers: every wait is advanced by hand.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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
      const key = await nativeHistoryKeySource.read("wallet");
      if (key === null) {
        throw new Error(
          "atrest.history_key_lost: the wallet password is on the device and its history key is not",
        );
      }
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

import { AppState } from "react-native";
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
import {
  UNAVAILABLE_RETRY_MS,
  unlockRegisteredVaults,
  wireHistoryVault,
} from "@/infrastructure/db/historyDrain";
import { clearReopenWork, armedReopenJobs } from "@/infrastructure/db/historyReopenWork";
import {
  UNLOCK_SETTLE_SLOW_MS,
  UNLOCK_SETTLE_WAITS_MS,
  noteHistoryKeyAwaitingUnlock,
  restartHistoryKeySettle,
  stopHistoryKeySettle,
  forgetHistoryKeySettleRoot,
  releaseHistoryKeyAwaitingUnlock,
  historyKeyHeldBackState,
} from "@/infrastructure/keychain/historyKeySettle";
import { sessionRecoveryController } from "@/infrastructure/auth/SessionRecoveryController";
import { mediaKeyHeldEpoch } from "@/shared/plainMedia";

type Code =
  | "HISTORY_LOCKED"
  | "HISTORY_UNLOCK_PENDING"
  | "HISTORY_KEY_LOST"
  | "HISTORY_KEY_INVALID"
  | "HISTORY_KEY_UNAVAILABLE";

const ALL_ROOTS = ["root-a", "root-b", "root-1", "root-2", "root-s", "root-n", "root-p", "wallet"];

const stub = deviceKey as unknown as {
  __setPlatform: (p: "android" | "ios") => void;
  __breakProbeKey: (broken: boolean | "once") => void;
  __probeKey: () => { made: boolean; replaced: number; deleted: number };
  __setLocked: (locked: boolean) => void;
  __setUnlockPending: (pending: boolean) => void;
  __failHistoryProbe: (code: Code | null) => void;
  __failHistoryRead: (code: Code | null) => void;
  __holdHistoryProbes: () => () => void;
  __historyCalls: () => { reads: number; probes: number };
  __historyKeys: () => Map<string, Uint8Array>;
  __resetHistory: () => void;
};

const appState = AppState as unknown as {
  currentState: string;
  addEventListener: (type: string, h: (s: string) => void) => { remove: () => void };
};
const appStateHandlers = new Set<(s: string) => void>();
const realAddEventListener = appState.addEventListener;

/** The timers of the asks: every timer but the opening's own work (`historyReopenWork.ts`). */
const asksPending = () => jest.getTimerCount();
const flush = async () => {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
};
const tick = async (ms: number) => {
  jest.advanceTimersByTime(ms);
  await flush();
};
/** Every short wait, one after another. */
const throughShortWaits = async () => {
  for (const waitMs of UNLOCK_SETTLE_WAITS_MS) await tick(waitMs);
};
const said = (level: "info" | "warn" | "error", event: string) =>
  jest.mocked(logger[level]).mock.calls.filter(([e]) => e === event);

interface Wired {
  vault: HistoryVault;
  keyRefused: jest.Mock;
  held: () => number;
  unwire: () => void;
}
const wired: Wired[] = [];

async function storeKey(rootId: string): Promise<Uint8Array> {
  const key = new Uint8Array(randomBytes(32));
  stub.__historyKeys().set(rootId, Uint8Array.from(key));
  return key;
}

/** A vault of `rootId` over the native mapping, its key in the stub, registered and wired. */
async function wiredVault(rootId: string): Promise<Wired> {
  const key = await storeKey(rootId);
  const inbox = mintInboxKey(key);
  const vault = new HistoryVault(
    rootId,
    inbox.publicKey,
    inbox.secretSealed,
    nativeHistoryKeySource,
  );
  registerHistoryVault(vault);
  const keyRefused = jest.fn();
  let held = 0;
  const unwire = wireHistoryVault(vault, {
    holdMediaKey: () => {
      held += 1;
    },
    mediaLocked: () => undefined,
    drain: async () => ({ outcome: "drained", values: 0, batches: 0, refused: 0 }),
    keyRefused,
  });
  const w = { vault, keyRefused, held: () => held, unwire };
  wired.push(w);
  return w;
}

function unwire(w: Wired): void {
  w.unwire();
  wired.splice(wired.indexOf(w), 1);
}

const lockPhone = () => stub.__setLocked(true);
/** The phone unlocks; `lag`: the Keystore does not count it yet. */
async function unlockPhone(lag: boolean): Promise<void> {
  stub.__setUnlockPending(lag);
  stub.__setLocked(false);
  await flush();
}
const keystoreCatchesUp = () => stub.__setUnlockPending(false);

/** Every signal of the registry, by root. */
function hearSignals(): { roots: string[]; off: () => void } {
  const roots: string[] = [];
  const off = onHistoryVaultUnlocked(root => roots.push(root));
  return { roots, off };
}

beforeAll(() => {
  jest.useFakeTimers({ doNotFake: ["nextTick", "queueMicrotask", "setImmediate"] });
  appState.addEventListener = (_type, h) => {
    appStateHandlers.add(h);
    return { remove: () => appStateHandlers.delete(h) };
  };
  sessionRecoveryController.setWalletRefs(
    async () => undefined,
    () => false,
    () => undefined,
  );
  sessionRecoveryController.start();
});

afterAll(() => {
  appState.addEventListener = realAddEventListener;
  jest.clearAllTimers();
  jest.useRealTimers();
});

beforeEach(async () => {
  stub.__resetHistory();
  appState.currentState = "active";
  await storeKey("wallet");
  for (const level of ["info", "warn", "error"] as const) jest.mocked(logger[level]).mockClear();
});

afterEach(async () => {
  while (wired.length > 0) unwire(wired[0]);
  for (const root of ["root-a", "root-b", "root-1", "root-2", "root-s"]) forgetHistoryVault(root);
  // Every root a spec asked for or held for the unlock is forgotten, its listeners let go.
  for (const root of ALL_ROOTS) forgetHistoryKeySettleRoot(root);
  stopHistoryKeySettle();
  clearReopenWork();
  jest.clearAllTimers();
  await flush();
});

// ─────────────────────────────────────────────────────────────────────────────
describe("1. state transitions", () => {
  it("1.1 locked → unlocked with no lag: the vault opens at the unlock, no asks", async () => {
    const a = await wiredVault("root-a");
    lockPhone();
    expect(a.vault.isOpen()).toBe(false);
    await unlockPhone(false);
    expect(a.vault.isOpen()).toBe(true);
    // The opening owes nothing (`historyReopenWork.ts`), and no ask is pending.
    expect(armedReopenJobs()).toEqual([]);
    expect(asksPending()).toBe(0);
    expect(stub.__historyCalls().probes).toBe(0);
  });

  it("1.2 locked → unlocked with lag (pending, pending, readable): opens on the third ask", async () => {
    const a = await wiredVault("root-a");
    const s = hearSignals();
    lockPhone();
    await unlockPhone(true);
    await tick(UNLOCK_SETTLE_WAITS_MS[0]);
    await tick(UNLOCK_SETTLE_WAITS_MS[1]);
    expect(a.vault.isOpen()).toBe(false);
    keystoreCatchesUp();
    await tick(UNLOCK_SETTLE_WAITS_MS[2]);
    expect(a.vault.isOpen()).toBe(true);
    expect(s.roots).toEqual(["root-a"]);
    expect(stub.__historyCalls().probes).toBe(3);
    expect(asksPending()).toBe(0);
    s.off();
  });

  it("1.3 pending that never settles: no ERROR and nothing held back, then the 30 s repeat", async () => {
    const a = await wiredVault("root-a");
    lockPhone();
    await unlockPhone(true);
    await throughShortWaits();
    // A lag is no state, however long: the count chooses the pace only.
    // MUTATION (the count as the bound): an ERROR and a held-back state after the waits.
    expect(said("error", "atrest.vault_unlock_still_pending")).toHaveLength(0);
    expect(historyKeyHeldBackState()).toBe("no");
    expect(asksPending()).toBe(1);
    const probes = stub.__historyCalls().probes;
    await tick(UNLOCK_SETTLE_SLOW_MS);
    await tick(UNLOCK_SETTLE_SLOW_MS);
    expect(stub.__historyCalls().probes).toBe(probes + 2);
    keystoreCatchesUp();
    await tick(UNLOCK_SETTLE_SLOW_MS);
    expect(a.vault.isOpen()).toBe(true);
    expect(asksPending()).toBe(0);
  });

  it("1.4 pending then the device locks again: the asks stop and nothing opens", async () => {
    const a = await wiredVault("root-a");
    lockPhone();
    await unlockPhone(true);
    expect(asksPending()).toBe(1);
    lockPhone();
    expect(asksPending()).toBe(0);
    keystoreCatchesUp();
    await tick(60_000);
    expect(a.vault.isOpen()).toBe(false);
  });

  it("1.5 pending then background: no 30 s repeat; back to the front: the short asks again", async () => {
    const a = await wiredVault("root-a");
    lockPhone();
    await unlockPhone(true);
    await throughShortWaits();
    appState.currentState = "background";
    const probes = stub.__historyCalls().probes;
    await tick(UNLOCK_SETTLE_SLOW_MS * 3);
    expect(stub.__historyCalls().probes).toBe(probes);
    expect(asksPending()).toBe(0);
    // The front: the vault wiring's own trigger asks, and the short waits start again.
    appState.currentState = "active";
    unlockRegisteredVaults("app_active");
    await flush();
    expect(asksPending()).toBe(1);
    keystoreCatchesUp();
    await tick(UNLOCK_SETTLE_WAITS_MS[0]);
    expect(a.vault.isOpen()).toBe(true);
  });
});

describe("1b. the asks never end in a closed history, and cost one Keystore operation", () => {
  it("1.6 several roots pending: one probe per ask, and its answer opens them all", async () => {
    const a = await wiredVault("root-a");
    await storeKey("root-p");
    await storeKey("root-q");
    const s = hearSignals();
    lockPhone();
    await unlockPhone(true);
    // Two more readers meet the same lag (the picker's avatars).
    await expect(nativeHistoryKeySource.read("root-p")).rejects.toBeInstanceOf(HistoryLockedError);
    await expect(nativeHistoryKeySource.read("root-q")).rejects.toBeInstanceOf(HistoryLockedError);
    const probes = stub.__historyCalls().probes;
    await tick(UNLOCK_SETTLE_WAITS_MS[0]);
    // MUTATION (every root probed at once): three StrongBox operations for one answer.
    expect(stub.__historyCalls().probes).toBe(probes + 1);
    keystoreCatchesUp();
    await tick(UNLOCK_SETTLE_WAITS_MS[1]);
    expect(stub.__historyCalls().probes).toBe(probes + 2);
    expect(a.vault.isOpen()).toBe(true);
    expect([...s.roots].sort()).toEqual(["root-a", "root-p", "root-q"]);
    expect(asksPending()).toBe(0);
    s.off();
  });

  it("1.7 a root with no vault, past the waits and behind: the return to the front asks again", async () => {
    await storeKey("root-p");
    const s = hearSignals();
    lockPhone();
    await unlockPhone(true);
    await expect(nativeHistoryKeySource.read("root-p")).rejects.toBeInstanceOf(HistoryLockedError);
    await throughShortWaits();
    appState.currentState = "background";
    await tick(UNLOCK_SETTLE_SLOW_MS * 2);
    const probes = stub.__historyCalls().probes;
    // Back in front: no vault wiring hears it, the settle itself does.
    // MUTATION: nothing armed behind — the root is never asked again.
    appState.currentState = "active";
    for (const h of [...appStateHandlers]) h("active");
    await flush();
    keystoreCatchesUp();
    await tick(UNLOCK_SETTLE_WAITS_MS[0]);
    expect(stub.__historyCalls().probes).toBe(probes + 1);
    expect(s.roots).toEqual(["root-p"]);
    s.off();
  });

  it("1.8 the app's lock letting go asks again (the gate's own trigger)", () => {
    const gate = readFileSync(join(__dirname, "../../src/providers/BiometricAuthGate.tsx"), "utf8");
    // MUTATION: the app-lock unlock asks nothing — a reload's pending vault waits for a lock.
    expect(gate).toMatch(
      /if \(isUnlocked && !before\) unlockRegisteredVaults\("app_lock_unlocked"\)/,
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("2. every native outcome in every phase", () => {
  const failures: Array<[Code, string]> = [
    ["HISTORY_KEY_LOST", "atrest.history_key_lost"],
    ["HISTORY_KEY_INVALID", "atrest.history_key_unavailable"],
    ["HISTORY_KEY_UNAVAILABLE", "atrest.history_key_unavailable"],
  ];

  describe("at the unlock's own read", () => {
    it("2.1 HISTORY_LOCKED: `locked`, no error, no asks", async () => {
      const a = await wiredVault("root-a");
      lockPhone();
      unlockRegisteredVaults("app_active");
      await flush();
      expect(said("info", "atrest.vault_unlock").at(-1)?.[1]).toEqual({
        trigger: "app_active",
        outcome: "locked",
      });
      expect(logger.error).not.toHaveBeenCalled();
      expect(asksPending()).toBe(0);
      expect(a.vault.isOpen()).toBe(false);
    });

    it("2.2 HISTORY_UNLOCK_PENDING: `pending`, a wait, asked again", async () => {
      const a = await wiredVault("root-a");
      lockPhone();
      await unlockPhone(true);
      expect(said("info", "atrest.vault_unlock").at(-1)?.[1]).toEqual({
        trigger: "device_unlocked",
        outcome: "pending",
      });
      expect(logger.error).not.toHaveBeenCalled();
      expect(asksPending()).toBe(1);
      expect(a.vault.isOpen()).toBe(false);
    });

    it.each(failures)(
      "2.3 %s: an ERROR, never a lock's wait; one the OS did not hand over is asked again a few times",
      async (code, failure) => {
        const a = await wiredVault("root-a");
        lockPhone();
        stub.__failHistoryRead(code);
        await unlockPhone(false);
        const errors = said("error", "atrest.vault_unlock_failed");
        expect(errors).toHaveLength(1);
        expect(errors[0][1]).toMatchObject({ trigger: "device_unlocked", code: failure });
        const lost = code === "HISTORY_KEY_LOST";
        // A key gone: no retry. One the OS did not hand over: the bounded retries.
        expect(asksPending()).toBe(lost ? 0 : 1);
        expect(a.vault.isOpen()).toBe(false);
        // A key gone is the account's refusal; one the OS did not hand over is not.
        expect(a.keyRefused).toHaveBeenCalledTimes(lost ? 1 : 0);
        for (const waitMs of UNAVAILABLE_RETRY_MS) await tick(waitMs);
        await tick(60_000);
        expect(said("error", "atrest.vault_unlock_failed")).toHaveLength(
          lost ? 1 : 1 + UNAVAILABLE_RETRY_MS.length,
        );
        expect(said("error", "atrest.vault_reopen_failed")).toHaveLength(lost ? 0 : 1);
        // Past the retries, asked again every 30 s while the app is in front (a warning each).
        expect(asksPending()).toBe(lost ? 0 : 1);
      },
    );

    it("2.4 readable: open, no error", async () => {
      const a = await wiredVault("root-a");
      lockPhone();
      await unlockPhone(false);
      expect(a.vault.isOpen()).toBe(true);
      expect(logger.error).not.toHaveBeenCalled();
    });
  });

  describe("at a settle probe", () => {
    async function pendingVault() {
      const a = await wiredVault("root-a");
      lockPhone();
      await unlockPhone(true);
      return a;
    }

    it("2.5 HISTORY_UNLOCK_PENDING: kept, asked again", async () => {
      await pendingVault();
      await tick(UNLOCK_SETTLE_WAITS_MS[0]);
      expect(asksPending()).toBe(1);
      expect(logger.error).not.toHaveBeenCalled();
    });

    it("2.6 HISTORY_LOCKED: dropped silently, nothing opens, no error", async () => {
      const a = await pendingVault();
      // The keyguard locks again without its event reaching the app (a missed broadcast).
      keystoreCatchesUp();
      stub.__failHistoryProbe("HISTORY_LOCKED");
      await tick(UNLOCK_SETTLE_WAITS_MS[0]);
      expect(asksPending()).toBe(0);
      expect(a.vault.isOpen()).toBe(false);
      expect(logger.error).not.toHaveBeenCalled();
      expect(said("warn", "atrest.history_key_settle_answered")).toEqual([]);
    });

    it.each(failures)(
      "2.7 %s: the vault is told, reads, and says the real ERROR exactly once",
      async (code, failure) => {
        const a = await pendingVault();
        keystoreCatchesUp();
        stub.__failHistoryProbe(code);
        stub.__failHistoryRead(code);
        await tick(UNLOCK_SETTLE_WAITS_MS[0]);
        // MUTATION: dropped at info — the vault never reads, and the real failure is never said.
        expect(said("warn", "atrest.history_key_settle_answered")).toEqual([
          ["atrest.history_key_settle_answered", { code }],
        ]);
        const errors = said("error", "atrest.vault_unlock_failed");
        expect(errors).toHaveLength(1);
        expect(errors[0][1]).toMatchObject({ trigger: "unlock_settling", code: failure });
        const lost = code === "HISTORY_KEY_LOST";
        expect(a.keyRefused).toHaveBeenCalledTimes(lost ? 1 : 0);
        // One the OS did not hand over is asked again a few times, then said once more.
        expect(asksPending()).toBe(lost ? 0 : 1);
        for (const waitMs of UNAVAILABLE_RETRY_MS) await tick(waitMs);
        await tick(60_000);
        expect(said("error", "atrest.vault_unlock_failed")).toHaveLength(
          lost ? 1 : 1 + UNAVAILABLE_RETRY_MS.length,
        );
        expect(said("error", "atrest.vault_reopen_failed")).toHaveLength(lost ? 0 : 1);
        // Past the retries, asked again every 30 s while the app is in front (a warning each).
        expect(asksPending()).toBe(lost ? 0 : 1);
      },
    );

    it("2.8 a probe that finds the key lost: the vault's own read names it, routed to the refusal", async () => {
      const a = await pendingVault();
      keystoreCatchesUp();
      stub.__historyKeys().delete("root-a");
      stub.__failHistoryProbe("HISTORY_KEY_LOST");
      await tick(UNLOCK_SETTLE_WAITS_MS[0]);
      expect(said("error", "atrest.vault_unlock_failed")[0][1]).toMatchObject({
        code: "atrest.history_key_lost",
      });
      expect(a.keyRefused).toHaveBeenCalledTimes(1);
    });

    it("2.9 readable: opens", async () => {
      const a = await pendingVault();
      keystoreCatchesUp();
      await tick(UNLOCK_SETTLE_WAITS_MS[0]);
      expect(a.vault.isOpen()).toBe(true);
    });

    it.each(failures)(
      "2.10 %s for a root with no vault: the reader is signalled to read for itself",
      async code => {
        const s = hearSignals();
        stub.__setUnlockPending(true);
        await nativeHistoryKeySource.read("wallet").catch(() => undefined);
        keystoreCatchesUp();
        stub.__failHistoryProbe(code);
        await tick(UNLOCK_SETTLE_WAITS_MS[0]);
        expect(s.roots).toEqual(["wallet"]);
        expect(asksPending()).toBe(0);
        s.off();
      },
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("3. nothing reads, opens or goes live while locked", () => {
  it("3.1 every trigger while locked: no vault opens, no asks, no signal", async () => {
    const a = await wiredVault("root-a");
    const s = hearSignals();
    lockPhone();
    unlockRegisteredVaults("app_active");
    restartHistoryKeySettle();
    await tick(120_000);
    expect(a.vault.isOpen()).toBe(false);
    expect(s.roots).toEqual([]);
    expect(a.held()).toBe(0);
    s.off();
  });

  it("3.2 the session stays `locked` while the phone is locked, and while the Keystore lags", async () => {
    await wiredVault("root-s");
    lockPhone();
    await sessionRecoveryController.recover();
    expect(sessionRecoveryController.getState()).toBe("locked");
    await unlockPhone(true);
    await sessionRecoveryController.recover();
    await tick(UNLOCK_SETTLE_WAITS_MS[0]);
    expect(sessionRecoveryController.getState()).toBe("locked");
    keystoreCatchesUp();
    await tick(UNLOCK_SETTLE_WAITS_MS[1]);
    expect(sessionRecoveryController.getState()).toBe("live");
  });

  it("3.3 the Keystore catching up after the phone locked again opens nothing", async () => {
    const a = await wiredVault("root-a");
    lockPhone();
    await unlockPhone(true);
    lockPhone();
    keystoreCatchesUp();
    await tick(120_000);
    expect(a.vault.isOpen()).toBe(false);
    expect(a.held()).toBe(0);
  });

  it("3.4 a root held for the unlock is not probed into a signal while the phone is locked", async () => {
    const s = hearSignals();
    lockPhone();
    noteHistoryKeyAwaitingUnlock("root-n");
    for (const h of [...appStateHandlers]) h("active");
    await tick(120_000);
    expect(s.roots).toEqual([]);
    s.off();
  });
});

describe("3. nothing reads, opens or goes live while locked (held roots)", () => {
  it("3.5 a root held for the unlock and probed while locked stays held: the next front signals it", async () => {
    const s = hearSignals();
    lockPhone();
    noteHistoryKeyAwaitingUnlock("root-n");
    for (const h of [...appStateHandlers]) h("active");
    await tick(UNLOCK_SETTLE_WAITS_MS[0]);
    expect(s.roots).toEqual([]);
    await unlockPhone(false);
    for (const h of [...appStateHandlers]) h("active");
    await tick(UNLOCK_SETTLE_WAITS_MS[0]);
    // MUTATION: a locked probe drops the held root — the build is never signalled.
    expect(s.roots).toEqual(["root-n"]);
    s.off();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("4. two accounts", () => {
  it("4.1 a logout mid-retry: no timer left, and the gone account is never signalled", async () => {
    const one = await wiredVault("root-1");
    const s = hearSignals();
    lockPhone();
    await unlockPhone(true);
    expect(asksPending()).toBe(1);
    unwire(one);
    forgetHistoryVault("root-1");
    expect(asksPending()).toBe(0);
    keystoreCatchesUp();
    await tick(120_000);
    expect(s.roots).toEqual([]);
    s.off();
  });

  it("4.2 a switch mid-retry: only the new account is signalled, once", async () => {
    const one = await wiredVault("root-1");
    const s = hearSignals();
    lockPhone();
    await unlockPhone(true);
    unwire(one);
    forgetHistoryVault("root-1");
    const two = await wiredVault("root-2");
    unlockRegisteredVaults("app_active");
    await flush();
    keystoreCatchesUp();
    await tick(UNLOCK_SETTLE_WAITS_MS[0]);
    expect(two.vault.isOpen()).toBe(true);
    expect(s.roots).toEqual(["root-2"]);
    await tick(120_000);
    expect(s.roots).toEqual(["root-2"]);
    s.off();
  });

  it("4.3 two accounts' vaults: each opens and is signalled once for one lag", async () => {
    const one = await wiredVault("root-1");
    const two = await wiredVault("root-2");
    const s = hearSignals();
    lockPhone();
    await unlockPhone(true);
    keystoreCatchesUp();
    await tick(UNLOCK_SETTLE_WAITS_MS[0]);
    expect([one.vault.isOpen(), two.vault.isOpen()]).toEqual([true, true]);
    expect([...s.roots].sort()).toEqual(["root-1", "root-2"]);
    s.off();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("5. callers", () => {
  it("5.1 session recovery (wallet root, a stack up): live once per real unlock", async () => {
    await wiredVault("root-s");
    lockPhone();
    await unlockPhone(true);
    await sessionRecoveryController.recover();
    expect(sessionRecoveryController.getState()).toBe("locked");
    const states: string[] = [];
    const off = sessionRecoveryController.subscribe(st => states.push(st));
    keystoreCatchesUp();
    await tick(UNLOCK_SETTLE_WAITS_MS[0]);
    await tick(120_000);
    expect(states.filter(st => st === "live")).toHaveLength(1);
    off();
  });

  it("5.2 the wallet root with no stack up: one signal, the session live once", async () => {
    const s = hearSignals();
    stub.__setUnlockPending(true);
    await sessionRecoveryController.recover();
    expect(sessionRecoveryController.getState()).toBe("locked");
    const states: string[] = [];
    const off = sessionRecoveryController.subscribe(st => states.push(st));
    keystoreCatchesUp();
    await tick(UNLOCK_SETTLE_WAITS_MS[0]);
    await tick(120_000);
    // MUTATION: only vault roots asked again — no signal, the session stays locked.
    expect(s.roots).toEqual(["wallet"]);
    expect(states.filter(st => st === "live")).toHaveLength(1);
    s.off();
    off();
  });

  it("5.3 the picker avatar (a root with no vault): its media reopens once", async () => {
    await storeKey("root-p");
    stub.__setUnlockPending(true);
    await nativeHistoryKeySource.read("root-p").catch(() => undefined);
    const epoch = mediaKeyHeldEpoch();
    keystoreCatchesUp();
    await tick(UNLOCK_SETTLE_WAITS_MS[0]);
    await tick(120_000);
    // MUTATION: the signal not heard for a root with no vault — the picture stays locked.
    expect(mediaKeyHeldEpoch()).toBe(epoch + 1);
  });

  it("5.4 a vault root's signal does not move the picker's epoch a second time", async () => {
    const a = await wiredVault("root-a");
    lockPhone();
    await unlockPhone(true);
    const epoch = mediaKeyHeldEpoch();
    keystoreCatchesUp();
    await tick(UNLOCK_SETTLE_WAITS_MS[0]);
    expect(a.vault.isOpen()).toBe(true);
    // The vault's own wiring holds its media key (stubbed here): the signal adds nothing.
    expect(mediaKeyHeldEpoch()).toBe(epoch);
  });

  it("5.5 the new database (no key yet, its store refused): pending while the Keystore lags, the device answers once it counts the unlock", async () => {
    stub.__historyKeys().clear();
    const s = hearSignals();
    stub.__setUnlockPending(true);
    await nativeHistoryKeySource
      .store("root-n", new Uint8Array(32).fill(7))
      .catch(err => expect(err).toBeInstanceOf(HistoryLockedError));
    await tick(UNLOCK_SETTLE_WAITS_MS[0]);
    // MUTATION: "no key" read as readable — the build is signalled while the store still fails.
    expect(s.roots).toEqual([]);
    expect(asksPending()).toBe(1);
    // No other key on the device: the device's own answer (the probe key) says it.
    keystoreCatchesUp();
    await tick(UNLOCK_SETTLE_WAITS_MS[1]);
    expect(s.roots).toEqual(["root-n"]);
    expect(asksPending()).toBe(0);
    s.off();
  });

  it("5.6 a plain lock held for the unlock (the new-database build): one signal at the front", async () => {
    const s = hearSignals();
    const listening = appStateHandlers.size;
    lockPhone();
    noteHistoryKeyAwaitingUnlock("root-n");
    expect(appStateHandlers.size).toBe(listening + 1);
    await unlockPhone(false);
    for (const h of [...appStateHandlers]) h("active");
    await tick(UNLOCK_SETTLE_WAITS_MS[0]);
    expect(s.roots).toEqual(["root-n"]);
    for (const h of [...appStateHandlers]) h("active");
    await tick(120_000);
    expect(s.roots).toEqual(["root-n"]);
    // Its foreground listener is let go once the root is asked.
    expect(appStateHandlers.size).toBe(listening);
    s.off();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("10. a root with no key: the device answers, never another root's key", () => {
  async function noKeyRoot(): Promise<void> {
    // A broken other root on the device: its key is gone (the old stand-in's failure).
    await storeKey("root-b");
    stub.__failHistoryProbe("HISTORY_KEY_LOST");
    await nativeHistoryKeySource.read("root-n").catch(() => undefined);
  }

  it("10.1 Android, locked, a broken other root: no signal, no loop, nothing stored", async () => {
    const s = hearSignals();
    stub.__setUnlockPending(true);
    await nativeHistoryKeySource.store("root-n", new Uint8Array(32).fill(7)).catch(() => undefined);
    await noKeyRoot();
    lockPhone();
    await tick(120_000);
    // MUTATION: another root answers for it — its LOST signals the reader on a locked phone.
    expect(s.roots).toEqual([]);
    expect(asksPending()).toBe(0);
    expect(stub.__historyKeys().has("root-n")).toBe(false);
    s.off();
  });

  it("10.2 Android, the Keystore lagging, a broken other root: no signal; asks bounded by the waits", async () => {
    const s = hearSignals();
    stub.__setUnlockPending(true);
    await nativeHistoryKeySource.store("root-n", new Uint8Array(32).fill(7)).catch(() => undefined);
    await noKeyRoot();
    const probes = stub.__historyCalls().probes;
    await throughShortWaits();
    expect(s.roots).toEqual([]);
    // One probe per wait, never every 250 ms.
    expect(stub.__historyCalls().probes - probes).toBe(UNLOCK_SETTLE_WAITS_MS.length);
    expect(stub.__historyKeys().has("root-n")).toBe(false);
    s.off();
  });

  it("10.3 Android, unlocked, the probe key answers: one signal for the root with no key", async () => {
    stub.__historyKeys().clear();
    const s = hearSignals();
    stub.__setUnlockPending(true);
    await nativeHistoryKeySource.store("root-n", new Uint8Array(32).fill(7)).catch(() => undefined);
    keystoreCatchesUp();
    await tick(UNLOCK_SETTLE_WAITS_MS[0]);
    // MUTATION: null (no key) left pending — no other key on the device, the rebuild never comes.
    expect(s.roots).toEqual(["root-n"]);
    s.off();
  });

  it("10.8 Android, the probe key broken once (not the unlock state): made again, it answers, one signal", async () => {
    stub.__historyKeys().clear();
    stub.__breakProbeKey("once");
    const s = hearSignals();
    stub.__setUnlockPending(true);
    await nativeHistoryKeySource.store("root-n", new Uint8Array(32).fill(7)).catch(() => undefined);
    keystoreCatchesUp();
    await tick(UNLOCK_SETTLE_WAITS_MS[0]);
    // MUTATION: never replaced — the root stays pending and the give-up blames the lag.
    expect(s.roots).toEqual(["root-n"]);
    expect(stub.__probeKey().replaced).toBe(1);
    expect(asksPending()).toBe(0);
    s.off();
  });

  it("10.10 the Keystore's two unlock refusals are told apart by the keyguard before the read; the sheet allows the phone's credential alone", () => {
    const kt = readFileSync(
      join(
        __dirname,
        "../../modules/anchat-device-key/android/src/main/java/expo/modules/anchatdevicekey/AnchatDeviceKeyModule.kt",
      ),
      "utf8",
    );
    const failure = kt.slice(
      kt.indexOf("private fun historyFailure"),
      kt.indexOf("private fun keystoreRefusal"),
    );
    // MUTATION (no before-state): every refusal on an unlocked phone is the lag, asked for ever.
    expect(failure).toContain("lockedBefore: Boolean");
    expect(failure).toMatch(
      /refusedForUnlock\(e\) && lockedBefore ->\s*DeviceKeyException\(\s*"HISTORY_UNLOCK_PENDING"/,
    );
    expect(failure).toMatch(
      /refusedForUnlock\(e\) ->\s*DeviceKeyException\(\s*"HISTORY_KEYSTORE_LOCKED"/,
    );
    // Every Keystore read and the probe pass the keyguard's word from before the operation.
    const open = kt.slice(
      kt.indexOf("private fun openHistoryKeyFrom"),
      kt.indexOf("private fun deviceUnlockedForKeystore"),
    );
    expect(open).toContain("val lockedBefore = lockedNow()");
    expect(
      open.match(/historyFailure\(e, "HISTORY_KEY_UNAVAILABLE", lockedBefore\)/g),
    ).toHaveLength(2);
    const probe = kt.slice(
      kt.indexOf("private fun probeWithUnlockKey"),
      kt.indexOf("private fun isUnlockRefusal"),
    );
    expect(probe).toContain("val lockedBefore = lockedNow()");
    expect(kt).toMatch(/fun isUnlockRefusal[^}]*HISTORY_KEYSTORE_LOCKED/);
    const sheet = kt.slice(
      kt.indexOf("private fun confirmDeviceCredential"),
      kt.indexOf("private fun pinEntry"),
    );
    // MUTATION (a biometric allowed): a fingerprint passes the sheet and the Keystore stays locked.
    expect(sheet).toContain(
      "setAllowedAuthenticators(BiometricManager.Authenticators.DEVICE_CREDENTIAL)",
    );
    expect(sheet).not.toMatch(/BIOMETRIC_STRONG|BIOMETRIC_WEAK/);
    // Never with the screen off; one sheet at a time.
    expect(sheet).toContain("requireScreenOn()");
    expect(sheet).toContain('"CREDENTIAL_IN_PROGRESS"');
  });

  it("10.9 the Android probe key is replaced once, its cause logged by name; null only if that fails too", () => {
    const kt = readFileSync(
      join(
        __dirname,
        "../../modules/anchat-device-key/android/src/main/java/expo/modules/anchatdevicekey/AnchatDeviceKeyModule.kt",
      ),
      "utf8",
    );
    const fn = kt.slice(
      kt.indexOf("private fun deviceUnlockedForKeystore"),
      kt.indexOf("private fun probeWithUnlockKey"),
    );
    expect(fn).toMatch(
      /val first = probeWithUnlockKey\(\) \?: return true\n\s*if \(isUnlockRefusal\(first\)\) throw first/,
    );
    expect(fn).toMatch(/Log\.w\(LOG_TAG, "unlock probe key \$UNLOCK_PROBE_ALIAS failed/);
    expect(fn).toMatch(/keyStore\(\)\.deleteEntry\(UNLOCK_PROBE_ALIAS\)/);
    expect(fn).toMatch(
      /val again = probeWithUnlockKey\(\) \?: return true\n\s*if \(isUnlockRefusal\(again\)\) throw again/,
    );
    expect(fn).toMatch(
      /Log\.e\(LOG_TAG, "unlock probe key \$UNLOCK_PROBE_ALIAS failed again[^\n]*\n\s*return null\n\s*\}/,
    );
    // Never HISTORY_KEY_UNAVAILABLE for the probe key's own failure.
    expect(fn).not.toMatch(/throw DeviceKeyException\("HISTORY_KEY_UNAVAILABLE"/);
  });

  it("10.10 a root held for the unlock and pending for another reader: released, the pending read is still asked", async () => {
    const s = hearSignals();
    stub.__setUnlockPending(true);
    await storeKey("root-n");
    await nativeHistoryKeySource.read("root-n").catch(() => undefined);
    noteHistoryKeyAwaitingUnlock("root-n");
    releaseHistoryKeyAwaitingUnlock("root-n");
    keystoreCatchesUp();
    await tick(UNLOCK_SETTLE_WAITS_MS[0]);
    // MUTATION: the release forgets the root outright — the other reader waits for the next unlock.
    expect(s.roots).toEqual(["root-n"]);
    s.off();
  });

  it("10.4 Android, the probe key cannot be asked: no answer, no signal, kept", async () => {
    stub.__historyKeys().clear();
    stub.__breakProbeKey(true);
    const s = hearSignals();
    stub.__setUnlockPending(true);
    await nativeHistoryKeySource.store("root-n", new Uint8Array(32).fill(7)).catch(() => undefined);
    keystoreCatchesUp();
    await tick(UNLOCK_SETTLE_WAITS_MS[0]);
    expect(s.roots).toEqual([]);
    expect(asksPending()).toBe(1);
    // It was made again once before the probe gave no answer.
    expect(stub.__probeKey().replaced).toBe(1);
    s.off();
  });

  it("10.5 iOS, a root with no key: locked is no answer, unlocked is one signal, never pending", async () => {
    stub.__setPlatform("ios");
    stub.__historyKeys().clear();
    const s = hearSignals();
    lockPhone();
    noteHistoryKeyAwaitingUnlock("root-n");
    restartHistoryKeySettle();
    await tick(UNLOCK_SETTLE_WAITS_MS[0]);
    expect(s.roots).toEqual([]);
    // The lag switch does nothing on iOS: no pending code is ever produced.
    stub.__setUnlockPending(true);
    stub.__setLocked(false);
    await flush();
    await tick(UNLOCK_SETTLE_WAITS_MS[0]);
    expect(s.roots).toEqual(["root-n"]);
    expect(await deviceKey.historyKeyProbe("root-n")).toBe(true);
    s.off();
  });

  it("10.7 the Android probe asks its own probe key for a root with no key, never another root's file", () => {
    const kt = readFileSync(
      join(
        __dirname,
        "../../modules/anchat-device-key/android/src/main/java/expo/modules/anchatdevicekey/AnchatDeviceKeyModule.kt",
      ),
      "utf8",
    );
    const probe = kt.slice(kt.indexOf('AsyncFunction("historyKeyProbe")'));
    const body = probe.slice(0, probe.indexOf("AsyncFunction(", 10));
    expect(body).not.toMatch(/listFiles|firstOrNull/);
    expect(body).toMatch(/deviceUnlockedForKeystore\(\)/);
    const device = kt.slice(kt.indexOf("private fun deviceUnlockedForKeystore"));
    const fn = device.slice(0, device.indexOf("private fun unlockProbeKey"));
    // Only the unlock state's refusals go up; anything else is "could not ask".
    expect(fn).toMatch(/if \(isUnlockRefusal\(first\)\) throw first/);
    expect(fn).toMatch(/return null/);
    expect(kt).toMatch(
      /private fun isUnlockRefusal\(e: DeviceKeyException\): Boolean =\n\s*e\.code == "HISTORY_LOCKED" \|\| e\.code == "HISTORY_UNLOCK_PENDING"/,
    );
    expect(kt).toMatch(
      /setUnlockedDeviceRequired\(true\)[\s\S]*UNLOCK_PROBE_ALIAS = "io\.anchat\.unlockprobe\.v1"/,
    );
  });

  it("10.6 a held root with no AppState edge (an unlock under the call screen): the unlock event asks", async () => {
    const s = hearSignals();
    const listening = appStateHandlers.size;
    lockPhone();
    noteHistoryKeyAwaitingUnlock("root-n");
    // The device unlocks while the screen stays in front: no AppState change at all.
    await unlockPhone(false);
    await tick(UNLOCK_SETTLE_WAITS_MS[0]);
    // MUTATION: only the foreground listened to — the held root waits for an edge that never comes.
    expect(s.roots).toEqual(["root-n"]);
    expect(appStateHandlers.size).toBe(listening);
    s.off();
  });
});

describe("11. the session's wallet key failing for real", () => {
  it.each(["HISTORY_KEY_LOST", "HISTORY_KEY_UNAVAILABLE"] as const)(
    "11.1 %s: the session says an ERROR, stays locked",
    async code => {
      stub.__failHistoryRead(code);
      await sessionRecoveryController.recover();
      expect(sessionRecoveryController.getState()).toBe("locked");
      // MUTATION: a lost wallet key said as a warning, like a wallet that would not open.
      expect(said("error", "session.recovery.unlock_failed")).toHaveLength(1);
      expect(said("warn", "session.recovery.unlock_failed")).toEqual([]);
    },
  );

  it("11.2 the wallet's key gone (no key under its root): an ERROR", async () => {
    stub.__historyKeys().delete("wallet");
    await sessionRecoveryController.recover();
    expect(said("error", "session.recovery.unlock_failed")).toHaveLength(1);
  });

  it("11.3 the plain lock: `locked`, no ERROR and no WARN", async () => {
    lockPhone();
    await sessionRecoveryController.recover();
    expect(sessionRecoveryController.getState()).toBe("locked");
    expect(said("error", "session.recovery.unlock_failed")).toEqual([]);
    expect(said("warn", "session.recovery.unlock_failed")).toEqual([]);
  });

  it("11.4 a wallet that will not open for another reason: still a WARN", async () => {
    sessionRecoveryController.setWalletRefs(
      async () => {
        throw new Error("the wallet SDK refused");
      },
      () => false,
      () => undefined,
    );
    try {
      await sessionRecoveryController.recover();
      expect(said("warn", "session.recovery.unlock_failed")).toHaveLength(1);
      expect(said("error", "session.recovery.unlock_failed")).toEqual([]);
    } finally {
      sessionRecoveryController.setWalletRefs(
        async () => undefined,
        () => false,
        () => undefined,
      );
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("6. counters", () => {
  it("6.1 asks reset when nothing is pending: a later ordinary lag logs no false ERROR", async () => {
    const a = await wiredVault("root-a");
    lockPhone();
    await unlockPhone(true);
    for (let i = 0; i < 5; i += 1) await tick(UNLOCK_SETTLE_WAITS_MS[i]);
    keystoreCatchesUp();
    await tick(UNLOCK_SETTLE_WAITS_MS[5]);
    expect(a.vault.isOpen()).toBe(true);
    // A later lag with no trigger in between (the wallet's own read).
    stub.__setUnlockPending(true);
    await nativeHistoryKeySource.read("wallet").catch(() => undefined);
    for (let i = 0; i < 53; i += 1) await tick(1_000);
    // MUTATION: the count kept — three asks later the ordinary lag is an ERROR.
    expect(said("error", "atrest.vault_unlock_still_pending")).toEqual([]);
  });

  it("6.2 gaveUp resets once nothing is pending: the next lag gets the short waits", async () => {
    const a = await wiredVault("root-a");
    lockPhone();
    await unlockPhone(true);
    await throughShortWaits();
    keystoreCatchesUp();
    await tick(UNLOCK_SETTLE_SLOW_MS);
    expect(a.vault.isOpen()).toBe(true);
    stub.__setUnlockPending(true);
    await nativeHistoryKeySource.read("wallet").catch(() => undefined);
    const probes = stub.__historyCalls().probes;
    await tick(UNLOCK_SETTLE_WAITS_MS[0]);
    // MUTATION: gaveUp kept — the next lag waits 30 s for its first ask.
    expect(stub.__historyCalls().probes).toBe(probes + 1);
  });

  it("6.3 twenty ordinary lags in a row: no ERROR", async () => {
    const a = await wiredVault("root-a");
    for (let i = 0; i < 20; i += 1) {
      lockPhone();
      await unlockPhone(true);
      await tick(UNLOCK_SETTLE_WAITS_MS[0]);
      keystoreCatchesUp();
      await tick(UNLOCK_SETTLE_WAITS_MS[1]);
      expect(a.vault.isOpen()).toBe(true);
    }
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("6.4 overlapping asks (a trigger while a probe is in flight): one signal", async () => {
    const s = hearSignals();
    stub.__setUnlockPending(true);
    await nativeHistoryKeySource.read("wallet").catch(() => undefined);
    keystoreCatchesUp();
    const release = stub.__holdHistoryProbes();
    await tick(UNLOCK_SETTLE_WAITS_MS[0]);
    restartHistoryKeySettle();
    await tick(UNLOCK_SETTLE_WAITS_MS[0]);
    await tick(UNLOCK_SETTLE_WAITS_MS[1]);
    release();
    await flush();
    await tick(120_000);
    // MUTATION: no in-flight flag — the second ask probes the same root and signals it again.
    expect(s.roots).toEqual(["wallet"]);
    s.off();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("7. the probe", () => {
  it("7.1 the settle loop never reads key bytes: probes only, each answering a boolean", async () => {
    await wiredVault("root-a");
    lockPhone();
    await unlockPhone(true);
    const reads = stub.__historyCalls().reads;
    await tick(UNLOCK_SETTLE_WAITS_MS[0]);
    await tick(UNLOCK_SETTLE_WAITS_MS[1]);
    // MUTATION: the settle loop reads the key to test it — its bytes cross into JS per ask.
    expect(stub.__historyCalls().reads).toBe(reads);
    expect(stub.__historyCalls().probes).toBe(2);
    keystoreCatchesUp();
    expect(await deviceKey.historyKeyProbe("root-a")).toBe(true);
  });

  it("7.2 the probe's module source: the settle loop imports the probe, never the read", () => {
    const src = readFileSync(
      join(__dirname, "../../src/infrastructure/keychain/historyKeySettle.ts"),
      "utf8",
    );
    expect(src).toMatch(
      /import \{ historyKeyProbe, onDeviceLockChange \} from "anchat-device-key"/,
    );
    expect(src).not.toMatch(/historyKeyRead/);
  });

  it("7.3 the native probes return no key bytes (Android and iOS)", () => {
    const kt = readFileSync(
      join(
        __dirname,
        "../../modules/anchat-device-key/android/src/main/java/expo/modules/anchatdevicekey/AnchatDeviceKeyModule.kt",
      ),
      "utf8",
    );
    const probe = kt.slice(kt.indexOf('AsyncFunction("historyKeyProbe")'));
    const body = probe.slice(0, probe.indexOf("AsyncFunction(", 10));
    // Zeroed at once; the screen asked again (it may have gone off during the read) before the answer.
    expect(body).toMatch(
      /opened\.fill\(0\)\s*\n(\s*requireScreenOn\(\)\s*\n)?\s*return@AsyncFunction true/,
    );
    expect(body).not.toMatch(/Base64/);
    const swift = readFileSync(
      join(__dirname, "../../modules/anchat-device-key/ios/AnchatDeviceKeyModule.swift"),
      "utf8",
    );
    const sp = swift.slice(swift.indexOf('AsyncFunction("historyKeyProbe")'));
    const sbody = sp.slice(0, sp.indexOf("AsyncFunction(", 10));
    expect(sbody).toMatch(/-> Bool in/);
    // The keychain is asked off the main thread: the probe stays on the default queue, and only
    // the protected-data property is read on the main one.
    expect(sbody).not.toMatch(/runOnQueue/);
    expect(sbody).toMatch(
      /DispatchQueue\.main\.sync \{ UIApplication\.shared\.isProtectedDataAvailable \}/,
    );
    // The copied item is let go at once.
    expect(sbody).toMatch(/SecItemCopyMatching\(q as CFDictionary, &item\)\n\s*item = nil/);
    expect(sbody).not.toMatch(/base64EncodedString/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("8. iOS", () => {
  it("8.1 the iOS module never produces the pending code; its level stays keychain_when_unlocked", () => {
    const swift = readFileSync(
      join(__dirname, "../../modules/anchat-device-key/ios/AnchatDeviceKeyModule.swift"),
      "utf8",
    );
    expect(swift).not.toMatch(/HISTORY_UNLOCK_PENDING/);
    // A root with no item: the device answers by its protected data, locked is HISTORY_LOCKED.
    expect(swift).toMatch(
      /case errSecItemNotFound:[\s\S]{0,260}isProtectedDataAvailable[\s\S]{0,120}guard available else \{\n\s*throw DeviceKeyError\("HISTORY_LOCKED"/,
    );
    expect(swift).toMatch(/"keychain_when_unlocked"/);
  });

  it("8.2 a keychain that is locked or readable, never lagging: as before, no asks ever", async () => {
    const a = await wiredVault("root-a");
    for (let i = 0; i < 3; i += 1) {
      lockPhone();
      unlockRegisteredVaults("app_active");
      await flush();
      expect(a.vault.isOpen()).toBe(false);
      await unlockPhone(false);
      expect(a.vault.isOpen()).toBe(true);
    }
    await tick(120_000);
    expect(stub.__historyCalls().probes).toBe(0);
    expect(
      said("info", "atrest.vault_unlock").map(([, f]) => (f as { outcome: string }).outcome),
    ).toEqual(["locked", "open", "locked", "open", "locked", "open"]);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("8.3 HISTORY_LOCKED is a plain wait, never pending", async () => {
    lockPhone();
    const err = await nativeHistoryKeySource.read("wallet").catch(e => e);
    expect(err).toBeInstanceOf(HistoryLockedError);
    expect((err as HistoryLockedError).pending).toBe(false);
    expect(asksPending()).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("9. teardown", () => {
  it("9.1 the last stack going stops every timer, the slow repeat included", async () => {
    const a = await wiredVault("root-a");
    lockPhone();
    await unlockPhone(true);
    await throughShortWaits();
    expect(asksPending()).toBe(1);
    unwire(a);
    expect(asksPending()).toBe(0);
  });

  it("9.2 a lock clears every pending root, the non-vault ones included", async () => {
    await wiredVault("root-a");
    const s = hearSignals();
    lockPhone();
    await unlockPhone(true);
    await nativeHistoryKeySource.read("wallet").catch(() => undefined);
    lockPhone();
    expect(asksPending()).toBe(0);
    keystoreCatchesUp();
    await tick(120_000);
    expect(s.roots).toEqual([]);
    s.off();
  });

  it("9.3 a stack going keeps the other readers' roots (the wallet's, the picker's)", async () => {
    const a = await wiredVault("root-a");
    const s = hearSignals();
    lockPhone();
    await unlockPhone(true);
    await nativeHistoryKeySource.read("wallet").catch(() => undefined);
    await storeKey("root-p");
    await nativeHistoryKeySource.read("root-p").catch(() => undefined);
    unwire(a);
    // MUTATION: the full clear on teardown — the session and the picker wait for the next unlock.
    expect(asksPending()).toBe(1);
    keystoreCatchesUp();
    await tick(UNLOCK_SETTLE_WAITS_MS[0]);
    expect([...s.roots].sort()).toEqual(["root-p", "wallet"]);
    s.off();
  });

  it("9.4 a lock keeps a root held for the unlock; the front signals it after the unlock", async () => {
    const s = hearSignals();
    noteHistoryKeyAwaitingUnlock("root-n");
    await wiredVault("root-a");
    lockPhone();
    await unlockPhone(false);
    for (const h of [...appStateHandlers]) h("active");
    await tick(UNLOCK_SETTLE_WAITS_MS[0]);
    expect(s.roots).toContain("root-n");
    s.off();
  });
});
