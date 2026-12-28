/**
 * The VoiceFx facade (`voiceFx.ts`) hands a take's "ended" event to that take's `onEnded`.
 *
 * iOS's recorder says when the system ended a take (an incoming call, a route change that
 * stopped the engine, a media-services reset). The facade subscribes per take, beside the
 * meter and duration, and removes the subscription with the others at stop and cancel, so a
 * take that is over hears nothing. Android's module declares no such event and is not asked
 * for it.
 *
 * Only the native module and the platform are faked.
 */
type Listener = (event: unknown) => void;

function fakeNative() {
  const listeners = new Map<string, Set<Listener>>();
  const raw = {
    startRecording: jest.fn(async () => undefined),
    stopRecording: jest.fn(async () => ({ uri: "file:///m.m4a", durationMs: 900 })),
    cancelRecording: jest.fn(async () => undefined),
    releaseAudioSession: jest.fn(async () => undefined),
    addListener: jest.fn((name: string, listener: Listener) => {
      const set = listeners.get(name) ?? new Set<Listener>();
      set.add(listener);
      listeners.set(name, set);
      return { remove: () => set.delete(listener) };
    }),
  };
  const emit = (name: string, event: unknown) => {
    for (const listener of [...(listeners.get(name) ?? [])]) listener(event);
  };
  const count = (name: string) => listeners.get(name)?.size ?? 0;
  return { raw, emit, count };
}

/** The fake the module mock hands to the facade: each case's own. */
let mockNative: ReturnType<typeof fakeNative>["raw"];
jest.mock(
  "react-native-voice-fx",
  () => ({
    startRecording: () => mockNative.startRecording(),
    stopRecording: () => mockNative.stopRecording(),
    cancelRecording: () => mockNative.cancelRecording(),
    releaseAudioSession: () => mockNative.releaseAudioSession(),
    addListener: (name: string, listener: Listener) => mockNative.addListener(name, listener),
  }),
  { virtual: true },
);

/** A fresh facade (it caches the module it found) over a fresh fake, on `os`. */
function facadeOn(os: "ios" | "android") {
  const native = fakeNative();
  mockNative = native.raw;
  let facade: typeof import("@/features/voiceMask/voiceFx") | undefined;
  jest.isolateModules(() => {
    (require("react-native") as { Platform: { OS: string } }).Platform.OS = os;
    facade = require("@/features/voiceMask/voiceFx");
  });
  const voiceFx = facade!.getVoiceFx();
  if (!voiceFx) throw new Error("the fake module was not taken");
  return { voiceFx, ...native };
}

const OPTS = { effect: { type: "off" } as never, meteringEnabled: true };

describe("iOS", () => {
  it("the take's end reaches its onEnded, with the reason", async () => {
    const { voiceFx, emit, count } = facadeOn("ios");
    const ended: string[] = [];
    await voiceFx.startRecording({ ...OPTS, onEnded: reason => ended.push(reason) });
    expect(count("ended")).toBe(1);
    emit("ended", { reason: "interruption" });
    // MUTATION: not subscribed — the composer stays "recording" on a stopped recorder.
    expect(ended).toEqual(["interruption"]);
  });

  it("removed at stop and at cancel: a take that is over hears nothing", async () => {
    const { voiceFx, emit, count } = facadeOn("ios");
    const ended: string[] = [];
    await voiceFx.startRecording({ ...OPTS, onEnded: reason => ended.push(reason) });
    await voiceFx.stopRecording();
    // MUTATION: left subscribed — an old take's end stops the next take.
    expect(count("ended")).toBe(0);
    emit("ended", { reason: "interruption" });
    expect(ended).toEqual([]);

    await voiceFx.startRecording({ ...OPTS, onEnded: reason => ended.push(`second:${reason}`) });
    await voiceFx.cancelRecording();
    expect(count("ended")).toBe(0);
    emit("ended", { reason: "route_change" });
    expect(ended).toEqual([]);
  });

  it("a new take replaces the last one's subscription: only the new take hears its end", async () => {
    const { voiceFx, emit, count } = facadeOn("ios");
    const ended: string[] = [];
    await voiceFx.startRecording({ ...OPTS, onEnded: reason => ended.push(`first:${reason}`) });
    await voiceFx.startRecording({ ...OPTS, onEnded: reason => ended.push(`second:${reason}`) });
    expect(count("ended")).toBe(1);
    emit("ended", { reason: "media_reset" });
    expect(ended).toEqual(["second:media_reset"]);
  });

  it("a start that fails leaves nothing subscribed", async () => {
    const { voiceFx, raw, count } = facadeOn("ios");
    raw.startRecording.mockRejectedValueOnce(new Error("no microphone"));
    await expect(voiceFx.startRecording({ ...OPTS, onEnded: () => undefined })).rejects.toThrow(
      "no microphone",
    );
    expect(count("ended")).toBe(0);
  });
});

describe("Android", () => {
  it("is never asked for the event", async () => {
    const { voiceFx, raw } = facadeOn("android");
    await voiceFx.startRecording({ ...OPTS, onEnded: () => undefined });
    expect(raw.addListener.mock.calls.map(call => call[0])).not.toContain("ended");
  });
});
