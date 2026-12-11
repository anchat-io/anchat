/**
 * An excursion the app itself starts to get a result back (a picker, the camera, the share
 * sheet, a permission prompt) keeps an open history vault open until the user is back: the chat
 * comes back as it was, never as skeletons. Bounded: the screen going off or a lock closes it at
 * once, and an excursion the user never comes back from ends with the background time the OS
 * grants, at most `EXCURSION_MAX_MS`. A launch into another app (a link in the browser, the
 * system settings) holds nothing: the vault closes at the leave, and the return reads it again.
 *
 * The REAL vault, wiring, excursion and hold; the native module is the stub, AppState a switch,
 * the OS's background time a mock. The last section reads every hand-off in the source.
 */
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import * as deviceKey from "anchat-device-key";

const mockAppState = {
  currentState: "active" as string,
  listeners: new Set<(next: string) => void>(),
  addEventListener(_type: string, fn: (next: string) => void) {
    this.listeners.add(fn);
    return { remove: () => this.listeners.delete(fn) };
  },
};
jest.mock("react-native", () => ({
  ...jest.requireActual("react-native"),
  get AppState() {
    return mockAppState;
  },
}));

const mockBackground = {
  refuse: false,
  begins: 0,
  held: new Set<string>(),
};
jest.mock("anchat-background-task", () => ({
  beginBackgroundTime: async () => {
    if (mockBackground.refuse) throw Object.assign(new Error("denied"), { code: "E_BG_DENIED" });
    mockBackground.begins += 1;
    const id = `bg-${mockBackground.begins}`;
    mockBackground.held.add(id);
    return id;
  },
  endBackgroundTime: (id: string) => void mockBackground.held.delete(id),
  backgroundSecondsRemaining: async () => null,
  onBackgroundTimeExpired: () => () => undefined,
}));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { nativeHistoryKeySource } from "@/infrastructure/keychain/historyKeyNative";
import {
  HistoryVault,
  forgetHistoryVault,
  mintInboxKey,
  registerHistoryVault,
  type HistoryLockReason,
} from "@/data/crypto/v2/historyVault";
import { wireHistoryVault } from "@/infrastructure/db/historyDrain";
import { clearReopenWork } from "@/infrastructure/db/historyReopenWork";
import {
  forgetHistoryKeySettleRoot,
  stopHistoryKeySettle,
} from "@/infrastructure/keychain/historyKeySettle";
import {
  EXCURSION_LEAVE_GRACE_MS,
  EXCURSION_MAX_MS,
  beginAppExcursion,
  endAppExcursion,
  inAppExcursion,
  onAppStanding,
  runAppHandOff,
  type AppStandingEdge,
} from "@/infrastructure/lifecycle/appExcursion";

const ROOT = "root-excursion";
const stub = deviceKey as unknown as {
  __screen: (on: boolean) => void;
  __keyguard: (locked: boolean) => void;
  __userPresent: () => void;
  __historyKeys: () => Map<string, Uint8Array>;
  __resetHistory: () => void;
};

const flush = async () => {
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
};
async function appGoes(next: "active" | "inactive" | "background"): Promise<void> {
  mockAppState.currentState = next;
  for (const fn of [...mockAppState.listeners]) fn(next);
  await flush();
}

let closes: HistoryLockReason[] = [];
let unwire: (() => void) | null = null;

async function wiredOpenVault(): Promise<HistoryVault> {
  const key = new Uint8Array(randomBytes(32));
  stub.__historyKeys().set(ROOT, Uint8Array.from(key));
  const inbox = mintInboxKey(key);
  const vault = new HistoryVault(ROOT, inbox.publicKey, inbox.secretSealed, nativeHistoryKeySource);
  registerHistoryVault(vault);
  await vault.unlock();
  closes = [];
  unwire = wireHistoryVault(vault, {
    holdMediaKey: () => undefined,
    // Every close drops the decrypted text: a close the excursion avoids is a drop avoided.
    mediaLocked: reason => closes.push(reason),
    drain: async () => ({ outcome: "drained", values: 0, batches: 0, refused: 0 }),
    keyRefused: () => undefined,
  });
  return vault;
}

beforeAll(() => {
  jest.useFakeTimers({ doNotFake: ["nextTick", "queueMicrotask", "setImmediate"] });
});
afterAll(() => {
  jest.useRealTimers();
});

beforeEach(() => {
  stub.__resetHistory();
  mockAppState.currentState = "active";
  mockBackground.refuse = false;
  mockBackground.begins = 0;
  mockBackground.held.clear();
});

afterEach(async () => {
  endAppExcursion("spec");
  await appGoes("active");
  unwire?.();
  unwire = null;
  forgetHistoryVault(ROOT);
  forgetHistoryKeySettleRoot(ROOT);
  stopHistoryKeySettle();
  clearReopenWork();
  jest.clearAllTimers();
  await flush();
});

