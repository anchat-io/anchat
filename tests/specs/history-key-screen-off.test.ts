/**
 * The history key goes with the screen (Android): SCREEN_OFF closes the vault at once, without
 * waiting for the keyguard to say locked, and the key is read again only with the screen on
 * and the device unlocked.
 *
 * Waiting for the keyguard was not safe: a process backgrounded by the screen-off can be
 * frozen by the cached-app freezer before it sees "locked", and the vault then stayed open,
 * its key in memory, for the whole lock (and no unlock was sent after it either).
 *
 * The REAL vault, the REAL vault wiring (`historyDrain.ts`), the REAL native mapping and the
 * REAL settle loop; the native module is the stub, whose screen switches deliver the
 * broadcasts as the module's receiver answers them. The last section reads the Kotlin itself,
 * so the stub's answers and the module's stay one.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as deviceKey from "anchat-device-key";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { AppState } from "react-native";
import { logger } from "@/infrastructure/logger";
import { nativeHistoryKeySource } from "@/infrastructure/keychain/historyKeyNative";
import {
  HistoryLockedError,
  HistoryVault,
  INBOX_PREFIX,
  forgetHistoryVault,
  mintInboxKey,
  registerHistoryVault,
} from "@/data/crypto/v2/historyVault";
import { wireHistoryVault } from "@/infrastructure/db/historyDrain";
import { clearReopenWork } from "@/infrastructure/db/historyReopenWork";
import {
  UNLOCK_SETTLE_WAITS_MS,
  forgetHistoryKeySettleRoot,
  stopHistoryKeySettle,
} from "@/infrastructure/keychain/historyKeySettle";

const ROOT = "root-screen";

const stub = deviceKey as unknown as {
  __screen: (on: boolean) => void;
  __keyguard: (locked: boolean) => void;
  __userPresent: () => void;
  __holdHistoryReads: () => () => void;
  __setUnlockPending: (pending: boolean) => void;
  __historyCalls: () => { reads: number; probes: number };
  __historyKeys: () => Map<string, Uint8Array>;
  __resetHistory: () => void;
};

const appState = AppState as unknown as {
  currentState: string;
  addEventListener: (type: string, h: (s: string) => void) => { remove: () => void };
};
const realAddEventListener = appState.addEventListener;

const flush = async () => {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
};
const tick = async (ms: number) => {
  jest.advanceTimersByTime(ms);
  await flush();
};
const said = (level: "info" | "warn" | "error", event: string) =>
  jest.mocked(logger[level]).mock.calls.filter(([e]) => e === event);
const lockedSaid = () => said("info", "atrest.device_locked").length;
const unlockOutcomes = () =>
  said("info", "atrest.vault_unlock").map(([, f]) => (f as { outcome: string }).outcome);

/** The bytes the vault holds right now (the same arrays `lock` zeroes in place). */
function heldBytes(vault: HistoryVault): Uint8Array[] {
  const keys = (vault as unknown as { keys: Record<string, Uint8Array> | null }).keys;
  if (!keys) throw new Error("the vault holds no keys");
  return [keys.historyKey, keys.inboxX25519Secret, keys.inboxMlkemSeed, keys.mediaKey];
}
const allZero = (bytes: Uint8Array[]) => bytes.every(b => b.every(x => x === 0));

interface Wired {
  vault: HistoryVault;
  /** Media key holds (each opening) and media locks (each closing). */
  media: { held: number; locked: number };
  drains: () => number;
  unwire: () => void;
}
let current: Wired | null = null;

