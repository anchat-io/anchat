/**
 * The app lock reads where the app is from a source that misses nothing.
 *
 * On Android React Native's AppState drops events while the react instance is
 * re-attached (facebook/react-native#32720): a dropped `active` after a picker
 * left the lock believing the app was still away, and the next real leave was
 * never recorded. The lock now reads the process's own visibility there, from
 * the native module — and a build without it is refused, not quietly served the
 * stream that drops events.
 */

const mockNative = {
  visible: true as boolean | null,
  listener: null as ((visible: boolean) => void) | null,
};
jest.mock(
  "anchat-ntfy",
  () => ({
    isNtfyAppVisible: () => mockNative.visible,
    addNtfyAppVisibilityListener: (l: (visible: boolean) => void) => {
      if (mockNative.visible === null) return null;
      mockNative.listener = l;
      return () => {
        mockNative.listener = null;
      };
    },
  }),
  { virtual: true },
);

const mockRn = {
  os: "android",
  appState: "active",
  appStateListener: null as ((s: string) => void) | null,
};
jest.mock("react-native", () => ({
  Platform: {
    get OS() {
      return mockRn.os;
    },
  },
  AppState: {
    get currentState() {
      return mockRn.appState;
    },
    addEventListener: (_e: string, l: (s: string) => void) => {
      mockRn.appStateListener = l;
      return { remove: () => (mockRn.appStateListener = null) };
    },
  },
}));

import {
  currentLockAppState,
  subscribeLockAppState,
} from "@/features/auth/appLock/lockAppStateSource";

beforeEach(() => {
  mockNative.visible = true;
  mockNative.listener = null;
  mockRn.os = "android";
  mockRn.appState = "active";
});

describe("on Android", () => {
  it("reads the process's visibility, not React Native's AppState", () => {
    // AppState says background — the stale value a dropped event leaves.
    mockRn.appState = "background";
    mockNative.visible = true;
    expect(currentLockAppState()).toBe("active");

    mockNative.visible = false;
    expect(currentLockAppState()).toBe("background");
  });

  it("hears every change from the native source", () => {
    const heard: string[] = [];
    const dispose = subscribeLockAppState(s => heard.push(s));

    mockNative.listener!(false);
    mockNative.listener!(true);
    expect(heard).toEqual(["background", "active"]);

    dispose();
    expect(mockNative.listener).toBeNull();
  });

  it("refuses a build without the native source rather than fall back", () => {
    mockNative.visible = null;
    expect(() => currentLockAppState()).toThrow(/rebuild the app/);
    expect(() => subscribeLockAppState(() => undefined)).toThrow(/rebuild the app/);
  });
});

describe("on iOS", () => {
  it("uses AppState, whose inactive the rule is written around", () => {
    mockRn.os = "ios";
    mockRn.appState = "inactive";
    expect(currentLockAppState()).toBe("inactive");

    const heard: string[] = [];
    subscribeLockAppState(s => heard.push(s));
    mockRn.appStateListener!("background");
    expect(heard).toEqual(["background"]);
  });
});