describe("an excursion the app starts keeps the vault open until the user is back", () => {
  it("picker opened, return: the vault stays open, nothing is dropped", async () => {
    // MUTATION: the picker treated as a leave — the chat comes back as placeholder rows.
    const vault = await wiredOpenVault();
    beginAppExcursion("picker");
    await appGoes("background");
    expect(vault.isOpen()).toBe(true);
    expect(closes).toEqual([]);
    await appGoes("active");
    expect(vault.isOpen()).toBe(true);
    expect(closes).toEqual([]);
    expect(inAppExcursion()).toBe(false);
    expect(mockBackground.held.size).toBe(0);
    // Over: the next plain leave closes as the background rule says.
    await appGoes("background");
    expect(vault.isOpen()).toBe(false);
  });

  it("picker opened, then the screen off: closed at once", async () => {
    // MUTATION: the hold survives the lock — the key in memory with the screen off.
    const vault = await wiredOpenVault();
    beginAppExcursion("picker");
    await appGoes("background");
    stub.__screen(false);
    expect(vault.isOpen()).toBe(false);
    expect(closes).toEqual(["device"]);
    stub.__screen(true);
    await flush();
  });

  it("picker opened, the user never comes back: closed within the bound", async () => {
    // MUTATION: no cap — renewed task after task while the OS gives time.
    const vault = await wiredOpenVault();
    beginAppExcursion("picker");
    await appGoes("background");
    for (let ms = 0; ms < EXCURSION_MAX_MS; ms += 5_000) {
      jest.advanceTimersByTime(5_000);
      await flush();
    }
    jest.advanceTimersByTime(1_000);
    await flush();
    expect(inAppExcursion()).toBe(false);
    expect(vault.isOpen()).toBe(false);
    expect(closes).toEqual(["background"]);
    // The cap is two minutes.
    expect(EXCURSION_MAX_MS).toBe(2 * 60 * 1000);
    // Held in OS time all along, and none of it kept after.
    expect(mockBackground.begins).toBeGreaterThan(1);
    expect(mockBackground.held.size).toBe(0);
  });

  it("the vault's close behind is the user's leave, heard once, and the return after it", async () => {
    // MUTATION: the excursion's end behind says nothing — the leave it withheld never happens.
    const vault = await wiredOpenVault();
    const edges: AppStandingEdge[] = [];
    const off = onAppStanding(edge => edges.push(edge));
    try {
      beginAppExcursion("picker");
      await appGoes("background");
      expect(edges).toEqual([]);
      for (let ms = 0; ms <= EXCURSION_MAX_MS; ms += 5_000) {
        jest.advanceTimersByTime(5_000);
        await flush();
      }
      expect(vault.isOpen()).toBe(false);
      expect(edges).toEqual(["leave"]);
      await appGoes("active");
      expect(edges).toEqual(["leave", "return"]);
    } finally {
      off();
    }
  });

  it("no background time from the OS: nothing holds it, the vault closes at once", async () => {
    const vault = await wiredOpenVault();
    mockBackground.refuse = true;
    beginAppExcursion("share");
    await appGoes("background");
    await flush();
    expect(vault.isOpen()).toBe(false);
  });

  it("an excursion that never took the app out of the foreground ends after the grace", async () => {
    const vault = await wiredOpenVault();
    beginAppExcursion("permission");
    jest.advanceTimersByTime(EXCURSION_LEAVE_GRACE_MS);
    await flush();
    expect(inAppExcursion()).toBe(false);
    // A forgotten mark keeps nothing open: the next plain leave closes.
    await appGoes("background");
    expect(vault.isOpen()).toBe(false);
  });

  it("an iPhone's sheet (inactive) changes nothing, and the return ends it", async () => {
    const vault = await wiredOpenVault();
    beginAppExcursion("share");
    await appGoes("inactive");
    expect(vault.isOpen()).toBe(true);
    await appGoes("active");
    expect(inAppExcursion()).toBe(false);
    expect(closes).toEqual([]);
  });
});

