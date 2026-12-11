/**
 * The permissions module is the one owner of permission
 * state.
 *
 *   - `status` reads and never shows an OS prompt;
 *   - `request` is the only call that does, and not for a permission held;
 *   - `obtain` / `ensureGranted` (the action-time flow): held → straight
 *     through, never asked → the prompt now, refused → our sheet;
 *   - `explainDenied` opens Settings from its button;
 *   - the foreground re-check publishes a change made in Settings.
 */

type Answer = { status: string; canAskAgain: boolean };

const mockApp = {
  platform: "ios",
  appState: "active",
  appStateHandlers: new Set<(next: string) => void>(),
  openSettings: jest.fn(async () => undefined),
  alerts: [] as Array<{
    title: string;
    message?: string;
    buttons?: Array<{ text: string; onPress?: () => void }>;
  }>,
};
const mockOs = {
  // what the OS answers when asked, and the prompts shown so far
  notifications: { status: "undetermined", canAskAgain: true } as Answer,
  microphone: { status: "undetermined", canAskAgain: true } as Answer,
  camera: { status: "undetermined", canAskAgain: true } as Answer,
  photos: { status: "undetermined", canAskAgain: true } as Answer,
  // the answer a prompt will get
  afterPrompt: {} as Record<string, Answer>,
  prompts: [] as string[],
  fullScreenIntent: false,
  battery: false,
};

jest.mock("react-native", () => ({
  Platform: {
    get OS() {
      return mockApp.platform;
    },
  },
  AppState: {
    get currentState() {
      return mockApp.appState;
    },
    addEventListener: (_type: string, handler: (next: string) => void) => {
      mockApp.appStateHandlers.add(handler);
      return { remove: () => mockApp.appStateHandlers.delete(handler) };
    },
  },
  Linking: { openSettings: (...a: unknown[]) => (mockApp.openSettings as jest.Mock)(...a) },
}));
jest.mock("@/shared/alert", () => ({
  showAlert: (title: string, message?: string, buttons?: never) =>
    mockApp.alerts.push({ title, message, buttons }),
}));
const mockPrompt = (key: keyof typeof mockOs, shown: string) => async () => {
  mockOs.prompts.push(shown);
  const next = mockOs.afterPrompt[shown];
  if (next) (mockOs as unknown as Record<string, Answer>)[key as string] = next;
  return (mockOs as unknown as Record<string, Answer>)[key as string];
};
jest.mock("expo-notifications", () => ({
  getPermissionsAsync: async () => mockOs.notifications,
  requestPermissionsAsync: mockPrompt("notifications", "notifications"),
}));
jest.mock("expo-audio", () => ({
  getRecordingPermissionsAsync: async () => mockOs.microphone,
  requestRecordingPermissionsAsync: mockPrompt("microphone", "microphone"),
}));
jest.mock("expo-image-picker", () => ({
  getCameraPermissionsAsync: async () => mockOs.camera,
  requestCameraPermissionsAsync: mockPrompt("camera", "camera"),
}));
jest.mock("expo-media-library", () => ({
  getPermissionsAsync: async () => mockOs.photos,
  requestPermissionsAsync: mockPrompt("photos", "photosSave"),
}));
jest.mock("anchat-ntfy", () => ({
  canNtfyUseFullScreenIntent: async () => mockOs.fullScreenIntent,
  requestNtfyUseFullScreenIntent: async () => {
    mockOs.prompts.push("fullScreenIntent");
  },
  isNtfyIgnoringBatteryOptimizations: async () => mockOs.battery,
  requestNtfyIgnoreBatteryOptimizations: async () => {
    mockOs.prompts.push("batteryOptimization");
  },
}));

const undetermined: Answer = { status: "undetermined", canAskAgain: true };
const granted: Answer = { status: "granted", canAskAgain: true };
const refusedForGood: Answer = { status: "denied", canAskAgain: false };

type Permissions = typeof import("@/infrastructure/permissions");
let permissions: Permissions;

beforeEach(() => {
  jest.resetModules();
  mockApp.platform = "ios";
  mockApp.appState = "active";
  mockApp.appStateHandlers.clear();
  mockApp.alerts.length = 0;
  mockOs.notifications = mockOs.microphone = mockOs.camera = mockOs.photos = undetermined;
  mockOs.afterPrompt = {};
  mockOs.prompts.length = 0;
  mockOs.fullScreenIntent = false;
  mockOs.battery = false;
  permissions = require("@/infrastructure/permissions");
});

