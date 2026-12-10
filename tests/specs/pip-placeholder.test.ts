/**
 * What the picture-in-picture window draws while it has no video:
 * the shown person's avatar PICTURE, as the call screen
 * shows it, and their initials only when there is none.
 *
 * The window is handed a decrypted local file (opened through the media gate,
 * released when the window stops showing that person), never a storage id or a
 * key, and never asked to download; until the file is on the device it draws
 * the initials, and it is handed the picture when it arrives.
 *
 * Android: CallManager's PipAvatar, on the REAL CallManager with Platform
 * "android". iOS: the RTCView's own window, given `iosPIP.placeholder`
 * (remotePipOptions) and no stream while the camera is off (source scan).
 *
 * MUTATIONS (each fails the named case):
 *   - the picture handed before it is opened through the gate → "the initials at once, the picture once its file is open"
 *   - the file of a person no longer shown kept open          → "another person releases the last one's file"
 *   - a lookup that settles late handing its picture           → "a picture that arrives for someone no longer shown is not handed"
 *   - the same look handed again on every participant event    → "the same person again hands nothing"
 *   - a person with no picture handed a path                   → "no picture: the initials, nothing opened"
 *   - the subject before any stream left empty                 → "whose avatar: the shown party, else the last person learned"
 *   - the iOS options without the placeholder                  → "the iOS window's options carry the placeholder"
 *   - the RTCView unmounted while the camera is off            → "iOS keeps the remote view mounted, with no stream, while the camera is off"
 *   - CallManager not following participant events            → "CallManager (Android): the shown person's picture, released at the end"
 */

const mockNative = { placeholders: [] as Array<{ name: string; picturePath: string | null }> };
const mockFiles = {
  sealed: new Map<string, string>(),
  opened: [] as string[],
  released: [] as string[],
};