/** A vault over the native mapping, its key in the stub, registered, wired and open. */
async function wiredOpenVault(): Promise<Wired> {
  const key = new Uint8Array(randomBytes(32));
  stub.__historyKeys().set(ROOT, Uint8Array.from(key));
  const inbox = mintInboxKey(key);
  const vault = new HistoryVault(ROOT, inbox.publicKey, inbox.secretSealed, nativeHistoryKeySource);
  registerHistoryVault(vault);
  expect(await vault.unlock()).toBe("open");
  const media = { held: 0, locked: 0 };
  let drains = 0;
  const unwire = wireHistoryVault(vault, {
    holdMediaKey: () => {
      media.held += 1;
    },
    // Counted at the closes that lock (a vault about to be read again says "background").
    mediaLocked: reason => {
      if (reason === "device") media.locked += 1;
    },
    drain: async () => {
      drains += 1;
      return { outcome: "drained", values: 0, batches: 0, refused: 0 };
    },
    keyRefused: () => {
      throw new Error("no key is refused here");
    },
  });
  current = { vault, media, drains: () => drains, unwire };
  return current;
}

/** The screen goes off and nothing else happens: no keyguard answer, no further broadcast. */
const screenOff = () => stub.__screen(false);
async function screenOn(): Promise<void> {
  stub.__screen(true);
  await flush();
}
async function userPresent(): Promise<void> {
  stub.__userPresent();
  await flush();
}

beforeAll(() => {
  jest.useFakeTimers({ doNotFake: ["nextTick", "queueMicrotask", "setImmediate"] });
  appState.addEventListener = () => ({ remove: () => undefined });
});

afterAll(() => {
  appState.addEventListener = realAddEventListener;
  jest.clearAllTimers();
  jest.useRealTimers();
});

beforeEach(() => {
  stub.__resetHistory();
  appState.currentState = "active";
  for (const level of ["info", "warn", "error"] as const) jest.mocked(logger[level]).mockClear();
});

afterEach(async () => {
  current?.unwire();
  current = null;
  forgetHistoryVault(ROOT);
  forgetHistoryKeySettleRoot(ROOT);
  stopHistoryKeySettle();
  clearReopenWork();
  jest.clearAllTimers();
  await flush();
});

describe("the screen-off closes the vault by itself", () => {
  it("SCREEN_OFF alone, the keyguard not locked yet: the keys are zeroed, the vault closed", async () => {
    const { vault, media } = await wiredOpenVault();
    const bytes = heldBytes(vault);
    expect(allZero(bytes)).toBe(false);

    screenOff();

    expect(lockedSaid()).toBe(1);
    expect(vault.isOpen()).toBe(false);
    expect(allZero(bytes)).toBe(true);
    expect(media.locked).toBe(1);
    // Within the lock delay the Keystore would still hand the key over: the module does not.
    await expect(vault.unlock()).resolves.toBe("locked");
    expect(vault.isOpen()).toBe(false);
  });

  it("a frozen process: no keyguard answer ever comes, the vault stayed closed, the unlock reopens it", async () => {
    const { vault, media } = await wiredOpenVault();
    screenOff();
    // The process is frozen: nothing it would have polled ever answers. Time passes, the
    // keyguard locks with no broadcast, and the phone stays locked.
    await tick(60_000);
    stub.__keyguard(true);
    await tick(10 * 60_000);
    expect(vault.isOpen()).toBe(false);
    expect(lockedSaid()).toBe(1);

    // Unfrozen at the unlock: the screen comes on over the keyguard, then the PIN.
    await screenOn();
    expect(vault.isOpen()).toBe(false);
    await userPresent();

    expect(vault.isOpen()).toBe(true);
    expect(unlockOutcomes()).toContain("open");
    expect(media.held).toBe(2);
  });

  it("a read in flight when the screen goes off keeps nothing, and the next unlock reads again", async () => {
    const { vault } = await wiredOpenVault();
    // A trigger read the key just before the screen-off; its answer lands after it.
    vault.lock();
    const release = stub.__holdHistoryReads();
    const inFlight = vault.unlock();
    await flush();
    screenOff();
    release();
    await expect(inFlight).resolves.toBe("locked");
    expect(vault.isOpen()).toBe(false);

    // Back on within the lock delay: a fresh read, not the stale one's answer.
    const readsBefore = stub.__historyCalls().reads;
    await screenOn();
    expect(stub.__historyCalls().reads).toBe(readsBefore + 1);
    expect(vault.isOpen()).toBe(true);
  });

  it("an unlock trigger while a stale read is still held is not answered by it", async () => {
    const { vault } = await wiredOpenVault();
    vault.lock();
    const release = stub.__holdHistoryReads();
    const stale = vault.unlock();
    await flush();
    screenOff();
    // The screen is back before the held read answers: the unlock's own read is asked.
    stub.__screen(true);
    release();
    await flush();
    await expect(stale).resolves.toBe("locked");
    expect(vault.isOpen()).toBe(true);
  });
});

