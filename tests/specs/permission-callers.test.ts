/**
 * Every caller that needs a permission goes through the
 * permissions module, and each behaves the same at its action:
 *
 *   undetermined → the OS prompt at the action;
 *   denied       → our sheet (with the way into Settings), the action stops;
 *   granted      → straight through.
 *
 * Callers that need a renderer (ChatInput, useAttachmentPicker, the scanner, the
 * call overlay) are pinned by source; the ones with plain functions
 * (saveMediaToPhotos, the call media gate, the push token) are run.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Answer = { status: string; canAskAgain: boolean };
const undetermined: Answer = { status: "undetermined", canAskAgain: true };
const granted: Answer = { status: "granted", canAskAgain: true };
const refusedForGood: Answer = { status: "denied", canAskAgain: false };

const mockOs = {
  microphone: undetermined as Answer,
  camera: undetermined as Answer,
  photos: undetermined as Answer,
  notifications: undetermined as Answer,
  afterPrompt: {} as Record<string, Answer>,
  prompts: [] as string[],
  saved: [] as string[],
  alerts: [] as string[],
  tokenCalls: 0,
};

const mockAsk = (key: "microphone" | "camera" | "photos" | "notifications") => async () => {
  mockOs.prompts.push(key);
  const next = mockOs.afterPrompt[key];
  if (next) mockOs[key] = next;
  return mockOs[key];
};

jest.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AppState: { addEventListener: () => ({ remove: () => undefined }) },
  Linking: { openSettings: async () => undefined },
}));
jest.mock("@/shared/alert", () => ({
  showAlert: (title: string) => mockOs.alerts.push(title),
}));
jest.mock("expo-audio", () => ({
  getRecordingPermissionsAsync: async () => mockOs.microphone,
  requestRecordingPermissionsAsync: mockAsk("microphone"),
}));
jest.mock("expo-image-picker", () => ({
  getCameraPermissionsAsync: async () => mockOs.camera,
  requestCameraPermissionsAsync: mockAsk("camera"),
}));
jest.mock("expo-media-library", () => ({
  getPermissionsAsync: async () => mockOs.photos,
  requestPermissionsAsync: mockAsk("photos"),
}));
// The save is the legacy entry's (the root one throws at run time since Expo SDK 57).
jest.mock("expo-media-library/legacy", () => ({
  saveToLibraryAsync: async (uri: string) => {
    mockOs.saved.push(uri);
  },
}));
jest.mock("expo-notifications", () => ({
  getPermissionsAsync: async () => mockOs.notifications,
  requestPermissionsAsync: mockAsk("notifications"),
  getDevicePushTokenAsync: async () => {
    mockOs.tokenCalls += 1;
    return { type: "ios", data: "apns-token" };
  },
}));
jest.mock("expo-device", () => ({ isDevice: true }));
jest.mock("anchat-ntfy", () => ({ setNtfyActiveConversation: async () => undefined }));
jest.mock("@/shared/mediaFilename", () => ({
  copyWithFriendlyFilename: async (uri: string) => ({ uri, discard: async () => undefined }),
}));
jest.mock("react-native-webrtc", () => ({
  MediaStream: class {},
  RTCPeerConnection: class {},
  RTCSessionDescription: class {},
  RTCIceCandidate: class {},
  mediaDevices: {},
}));

beforeEach(() => {
  jest.resetModules();
  mockOs.microphone = mockOs.camera = mockOs.photos = mockOs.notifications = undetermined;
  mockOs.afterPrompt = {};
  mockOs.prompts.length = 0;
  mockOs.saved.length = 0;
  mockOs.alerts.length = 0;
  mockOs.tokenCalls = 0;
});

describe("saving to Photos", () => {
  const save = () =>
    require("@/shared/saveToPhotos").saveMediaToPhotos("file:///a.jpg", false) as Promise<boolean>;

  it("never asked → the prompt at the save, then it saves", async () => {
    mockOs.afterPrompt.photos = granted;
    expect(await save()).toBe(true);
    expect(mockOs.prompts).toEqual(["photos"]);
    expect(mockOs.saved).toEqual(["file:///a.jpg"]);
  });

  it("denied → our sheet, nothing saved, no new prompt", async () => {
    mockOs.photos = refusedForGood;
    expect(await save()).toBe(false);
    expect(mockOs.prompts).toEqual([]);
    expect(mockOs.alerts).toEqual(["Can't save to Photos"]);
    expect(mockOs.saved).toEqual([]);
  });

  it("granted → straight through", async () => {
    mockOs.photos = granted;
    expect(await save()).toBe(true);
    expect(mockOs.prompts).toEqual([]);
    expect(mockOs.alerts).toEqual([]);
  });
});

describe("the call media gate (WebRTCManager)", () => {
  const gate = (type: string) =>
    require("@/calling/managers/WebRTCManager").ensureMediaPermissions(type) as Promise<void>;

  it("never asked → the prompt at the call; allowed, the call goes on", async () => {
    mockOs.afterPrompt.microphone = granted;
    await expect(gate("VOICE")).resolves.toBeUndefined();
    expect(mockOs.prompts).toEqual(["microphone"]);
  });

  it("denied → the actionable error the overlay turns into our sheet, no prompt", async () => {
    mockOs.microphone = refusedForGood;
    await expect(gate("VOICE")).rejects.toMatchObject({
      reason: "media_permission_denied",
      media: "microphone",
    });
    expect(mockOs.prompts).toEqual([]);
    expect(mockOs.alerts).toEqual([]); // the module raises no sheet itself: the overlay does
  });

  it("granted → straight through, nothing asked", async () => {
    mockOs.microphone = granted;
    mockOs.camera = granted;
    await expect(gate("VIDEO")).resolves.toBeUndefined();
    expect(mockOs.prompts).toEqual([]);
  });

  it("a video call also needs the camera, and names it when refused", async () => {
    mockOs.microphone = granted;
    mockOs.camera = refusedForGood;
    await expect(gate("VIDEO")).rejects.toMatchObject({
      reason: "media_permission_denied",
      media: "camera",
    });
  });
});

describe("registration after a later grant", () => {
  const token = () =>
    require("@/services/PushNotificationService").PushNotificationService.getNativeDevicePushToken();

  it("without the permission there is no token and nothing is asked", async () => {
    expect(await token()).toBeNull();
    expect(mockOs.prompts).toEqual([]);
    expect(mockOs.tokenCalls).toBe(0);
  });

  it("once the permission is granted the same call yields the token", async () => {
    expect(await token()).toBeNull();
    mockOs.notifications = granted;
    expect(await token()).toEqual({ type: "ios", token: "apns-token" });
  });

  it("the grant is published, and the registration hook re-runs on it", async () => {
    const permissions = require("@/infrastructure/permissions");
    const seen: unknown[] = [];
    permissions.subscribePermissionChanges((c: unknown) => seen.push(c));
    await permissions.status("notifications");
    mockOs.afterPrompt.notifications = granted;

    await permissions.request("notifications");

    expect(seen).toEqual([{ kind: "notifications", status: { state: "granted" } }]);
    const hook = readFileSync(
      join(__dirname, "..", "..", "src/shared/hooks/useOramaPushRegistration.ts"),
      "utf8",
    );
    // MUTATION: no subscription — a grant made after launch never registers the topics.
    expect(hook).toMatch(
      /subscribePermissionChanges\(change => \{\s*if \(change\.kind === "notifications" && change\.status\.state === "granted"\) \{\s*void sync\("permission-granted"\);\s*\/\/[^\n]*\n\s*void pushTopicKeeper\(\)\.refreshSaid\("token"\);/,
    );
    expect(hook).toContain("permissionsUnsub();");
  });

  it("the two Android prompts at registration are gone", () => {
    const hook = readFileSync(
      join(__dirname, "..", "..", "src/shared/hooks/useOramaPushRegistration.ts"),
      "utf8",
    );
    expect(hook).not.toMatch(/ensureFullScreenIntentPrompt|ensureBatteryExemptionPrompt/);
    expect(hook).not.toMatch(/showAlert\(/);
  });
});

describe("callers that need a renderer, by source", () => {
  const read = (path: string) => readFileSync(join(__dirname, "..", "..", path), "utf8");

  it("the voice memo and the camera capture ask through ensureGranted", () => {
    // MUTATION: the old direct request back in ChatInput — a refusal is a silent dead end again.
    expect(read("src/ui/ChatInput/ChatInput.tsx")).toContain('ensureGranted("microphone")');
    expect(read("src/ui/ChatInput/useAttachmentPicker.ts")).toContain('ensureGranted("camera")');
  });

  it("the call overlay explains a refusal with the module's sheet", () => {
    const overlay = read("src/calling/components/GlobalCallOverlay.tsx");
    expect(overlay).toContain('explainDenied(errx.media === "camera" ? "camera" : "microphone")');
    expect(overlay).not.toContain("Linking.openSettings");
  });

  it("the safety-number scanner reads the camera status through the module", () => {
    const scanner = read("src/features/profile/screens/SafetyNumberScanner.tsx");
    expect(scanner).toContain('usePermissionStatus("camera")');
    expect(scanner).toContain('request("camera")');
    expect(scanner).not.toContain("useCameraPermissions");
  });
});