jest.mock("react-native", () => ({
  ...jest.requireActual("react-native"),
  Platform: { OS: "android", select: (o: Record<string, unknown>) => o.android ?? o.default },
}));
jest.mock("anchat-ntfy", () => ({
  setNtfyPipPlaceholder: async (name: string, picturePath: string | null) => {
    mockNative.placeholders.push({ name, picturePath });
  },
  startNtfyCallTicker: () => () => undefined,
}));
jest.mock("@/ui/UserAvatar/avatarFile", () => ({
  userAvatarFileOf: async (o: { userId: string; isUserAvatar?: boolean }) =>
    (o.isUserAvatar && mockFiles.sealed.get(o.userId)) || null,
}));
jest.mock("@/shared/plainMedia", () => ({
  openPlainMedia: async (sealed: string) => {
    mockFiles.opened.push(sealed);
    return {
      uri: `plain:${sealed}`,
      release: async () => {
        mockFiles.released.push(sealed);
      },
    };
  },
}));
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => ({}) }));
jest.mock("@/state/stores/authStore", () => ({ authStore: { getState: () => ({}) } }));
jest.mock("@/calling/managers/CallSignaling", () => ({
  CallSignaling: class {},
  sendBestEffort: (_s: string, p?: Promise<void>) => p?.catch(() => undefined),
}));
jest.mock("@/calling/audio/CallAudioController", () => ({ CallAudioController: class {} }));
jest.mock("@/calling/services/CallHistoryService", () => ({ deriveStatus: () => "FAILED" }));
jest.mock("@/infrastructure/turn", () => ({ TurnUnavailableError: class extends Error {} }));
jest.mock("@/calling/native/CallKeepService", () => {
  const noop = () => undefined;
  const keep = new Proxy({}, { get: () => noop });
  return { getCallKeepService: () => keep };
});
jest.mock("expo-audio", () => ({
  getRecordingPermissionsAsync: async () => ({ status: "granted" }),
  requestRecordingPermissionsAsync: async () => ({ status: "granted" }),
}));
jest.mock("expo-image-picker", () => ({
  getCameraPermissionsAsync: async () => ({ status: "granted" }),
  requestCameraPermissionsAsync: async () => ({ status: "granted" }),
}));
jest.mock("react-native-webrtc", () => ({
  MediaStream: class {},
  RTCPeerConnection: class {},
  RTCSessionDescription: class {},
  RTCIceCandidate: class {},
  mediaDevices: {},
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  PipAvatar,
  pipAvatarSubject,
  remotePipOptions,
  type PipIdentity,
  type PipPlaceholder,
} from "@/calling/media/pipAvatar";
import { CallManager } from "@/calling/managers/CallManager";

const flush = () => new Promise(r => setImmediate(r));
const who = (userId: string, over: Partial<PipIdentity> = {}): PipIdentity => ({
  userId,
  displayName: userId.toUpperCase(),
  avatarUrl: `cid-${userId}`,
  encryptionKey: "k",
  isUserAvatar: true,
  ...over,
});

function avatar() {
  const sent: PipPlaceholder[] = [];
  const opened: string[] = [];
  const released: string[] = [];
  const files = new Map<string, { file: string | null; gate?: Promise<void> }>();
  const pip = new PipAvatar(
    {
      findFile: async w => {
        const f = files.get(w.userId);
        await f?.gate;
        return f?.file ?? null;
      },
      open: async sealed => {
        opened.push(sealed);
        return { uri: `plain:${sealed}`, release: async () => void released.push(sealed) };
      },
    },
    p => sent.push(p),
  );
  return { pip, sent, opened, released, files };
}

beforeEach(() => {
  mockNative.placeholders.length = 0;
  mockFiles.sealed.clear();
  mockFiles.opened.length = 0;
  mockFiles.released.length = 0;
});

describe("PipAvatar (the Android window's placeholder)", () => {
  it("the initials at once, the picture once its file is open", async () => {
    const t = avatar();
    t.files.set("bob", { file: "sealed-bob" });
    t.pip.show(who("bob"));
    expect(t.sent).toStrictEqual([{ name: "BOB", picturePath: null }]);
    await flush();
    expect(t.opened).toStrictEqual(["sealed-bob"]);
    expect(t.sent.at(-1)).toStrictEqual({ name: "BOB", picturePath: "plain:sealed-bob" });
  });

  it("no picture: the initials, nothing opened", async () => {
    const t = avatar();
    t.pip.show(who("bob", { isUserAvatar: false }));
    await flush();
    expect(t.sent).toStrictEqual([{ name: "BOB", picturePath: null }]);
    expect(t.opened).toStrictEqual([]);
  });

  it("the same person again hands nothing", async () => {
    const t = avatar();
    t.files.set("bob", { file: "sealed-bob" });
    t.pip.show(who("bob"));
    await flush();
    t.pip.show(who("bob"));
    await flush();
    expect(t.sent).toHaveLength(2);
    expect(t.opened).toStrictEqual(["sealed-bob"]);
  });

  it("another person releases the last one's file", async () => {
    const t = avatar();
    t.files.set("bob", { file: "sealed-bob" });
    t.files.set("carol", { file: "sealed-carol" });
    t.pip.show(who("bob"));
    await flush();
    t.pip.show(who("carol"));
    await flush();
    expect(t.released).toStrictEqual(["sealed-bob"]);
    expect(t.sent.at(-1)).toStrictEqual({ name: "CAROL", picturePath: "plain:sealed-carol" });
    t.pip.reset();
    await flush();
    expect(t.released).toStrictEqual(["sealed-bob", "sealed-carol"]);
  });

  it("a picture that arrives for someone no longer shown is not handed", async () => {
    const t = avatar();
    let arrive!: () => void;
    t.files.set("bob", { file: "sealed-bob", gate: new Promise<void>(r => (arrive = r)) });
    t.pip.show(who("bob"));
    t.pip.show(who("carol", { isUserAvatar: false }));
    arrive();
    await flush();
    expect(t.opened).toStrictEqual([]);
    expect(t.sent.at(-1)).toStrictEqual({ name: "CAROL", picturePath: null });
  });

  it("whose avatar: the shown party, else the last person learned", () => {
    const ids = new Map([
      ["bob", who("bob")],
      ["carol", who("carol")],
    ]);
    expect(pipAvatarSubject("bob", ids)?.userId).toBe("bob");
    expect(pipAvatarSubject(null, ids)?.userId).toBe("carol");
    expect(pipAvatarSubject("dave", ids)).toBeNull();
    expect(pipAvatarSubject(null, new Map())).toBeNull();
  });
});

describe("iOS: the RTCView's own window", () => {
  it("the iOS window's options carry the placeholder", () => {
    expect(remotePipOptions("Bob", "file:///plain/x.jpg").placeholder).toStrictEqual({
      name: "Bob",
      imagePath: "file:///plain/x.jpg",
    });
    expect(remotePipOptions("Bob", null).placeholder).toStrictEqual({ name: "Bob" });
    expect(remotePipOptions("Bob", null)).toMatchObject({
      enabled: true,
      startAutomatically: true,
      stopAutomatically: true,
      preferredSize: { width: 3, height: 4 },
    });
  });

  it("iOS keeps the remote view mounted, with no stream, while the camera is off", () => {
    const view = readFileSync(
      join(__dirname, "..", "..", "src", "calling", "components", "RemoteFullScreen.tsx"),
      "utf8",
    );
    // One RTCView, rendered whatever the camera: unmounting it would end the
    // window; handing it the stream would freeze its last frame there.
    expect(view.match(/<RTCView/g)).toHaveLength(1);
    expect(view).toContain(
      "streamURL={showsVideo ? (stream as unknown as { toURL(): string }).toURL() : undefined}",
    );
    expect(view).toContain(
      "iosPIP={pipAllowed ? remotePipOptions(displayName, picture) : undefined}",
    );
    // The picture is the decrypted copy the gate holds for this view.
    expect(view).toContain("return usePlainMedia(");
  });
});

describe("CallManager (Android): the shown person's picture, released at the end", () => {
  it("CallManager (Android): the shown person's picture, released at the end", async () => {
    mockFiles.sealed.set("i131", "sealed-i131");
    const m = new CallManager({
      userId: "me",
      turnService: () => ({}) as never,
      rpc: () => ({ invoke: jest.fn() }) as never,
      hasInfra: () => true,
      spaces: () => ({ rpc: { invoke: jest.fn() } }),
    } as never);
    m.emit("call:participant_joined", {
      call: null,
      participant: {
        userId: "i131",
        displayName: "i131",
        avatarUrl: "cid",
        avatarEncryptionKey: "k",
        isUserAvatar: true,
        isVideoEnabled: false,
      },
    });
    await flush();
    await flush();
    expect(mockNative.placeholders).toStrictEqual([
      { name: "i131", picturePath: null },
      { name: "i131", picturePath: "plain:sealed-i131" },
    ]);
    // A rung person is nobody the window shows.
    m.emit("call:participant_joined", {
      call: null,
      participant: {
        userId: "xr2",
        displayName: "xr2",
        isVideoEnabled: false,
        meshStatus: "ringing",
      },
    });
    await flush();
    expect(mockNative.placeholders).toHaveLength(2);
    // The end releases the decrypted copy.
    (m as unknown as { pipAvatar: PipAvatar }).pipAvatar.reset();
    await flush();
    expect(mockFiles.released).toStrictEqual(["sealed-i131"]);
  });
});