describe("status reads, it never asks", () => {
  it("a permission never asked is 'undetermined' and no prompt is shown", async () => {
    expect(await permissions.status("microphone")).toEqual({ state: "undetermined" });
    expect(mockOs.prompts).toEqual([]);
  });

  it("refused for good is 'denied' with canAskAgain false, still no prompt", async () => {
    mockOs.camera = refusedForGood;
    expect(await permissions.status("camera")).toEqual({ state: "denied", canAskAgain: false });
    expect(mockOs.prompts).toEqual([]);
  });

  it("reading every kind spends no prompt", async () => {
    for (const kind of permissions.PERMISSION_KINDS) await permissions.status(kind);
    expect(mockOs.prompts).toEqual([]);
  });

  it("the Android-only accesses do not exist on iOS", async () => {
    expect(await permissions.status("fullScreenIntent")).toEqual({ state: "unavailable" });
    expect(await permissions.status("batteryOptimization")).toEqual({ state: "unavailable" });
  });

  it("on Android they are read from the native module", async () => {
    mockApp.platform = "android";
    expect(await permissions.status("fullScreenIntent")).toEqual({
      state: "denied",
      canAskAgain: true,
    });
    mockOs.battery = true;
    expect(await permissions.status("batteryOptimization")).toEqual({ state: "granted" });
  });
});

describe("request is the only call that prompts", () => {
  it("request shows the OS prompt once and returns its answer", async () => {
    mockOs.afterPrompt.microphone = granted;
    expect(await permissions.request("microphone")).toEqual({ state: "granted" });
    expect(mockOs.prompts).toEqual(["microphone"]);
  });

  for (const answer of [granted, refusedForGood]) {
    it(`a request the OS answers with no prompt leaves no excursion standing (${answer.status})`, async () => {
      mockOs.afterPrompt.microphone = answer;
      await permissions.request("microphone");
      const { inAppExcursion } = require("@/infrastructure/lifecycle/appExcursion");
      // MUTATION: a bare excursion begun before the request — it stands for its whole grace,
      // and Home inside it holds the vault open behind.
      expect(inAppExcursion()).toBe(false);
    });
  }

  it("a permission already held is not asked again", async () => {
    mockOs.microphone = granted;
    expect(await permissions.request("microphone")).toEqual({ state: "granted" });
    expect(mockOs.prompts).toEqual([]);
  });
});

describe("the action-time flow", () => {
  it("granted → straight through, no prompt, no sheet", async () => {
    mockOs.camera = granted;
    expect(await permissions.ensureGranted("camera")).toBe(true);
    expect(mockOs.prompts).toEqual([]);
    expect(mockApp.alerts).toEqual([]);
  });

  it("never asked → the prompt at the action; allowed, no sheet", async () => {
    mockOs.afterPrompt.camera = granted;
    expect(await permissions.ensureGranted("camera")).toBe(true);
    expect(mockOs.prompts).toEqual(["camera"]);
    expect(mockApp.alerts).toEqual([]);
  });

  it("never asked, refused in the prompt → our sheet, and the action stops", async () => {
    mockOs.afterPrompt.microphone = refusedForGood;
    expect(await permissions.ensureGranted("microphone")).toBe(false);
    expect(mockOs.prompts).toEqual(["microphone"]);
    expect(mockApp.alerts).toHaveLength(1);
    expect(mockApp.alerts[0].message).toContain("AnChat needs the microphone to record");
  });

  it("refused before → our sheet at once, the OS is not asked", async () => {
    mockOs.photos = refusedForGood;
    expect(await permissions.ensureGranted("photosSave")).toBe(false);
    expect(mockOs.prompts).toEqual([]);
    expect(mockApp.alerts).toHaveLength(1);
  });

  it("refused once but the OS can ask again (Android's second prompt) → the prompt, then through", async () => {
    mockOs.microphone = { status: "denied", canAskAgain: true };
    mockOs.afterPrompt.microphone = granted;
    expect(await permissions.ensureGranted("microphone")).toBe(true);
    expect(mockOs.prompts).toEqual(["microphone"]);
    expect(mockApp.alerts).toEqual([]);
  });

  it("refused again at the second prompt → our sheet", async () => {
    mockOs.microphone = { status: "denied", canAskAgain: true };
    mockOs.afterPrompt.microphone = refusedForGood;
    expect(await permissions.ensureGranted("microphone")).toBe(false);
    expect(mockOs.prompts).toEqual(["microphone"]);
    expect(mockApp.alerts).toHaveLength(1);
  });

  it("obtain never shows a sheet (a call carries the refusal to its overlay)", async () => {
    mockOs.microphone = refusedForGood;
    expect(await permissions.obtain("microphone")).toEqual({ state: "denied", canAskAgain: false });
    expect(mockApp.alerts).toEqual([]);
  });

  it("a kind this platform lacks is a loud error, not a silent false", async () => {
    await expect(permissions.ensureGranted("fullScreenIntent")).rejects.toThrow(
      /does not exist on this platform/,
    );
  });
});