describe("every cycle closes and reopens", () => {
  it("off, on unlocked, off, unlock with the PIN, twice over: zeroed and reopened each time", async () => {
    const { vault, media } = await wiredOpenVault();
    for (let round = 0; round < 2; round += 1) {
      // Off and back on within the lock delay.
      let bytes = heldBytes(vault);
      screenOff();
      expect(vault.isOpen()).toBe(false);
      expect(allZero(bytes)).toBe(true);
      await screenOn();
      expect(vault.isOpen()).toBe(true);

      // Off, the keyguard locks, on over the keyguard, then the PIN.
      bytes = heldBytes(vault);
      screenOff();
      expect(vault.isOpen()).toBe(false);
      expect(allZero(bytes)).toBe(true);
      stub.__keyguard(true);
      await screenOn();
      expect(vault.isOpen()).toBe(false);
      await userPresent();
      expect(vault.isOpen()).toBe(true);
    }
    // Two screen-offs a round, and the screen coming on over the keyguard says locked again.
    expect(lockedSaid()).toBe(6);
    expect(media.locked).toBe(4);
    expect(media.held).toBe(5);
  });

  it("screen back on within the lock delay: the vault reopens and its read succeeds", async () => {
    const { vault, drains } = await wiredOpenVault();
    await flush();
    // The process's first drain (an earlier one may have left inbox values).
    expect(drains()).toBe(1);
    screenOff();
    const readsBefore = stub.__historyCalls().reads;
    await screenOn();
    expect(stub.__historyCalls().reads).toBe(readsBefore + 1);
    expect(unlockOutcomes()).toEqual(["open"]);
    expect(vault.isOpen()).toBe(true);
    // Nothing was sealed to the inbox while it was closed: the opening owes no drain.
    await flush();
    expect(drains()).toBe(1);
  });

  it("screen on over the keyguard: closed, nothing read, until USER_PRESENT", async () => {
    const { vault } = await wiredOpenVault();
    screenOff();
    stub.__keyguard(true);
    const readsBefore = stub.__historyCalls().reads;
    await screenOn();
    expect(vault.isOpen()).toBe(false);
    expect(stub.__historyCalls().reads).toBe(readsBefore);
    await tick(60_000);
    expect(vault.isOpen()).toBe(false);

    await userPresent();
    expect(vault.isOpen()).toBe(true);
  });

  it("the Keystore lagging the unlock at the PIN: the settle loop reopens the vault", async () => {
    const { vault } = await wiredOpenVault();
    screenOff();
    stub.__keyguard(true);
    stub.__setUnlockPending(true);
    await screenOn();
    await userPresent();
    expect(vault.isOpen()).toBe(false);
    await tick(UNLOCK_SETTLE_WAITS_MS[0]);
    expect(vault.isOpen()).toBe(false);
    stub.__setUnlockPending(false);
    await tick(UNLOCK_SETTLE_WAITS_MS[1]);
    expect(vault.isOpen()).toBe(true);
  });
});