describe("an excursion is the app's own, and ends with what ends it", () => {
  it("a hand-off made while the app is behind (answered from a notification) is no excursion", async () => {
    const vault = await wiredOpenVault();
    await appGoes("background");
    expect(vault.isOpen()).toBe(false);
    beginAppExcursion("share");
    expect(inAppExcursion()).toBe(false);
    expect(vault.isOpen()).toBe(false);
  });

  it("an unlock while still in the picker opens nothing behind: the lock ended the excursion", async () => {
    const vault = await wiredOpenVault();
    beginAppExcursion("picker");
    await appGoes("background");
    stub.__screen(false);
    stub.__keyguard(true);
    expect(inAppExcursion()).toBe(false);
    stub.__screen(true);
    stub.__userPresent();
    await flush();
    expect(vault.isOpen()).toBe(false);
  });

  it("a hand-off that fails, or answers with the app in front, ends the excursion", async () => {
    await wiredOpenVault();
    await expect(
      runAppHandOff("picker", async () => {
        throw new Error("no picker");
      }),
    ).rejects.toThrow("no picker");
    expect(inAppExcursion()).toBe(false);
    await runAppHandOff("share", async () => "dismissed");
    expect(inAppExcursion()).toBe(false);
  });

  it("a hand-off answered while another excursion runs ends only its own", async () => {
    const vault = await wiredOpenVault();
    beginAppExcursion("picker");
    await runAppHandOff("permission", async () => true);
    // MUTATION: whatever excursion is current ended — the picker's is ended by the prompt.
    expect(inAppExcursion()).toBe(true);
    await appGoes("background");
    expect(vault.isOpen()).toBe(true);
  });

  for (const kind of ["browser", "settings"] as const) {
    it(`a launch into another app (${kind}) holds nothing: closed at the leave, read at the return`, async () => {
      const vault = await wiredOpenVault();
      await runAppHandOff(kind, async () => true, { launch: true });
      beginAppExcursion(kind);
      // MUTATION: launch kinds held — the key stays in memory while the user is in the browser.
      expect(inAppExcursion()).toBe(false);
      await appGoes("background");
      expect(vault.isOpen()).toBe(false);
      expect(closes).toEqual(["background"]);
      await appGoes("active");
      expect(vault.isOpen()).toBe(true);
    });
  }

  it("a lock during a picker closes at once, the excursion ended with it", async () => {
    const vault = await wiredOpenVault();
    beginAppExcursion("picker");
    await appGoes("background");
    stub.__keyguard(true);
    stub.__screen(false);
    expect(vault.isOpen()).toBe(false);
    expect(inAppExcursion()).toBe(false);
    stub.__screen(true);
    stub.__keyguard(false);
    await flush();
  });

  it("past the grace, an excursion behind holds only with OS time", async () => {
    const vault = await wiredOpenVault();
    mockBackground.refuse = true;
    beginAppExcursion("picker");
    await appGoes("background");
    jest.advanceTimersByTime(EXCURSION_LEAVE_GRACE_MS);
    await flush();
    expect(inAppExcursion()).toBe(false);
    expect(vault.isOpen()).toBe(false);
  });

  it("past the grace, one not behind (a sheet still up, inactive) is over: it holds nothing", async () => {
    await wiredOpenVault();
    beginAppExcursion("share");
    await appGoes("inactive");
    jest.advanceTimersByTime(EXCURSION_LEAVE_GRACE_MS);
    await flush();
    // MUTATION: ended only when in front — an inactive one held the vault on.
    expect(inAppExcursion()).toBe(false);
  });

  it("never two renewal chains: two leaves before the first time arrives ask once", async () => {
    await wiredOpenVault();
    beginAppExcursion("picker");
    mockAppState.currentState = "background";
    for (const fn of [...mockAppState.listeners]) fn("background");
    mockAppState.currentState = "inactive";
    for (const fn of [...mockAppState.listeners]) fn("inactive");
    mockAppState.currentState = "background";
    for (const fn of [...mockAppState.listeners]) fn("background");
    await flush();
    expect(mockBackground.begins).toBe(1);
  });
});

describe("every hand-off the app makes marks its excursion (sources)", () => {
  const SRC = join(__dirname, "../../src");
  const walk = (d: string): string[] =>
    readdirSync(d).flatMap(n => {
      const p = join(d, n);
      return statSync(p).isDirectory() ? walk(p) : [p];
    });
  const HAND_OFF =
    /\b(ImagePicker\.launchImageLibraryAsync|ImagePicker\.launchCameraAsync|DocumentPicker\.getDocumentAsync|Sharing\.shareAsync|Share\.share|Linking\.openURL|Linking\.openSettings|linking\.openSettings|requestPermissionsAsync|requestRecordingPermissionsAsync|requestCameraPermissionsAsync)\(/;

  it("each call is inside a suppressed hand-off, `runAppHandOff`, or right after `beginAppExcursion`", () => {
    const unmarked: string[] = [];
    for (const file of walk(SRC).filter(p => /\.(ts|tsx)$/.test(p))) {
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, i) => {
        if (!HAND_OFF.test(line) || /^\s*(\/\/|\*)/.test(line)) return;
        const before = lines.slice(Math.max(0, i - 3), i + 1).join("\n");
        if (/suppressWhile\(|beginAppExcursion\(|runAppHandOff\(/.test(before)) return;
        unmarked.push(`${file.slice(SRC.length + 1)}:${i + 1}`);
      });
    }
    expect(unmarked).toEqual([]);
  });

  it("a suppressed hand-off (pickers, camera, documents, share) marks its excursion", () => {
    const hook = readFileSync(join(SRC, "shared/hooks/useLockSuppressed.ts"), "utf8");
    expect(hook).toMatch(/return await runAppHandOff\(kind, handOff, opts\);/);
  });
});
