/**
 * The trial welcome: queued by the claim, durable, shown on the
 * chat list once the permissions step is over and nothing covers the app, and
 * cleared by "Got it".
 */
import * as fs from "fs";
import * as path from "path";

jest.mock("expo-file-system/legacy", () => require("../helpers/memoryFs").memoryFs());
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  permissionsSetupKey,
  isPermissionsSetupDone,
  markPermissionsSetupDone,
  subscribePermissionsSetupMark,
} from "@/features/permissions/setupMark";
import { purgeWalletArtifacts } from "@/features/settings/services/walletArtifacts";
import { keptBySignOut } from "@/features/settings/services/logoutKeptStorage";
import {
  PendingWelcomeCorruptError,
  dismissWelcome,
  queueTrialWelcome,
  readPendingWelcome,
  readPendingWelcomeOrErase,
  subscribePendingWelcome,
  tellDeviceUsedOnce,
  type PendingWelcome,
  type WelcomeStorage,
} from "@/features/subscription/trialWelcome/pendingWelcome";
import {
  isChatListRoute,
  trialWelcomeVerdict,
  type WelcomeInput,
} from "@/features/subscription/trialWelcome/trialWelcomeDecision";
import { welcomeCopy } from "@/features/subscription/trialWelcome/welcomeCopy";
import { tierPerks } from "@/features/subscription/tierPerks";

function disk() {
  const items = new Map<string, string>();
  const storage: WelcomeStorage = {
    getItem: async k => items.get(k) ?? null,
    setItem: async (k, v) => void items.set(k, v),
    removeItem: async k => void items.delete(k),
  };
  return { items, storage };
}

const TRIAL: PendingWelcome = { kind: "trial", tier: "PREMIUM", days: 7 };
const READY: WelcomeInput = {
  pending: TRIAL,
  deviceServing: true,
  covered: false,
  callActive: false,
  onChatList: true,
  permissionsDone: true,
};

describe("the pending welcome", () => {
  it("survives a restart: a new reader of the same storage finds it", async () => {
    const { storage } = disk();
    await queueTrialWelcome("r1", { tier: "VIP", days: 30 }, storage);
    // MUTATION: held in memory only — an app killed before the chat list loses the welcome.
    expect(await readPendingWelcome("r1", storage)).toEqual({
      kind: "trial",
      tier: "VIP",
      days: 30,
    });
  });

  it("is per account", async () => {
    const { storage } = disk();
    await queueTrialWelcome("r1", { tier: "VIP", days: 30 }, storage);
    expect(await readPendingWelcome("r2", storage)).toBeNull();
  });

  it("a value this app did not write throws, never reads as nothing", async () => {
    const { items, storage } = disk();
    items.set("@anchat_trial_welcome_pending_r1", '{"kind":"trial","tier":"FREE","days":7}');
    await expect(readPendingWelcome("r1", storage)).rejects.toBeInstanceOf(
      PendingWelcomeCorruptError,
    );
    items.set("@anchat_trial_welcome_pending_r1", "not json");
    await expect(readPendingWelcome("r1", storage)).rejects.toBeInstanceOf(
      PendingWelcomeCorruptError,
    );
  });

  it('"Got it" clears it, and tells the reactive reader', async () => {
    const { storage } = disk();
    const seen = jest.fn();
    const off = subscribePendingWelcome(seen);
    await queueTrialWelcome("r1", { tier: "PREMIUM", days: 7 }, storage);
    await dismissWelcome("r1", TRIAL, storage);
    off();
    // MUTATION: not removed — the welcome returns at every launch.
    expect(await readPendingWelcome("r1", storage)).toBeNull();
    expect(seen).toHaveBeenCalledTimes(2);
  });

  it("the device-used notice writes its mark on dismiss, not before", async () => {
    const { items, storage } = disk();
    await tellDeviceUsedOnce("r1", { storage });
    // MUTATION: the mark written when queued — a notice that was never seen is "told".
    expect([...items.keys()].some(k => k.includes("device_used_told"))).toBe(false);
    await dismissWelcome("r1", { kind: "device_used" }, storage);
    expect([...items.keys()].some(k => k.includes("device_used_told_r1"))).toBe(true);
    expect(await tellDeviceUsedOnce("r1", { storage })).toBe(false);
  });

  it("a trial's dismissal writes no told mark", async () => {
    const { items, storage } = disk();
    await dismissWelcome("r1", TRIAL, storage);
    expect(items.size).toBe(0);
  });
});