describe("explainDenied", () => {
  it("the sheet's Open Settings button opens the app's OS settings", () => {
    permissions.explainDenied("camera");
    const [sheet] = mockApp.alerts;
    expect(sheet.buttons?.map(b => b.text)).toEqual(["Not now", "Open Settings"]);
    sheet.buttons?.[1].onPress?.();
    expect(mockApp.openSettings).toHaveBeenCalledTimes(1);
  });

  it("'Not now' opens nothing", () => {
    permissions.explainDenied("camera");
    expect(mockApp.alerts[0].buttons?.[0].onPress).toBeUndefined();
    expect(mockApp.openSettings).not.toHaveBeenCalled();
  });

  it("the lock-screen sheet goes to its own system page, not the app page", async () => {
    mockApp.platform = "android";
    permissions.explainDenied("fullScreenIntent");
    mockApp.alerts[0].buttons?.[1].onPress?.();
    await new Promise(resolve => setImmediate(resolve));
    expect(mockOs.prompts).toEqual(["fullScreenIntent"]);
    expect(mockApp.openSettings).not.toHaveBeenCalled();
  });
});

describe("the foreground re-check", () => {
  const foreground = () => mockApp.appStateHandlers.forEach(h => h("active"));
  const settled = () => new Promise(resolve => setImmediate(resolve));

  it("a permission granted in Settings is published when the app returns", async () => {
    await permissions.status("notifications"); // the baseline: undetermined
    const seen: unknown[] = [];
    permissions.subscribePermissionChanges(change => seen.push(change));
    mockOs.notifications = granted;

    foreground();
    await settled();

    expect(seen).toEqual([{ kind: "notifications", status: { state: "granted" } }]);
  });

  it("nothing changed, nothing published", async () => {
    await permissions.status("notifications");
    const seen: unknown[] = [];
    permissions.subscribePermissionChanges(change => seen.push(change));

    foreground();
    await settled();

    expect(seen).toEqual([]);
  });

  it("a request publishes its own result", async () => {
    const seen: unknown[] = [];
    permissions.subscribePermissionChanges(change => seen.push(change));
    mockOs.afterPrompt.notifications = granted;

    await permissions.request("notifications");

    expect(seen).toEqual([{ kind: "notifications", status: { state: "granted" } }]);
  });

  it("the watch exists only while someone listens", () => {
    expect(mockApp.appStateHandlers.size).toBe(0);
    const off = permissions.subscribePermissionChanges(() => undefined);
    expect(mockApp.appStateHandlers.size).toBe(1);
    off();
    expect(mockApp.appStateHandlers.size).toBe(0);
  });
});

describe("App Lock stays quiet while a system prompt is up", () => {
  const flag = (initial: boolean) => {
    const state = { value: initial, trail: [] as boolean[] };
    const off = permissions.registerBackgroundLockGuard({
      get: () => state.value,
      set: next => {
        state.value = next;
        state.trail.push(next);
      },
    });
    return { state, off };
  };

  it("the lock is suppressed for exactly the prompt, then put back", async () => {
    const { state } = flag(false);
    let during: boolean | null = null;
    mockOs.afterPrompt.camera = granted;
    const original = mockOs.afterPrompt;
    Object.defineProperty(mockOs.afterPrompt, "camera", {
      configurable: true,
      get: () => {
        during = state.value; // read while the prompt is being answered
        return granted;
      },
    });

    await permissions.request("camera");

    mockOs.afterPrompt = original;
    expect(during).toBe(true);
    expect(state.trail).toEqual([true, false]);
  });

  it("a caller's own suppression survives the prompt (the voice memo keeps it)", async () => {
    const { state } = flag(true);
    mockOs.afterPrompt.microphone = granted;
    await permissions.ensureGranted("microphone");
    expect(state.value).toBe(true);
  });

  it("reading a status suppresses nothing, and a held permission shows no prompt to guard", async () => {
    const { state } = flag(false);
    mockOs.microphone = granted;
    await permissions.status("microphone");
    await permissions.request("microphone");
    expect(state.trail).toEqual([]);
  });

  it("the lock is put back when the prompt throws", async () => {
    const { state } = flag(false);
    mockOs.afterPrompt.camera = granted;
    jest.spyOn(console, "error").mockImplementation(() => {});
    const original = mockOs.afterPrompt;
    Object.defineProperty(mockOs.afterPrompt, "camera", {
      configurable: true,
      get: () => {
        throw new Error("prompt failed");
      },
    });
    await expect(permissions.request("camera")).rejects.toThrow("prompt failed");
    mockOs.afterPrompt = original;
    expect(state.value).toBe(false);
  });

  it("the BiometricAuth provider registers its flag", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const source = require("node:fs").readFileSync(
      require("node:path").join(__dirname, "..", "..", "src/providers/BiometricAuthContext.tsx"),
      "utf8",
    );
    expect(source).toMatch(
      /registerBackgroundLockGuard\(\{\s*get: \(\) => backgroundLockSuppressedRef\.current/,
    );
  });
});