describe("what waits for the unlock", () => {
  it("held mail written while the screen is off opens after the unlock", async () => {
    const { vault } = await wiredOpenVault();
    // The delivery plane's hook: the kept events become due at each opening.
    let released = 0;
    vault.onUnlocked(() => {
      released += 1;
    });
    screenOff();
    // A message arriving now is sealed to the inbox key, and the held row does not open.
    const sealed = vault.sealText("held while the screen was off");
    expect(sealed.startsWith(INBOX_PREFIX)).toBe(true);
    expect(() => vault.openText(sealed, "kept delivery")).toThrow(HistoryLockedError);
    stub.__keyguard(true);
    await screenOn();
    expect(released).toBe(0);

    await userPresent();
    expect(released).toBe(1);
    expect(vault.openText(sealed, "kept delivery")).toBe("held while the screen was off");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("the Android module (source)", () => {
  const kt = readFileSync(
    join(
      __dirname,
      "../../modules/anchat-device-key/android/src/main/java/expo/modules/anchatdevicekey/AnchatDeviceKeyModule.kt",
    ),
    "utf8",
  );
  const between = (from: string, to: string) => {
    const start = kt.indexOf(from);
    expect(start).toBeGreaterThanOrEqual(0);
    const end = kt.indexOf(to, start + from.length);
    expect(end).toBeGreaterThan(start);
    return kt.slice(start, end);
  };

  it("SCREEN_OFF sends the lock from the receiver itself, nothing posted or polled", () => {
    const receiver = between("override fun onReceive", "val filter");
    expect(receiver).toMatch(/Intent\.ACTION_SCREEN_OFF -> emitLock\(true\)\n/);
    expect(kt).not.toMatch(/postDelayed|LOCK_POLL_MS|lockPoll/);
  });

  it("SCREEN_ON sends whether the lock screen shows, USER_PRESENT the unlock", () => {
    const receiver = between("override fun onReceive", "val filter");
    // The lock screen, as the key's read judges it: GrapheneOS answers isDeviceLocked with no
    // lock screen after a wake inside the lock delay, and a lock sent then cleared the read that
    // holds the history back for the phone's PIN. The Keystore still decides whether the key opens.
    // MUTATION (isDeviceLocked): with App Lock off the PIN sheet never comes.
    expect(receiver).toMatch(
      /Intent\.ACTION_SCREEN_ON -> \{\s*val keyguard = [^\n]+\n\s*emitLock\(keyguard\.isKeyguardLocked\)\s*\}/,
    );
    expect(receiver).toMatch(
      /Intent\.ACTION_USER_PRESENT -> \{\s*dreaming = false\s*emitLock\(false\)\s*\}/,
    );
  });

  it("no state between broadcasts: every lock and every unlock is sent", () => {
    expect(kt).not.toMatch(/lockedSent/);
    const emit = between("private fun emitLock(locked: Boolean) {", "\n  }\n");
    expect(emit).toMatch(/if \(lockReceiver == null\) return\n/);
    expect(emit.match(/\breturn\b/g)).toHaveLength(1);
  });

  it("the key is handed over only while the screen is on", () => {
    const gate = between("private fun requireScreenOn() {", "\n  }\n");
    expect(gate).toMatch(
      /if \(!screenOn\(context\(\)\)\) throw DeviceKeyException\("HISTORY_LOCKED"/,
    );
    expect(kt).toMatch(/PowerManager\)\.isInteractive/);
    for (const fn of ["historyKeyRead", "historyKeyProbe"]) {
      const body = between(`AsyncFunction("${fn}") { id: String ->`, "\n    }\n");
      expect(body).toMatch(/->\n\s*requireHistoryId\(id\)\n\s*requireScreenOn\(\)\n/);
    }
  });

  it("a listener started with the screen off or the device locked sends the lock", () => {
    const start = between("private fun startLockListener() {", "\n  }\n");
    expect(start).toMatch(
      /if \(!screenOn\(c\) \|\| lockedNow\(\)\) lockHandler\.post\(lockAtStart\)/,
    );
    expect(between("private fun stopLockListener() {", "\n  }\n")).toMatch(
      /lockHandler\.removeCallbacks\(lockAtStart\)/,
    );
  });
});