describe("the account erase", () => {
  const PENDING = "@anchat_trial_welcome_pending_";
  const TOLD = "@anchat_trial_device_used_told_";

  it("takes this account's welcome and told mark, and no other account's", async () => {
    for (const root of ["gone", "stays"]) {
      await queueTrialWelcome(root, { tier: "VIP", days: 30 }, AsyncStorage);
      await AsyncStorage.setItem(`${TOLD}${root}`, "1");
    }
    await purgeWalletArtifacts("gone");
    // MUTATION: the step missing from purgeWalletArtifacts — Forget, Vanish and a
    // removal leave the welcome of an account that is no longer on the phone.
    expect(await AsyncStorage.getItem(`${PENDING}gone`)).toBeNull();
    expect(await AsyncStorage.getItem(`${TOLD}gone`)).toBeNull();
    expect(await AsyncStorage.getItem(`${PENDING}stays`)).not.toBeNull();
    expect(await AsyncStorage.getItem(`${TOLD}stays`)).not.toBeNull();
    await AsyncStorage.multiRemove([`${PENDING}stays`, `${TOLD}stays`]);
  });

  it("a sign-out keeps them, and the vanish sweep spares the other accounts'", () => {
    // MUTATION: swept by a sign-out — a welcome nobody saw is lost by logging out.
    expect(keptBySignOut(`${PENDING}any`)).toBe(true);
    expect(keptBySignOut(`${TOLD}any`)).toBe(true);
    const vanish = fs.readFileSync(
      path.join(__dirname, "../../src/features/settings/services/vanishUserService.ts"),
      "utf8",
    );
    expect(vanish).toContain("PENDING_WELCOME_PREFIX,");
    expect(vanish).toContain("DEVICE_USED_TOLD_PREFIX,");
  });
});

describe("when it shows", () => {
  it("shows on the chat list, with the permissions step over and nothing on top", () => {
    expect(trialWelcomeVerdict(READY)).toEqual({ show: true, welcome: TRIAL });
  });

  it.each([
    ["nothing_pending", { pending: null }],
    ["device_not_serving", { deviceServing: false }],
    ["covered", { covered: true }],
    ["call_active", { callActive: true }],
    ["not_on_chat_list", { onChatList: false }],
    ["permissions_pending", { permissionsDone: false }],
  ] as const)("stays down: %s", (reason, over) => {
    // MUTATION: the condition not checked — the welcome over onboarding, a cover or a call.
    expect(trialWelcomeVerdict({ ...READY, ...over })).toEqual({ show: false, reason });
  });
});

describe("the chat list route", () => {
  it("is the tab group's index and nothing else, whatever the pathname says", () => {
    // MUTATION: the pathname — `app/index.tsx` (the entry redirect) is "/" too.
    expect(isChatListRoute(["(tabs)"])).toBe(true);
    expect(isChatListRoute([])).toBe(false);
    expect(isChatListRoute(["(tabs)", "friends"])).toBe(false);
    expect(isChatListRoute(["(tabs)", "settings"])).toBe(false);
    expect(isChatListRoute(["chat", "[id]"])).toBe(false);
    expect(isChatListRoute(["login"])).toBe(false);
  });
});

describe("an unreadable pending welcome", () => {
  it("is logged once, erased on purpose, and read as nothing from then on", async () => {
    const { items, storage } = disk();
    const { logger } = jest.requireMock("@/infrastructure/logger");
    logger.error.mockClear();
    logger.warn.mockClear();
    items.set("@anchat_trial_welcome_pending_r1", "garbage");
    expect(await readPendingWelcomeOrErase("r1", storage)).toBeNull();
    // MUTATION: left in place — logged again at every launch.
    expect(items.has("@anchat_trial_welcome_pending_r1")).toBe(false);
    expect(logger.error).toHaveBeenCalledWith("trial.welcome_unreadable", expect.anything());
    expect(logger.warn).toHaveBeenCalledWith("trial.welcome_unreadable_erased");
    expect(await readPendingWelcomeOrErase("r1", storage)).toBeNull();
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it("a storage that cannot be read is not erased: it throws", async () => {
    const broken = {
      getItem: async () => {
        throw new Error("io");
      },
      removeItem: jest.fn(),
    };
    await expect(readPendingWelcomeOrErase("r1", broken)).rejects.toThrow("io");
    expect(broken.removeItem).not.toHaveBeenCalled();
  });
});

// The permissions mark itself is held by permission-setup-gate.test.ts (its owner).

describe("the list's own scroll bar", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { scrollThumb } = require("@/features/subscription/trialWelcome/scrollThumb");
  it("is drawn only when the list is longer than its box, and travels with the scroll", () => {
    expect(scrollThumb(340, 300, 0)).toBeNull();
    expect(scrollThumb(0, 600, 0)).toBeNull();
    const top = scrollThumb(340, 680, 0);
    const bottom = scrollThumb(340, 680, 340);
    expect(top).toEqual({ height: 170, top: 0 });
    // MUTATION: a thumb that does not move, or overshoots the track.
    expect(bottom).toEqual({ height: 170, top: 170 });
    expect(scrollThumb(340, 680, 9999)?.top).toBe(170);
    expect(scrollThumb(340, 100000, 0)?.height).toBe(28);
  });
});

describe("what it says", () => {
  it("names the tier, the days and what the tier unlocks", () => {
    const copy = welcomeCopy({ kind: "trial", tier: "VIP", days: 30 });
    expect(copy.title).toBe("VIP free for 30 days");
    expect(copy.badgeTier).toBe("VIP");
    expect(copy.sections.flatMap(section => section.perks)).toEqual(tierPerks("VIP"));
    expect(copy.sections.map(section => section.heading)).toEqual(["Privacy", "VIP also unlocks"]);
    expect(welcomeCopy({ kind: "trial", tier: "PREMIUM", days: 1 }).title).toBe(
      "Premium free for 1 day",
    );
  });

  it("the device-used notice has no badge and its errorMessages words", () => {
    const copy = welcomeCopy({ kind: "device_used" });
    expect(copy.badgeTier).toBeNull();
    expect(copy.body).toContain("PREM-001");
    expect(copy.sections).toEqual([]);
  });
});

describe("the permissions step answered under the chat list", () => {
  const ROOT = "root-welcome";
  afterEach(() => AsyncStorage.removeItem(permissionsSetupKey(ROOT)));

  it("tells a reader that asked before, once the account's mark is written", async () => {
    // The welcome asked while the step was still up: "not done".
    expect(await isPermissionsSetupDone(ROOT)).toBe(false);
    const seen: boolean[] = [];
    const off = subscribePermissionsSetupMark(() => {
      void isPermissionsSetupDone(ROOT).then(done => seen.push(done));
    });
    await markPermissionsSetupDone(ROOT);
    await Promise.resolve();
    off();
    // MUTATION: notify before the write lands → the re-read still says false.
    expect(seen).toEqual([true]);
  });

  it("the welcome reads the mark of the account it is judged for, again when the step writes it", () => {
    const src = fs.readFileSync(
      path.join(__dirname, "../../src/features/subscription/trialWelcome/useTrialWelcome.ts"),
      "utf8",
    );
    // MUTATION: drop the subscription → the welcome waits for a route change.
    expect(src).toContain("subscribePermissionsSetupMark(");
    // MUTATION: the install's mark — a second account's welcome reads the first one's step.
    expect(src).toContain("isPermissionsSetupDone(rootId)");
    expect(src).toContain("usePermissionsDone(otherwiseReady, rootId ?? null)");
  });
});

describe("wiring", () => {
  const read = (p: string) => fs.readFileSync(path.join(__dirname, "../../src", p), "utf8");

  it("the claim queues the welcome and never raises a system alert", () => {
    const src = read("providers/useTrialClaim.ts");
    // MUTATION: Alert.alert back in the claim — the plain system dialog over the onboarding.
    expect(src).not.toMatch(/\bAlert\b|showAlert/);
    expect(src).toContain("queueTrialWelcome");
    expect(src).toContain("tellDeviceUsedOnce");
    // A welcome that cannot be queued is its own failure, not the claim's.
    expect(src).toContain("trial.welcome_queue_failed");
  });

  it("the sheet is the same on both platforms and white is never text on colour", () => {
    for (const f of [
      "features/subscription/components/TrialWelcomeSheet.tsx",
      "features/subscription/trialWelcome/welcomeCopy.ts",
      "features/subscription/trialWelcome/useTrialWelcome.ts",
    ]) {
      const src = read(f);
      expect(src).not.toMatch(/Platform\./);
      expect(src).not.toMatch(/#fff|#ffffff|"white"/i);
    }
  });

  it("the account and the welcome's account come from one auth snapshot, and the route from segments", () => {
    const src = read("features/subscription/trialWelcome/useTrialWelcome.ts");
    expect(src).toMatch(/const \{ userId, rootId, status \} = useSyncExternalStore/);
    expect(src).toContain("useSegments");
    expect(src).not.toContain("usePathname");
  });

  it("is mounted by one line in the root layout", () => {
    const lines = read("app/_layout.tsx")
      .split("\n")
      .filter(l => l.includes("<TrialWelcomeHost"));
    expect(lines.map(l => l.trim())).toEqual(["<TrialWelcomeHost />"]);
  });
});
