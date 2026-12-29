/**
 * Android: no call told to the system's call stack outlives the AnChat call it was told for —
 * on every end path, by the call's own key, so an older call's end can never end a newer call's.
 * And the system's own end of a call (a phone call answered over it, a headset's hang-up) ends
 * the AnChat call as this user's hang-up.
 *
 * Runs the REAL CallManager against a recording SystemCall, and the REAL SystemCall.android
 * against a recording native bridge.
 */
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => ({}),
  tryGetLocalFirstInfra: () => null,
  subscribeInfraChange: () => () => undefined,
}));
jest.mock("@/state/stores/authStore", () => ({ authStore: { getState: () => ({}) } }));
jest.mock("@/calling/managers/CallSignaling", () => ({
  CallSignaling: class {},
  sendBestEffort: (_s: string, p?: Promise<void>) => p?.catch(() => undefined),
  logFrameFailure: () => undefined,
  ownMediaOf: () => undefined,
}));
jest.mock("@/calling/audio/CallAudioController", () => ({ CallAudioController: class {} }));
jest.mock("@/calling/services/CallHistoryService", () => ({ deriveStatus: () => "COMPLETED" }));
jest.mock("@/infrastructure/turn", () => ({ TurnUnavailableError: class extends Error {} }));
jest.mock("@/calling/native/CallKeepService", () => {
  const keep = new Proxy({}, { get: () => () => undefined });
  return { getCallKeepService: () => keep };
});
jest.mock(
  "@/calling/native/SystemCall",
  () => require("../helpers/fakeSystemCall").systemCallModule,
);
jest.mock("expo-audio", () => ({}));
jest.mock("expo-image-picker", () => ({}));
jest.mock("@/auth/getAuthToken", () => ({ getAuthToken: async () => null }));
jest.mock("react-native-webrtc", () => ({
  MediaStream: class {},
  RTCPeerConnection: class {},
  RTCSessionDescription: class {},
  RTCIceCandidate: class {},
  mediaDevices: {},
}));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { fakeSystemCall as system } from "../helpers/fakeSystemCall";
import * as callManagerModule from "@/calling/managers/CallManager";
import { CallManager } from "@/calling/managers/CallManager";
import { AndroidSystemCall } from "@/calling/native/SystemCall.android";
import { logger } from "@/infrastructure/logger";
import {
  CallDirection,
  CallEndReason,
  CallState,
  CallType,
  type Call,
} from "@/calling/types/CallTypes";
import type { NtfySystemCallBridge, NtfySystemCallEvent } from "anchat-ntfy";

const tick = () => new Promise(r => setImmediate(r));

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});
beforeEach(() => {
  system.reset();
  jest.clearAllMocks();
});

function setup(callId = "c1") {
  const manager = new CallManager({
    userId: "me",
    turnService: () => ({}) as never,
    rpc: () => ({ invoke: async () => ({}) }) as never,
    hasInfra: () => false,
  } as never);
  (manager as unknown as { signaling: unknown }).signaling = {
    hasCallContext: () => true,
    sendEnd: async () => undefined,
    sendGroupCallEnded: async () => undefined,
    sendParticipantLeave: async () => undefined,
    sendMediaState: async () => undefined,
    clearPeer: () => undefined,
    cleanup: () => undefined,
  };
  const call: Call = manager.createCallObject({
    callId,
    conversationId: "dm-1",
    callType: CallType.AUDIO,
    direction: CallDirection.OUTGOING,
    callerId: "me",
    calleeId: "bob",
    isGroupCall: false,
  });
  call.state = CallState.CONNECTED;
  call.connectedAt = Date.now();
  manager.setCurrentCall(call);
  const ended = jest.fn();
  manager.on("call:ended", ended);
  (
    system.begin(callId, "dialing", { video: false, speaker: false }) as never as {
      settle: (o: string) => void;
    }
  ).settle("owned");
  return { manager, call, ended };
}

describe("every end of a call ends its system call, once", () => {
  it.each(Object.values(CallEndReason))("%s", async reason => {
    const t = setup();
    await t.manager.endCallInternal(reason as CallEndReason);
    // MUTATION: the manager's end after call:ended removed — only the audio driver ends it, and
    // a path that never reaches the driver leaves the phone call held.
    expect(system.ends.map(e => e.key)).toEqual(["c1"]);
  });

  it("ends its own key only, never another call's", async () => {
    const t = setup("old");
    (
      system.begin("new", "answering", { video: false, speaker: false }) as never as {
        settle: (o: string) => void;
      }
    ).settle("owned");
    await t.manager.endCallInternal(CallEndReason.LOCAL_HANGUP);
    // MUTATION: an unkeyed end — the old call's end closes the new call's system call.
    expect(system.ends.map(e => e.key)).toEqual(["old"]);
    expect(system.telling("new")).not.toBeNull();
  });

  it("the manager's cleanup ends whatever is told", () => {
    const t = setup();
    t.manager.cleanup();
    // MUTATION: no safety net — a call dropped by a re-bootstrap keeps the phone call held.
    expect(system.named("endAny").map(c => c.args[0])).toEqual(["manager_cleanup"]);
  });
});

describe("the system ended the call", () => {
  it("ends the live call of that key as this user's hang-up, once", async () => {
    const t = setup();
    await t.manager.endedBySystem("c1");
    await t.manager.endedBySystem("c1");
    expect(t.ended).toHaveBeenCalledTimes(1);
    expect(t.ended.mock.calls[0][0].reason).toBe(CallEndReason.LOCAL_HANGUP);
  });

  it("ignores any other key", async () => {
    const t = setup();
    // MUTATION: the key not compared — a late end of an earlier call hangs up this one.
    await t.manager.endedBySystem("another");
    expect(t.ended).not.toHaveBeenCalled();
  });
});

describe("the system's call screen sets the mute, the app's own mutes are shown on it", () => {
  function withMedia() {
    const t = setup();
    const setAudioMuted = jest.fn(async () => undefined);
    t.manager.setWebRTCManager({ setAudioMuted, cleanup: () => undefined } as never);
    t.call.isLocalAudioMuted = false;
    const shown = jest.fn();
    t.manager.on("call:local_mute", ({ muted }: { muted: boolean }) => shown(muted));
    return { ...t, setAudioMuted, shown };
  }

  it("an unmute from the system opens a muted call, and a mute never opens one", () => {
    const t = withMedia();
    t.call.isLocalAudioMuted = true;
    // MUTATION: a mute that flips — the microphone opens while the system says muted.
    t.manager.systemMuted("c1", true);
    expect(t.call.isLocalAudioMuted).toBe(true);
    expect(t.setAudioMuted).not.toHaveBeenCalled();
    // MUTATION: an unmute dropped — the system says live, the other side hears nothing.
    t.manager.systemMuted("c1", false);
    expect(t.call.isLocalAudioMuted).toBe(false);
    expect(t.setAudioMuted).toHaveBeenCalledWith(false);
  });

  it("a change the system made is not told back to it", () => {
    const t = withMedia();
    t.manager.systemMuted("c1", true);
    t.manager.systemMuted("c1", false);
    expect(t.shown).not.toHaveBeenCalled();
  });

  it("each change the app makes is told once, with its value", () => {
    const t = withMedia();
    t.manager.toggleMute();
    t.manager.toggleMute();
    t.manager.setMuted(true);
    // MUTATION: not told — the lock screen says live while the app is muted.
    expect(t.shown.mock.calls).toEqual([[true], [false], [true]]);
  });
});

describe("a car or a watch muted the call", () => {
  function withMedia() {
    const t = setup();
    const setAudioMuted = jest.fn(async () => undefined);
    t.manager.setWebRTCManager({ setAudioMuted, cleanup: () => undefined } as never);
    t.call.isLocalAudioMuted = false;
    return { ...t, setAudioMuted };
  }

  it("goes the way of the mute button when it differs, and only then", () => {
    const t = withMedia();
    const changed = jest.fn();
    t.manager.on("call:state_changed", changed);
    t.manager.systemMuted("c1", true);
    expect(t.call.isLocalAudioMuted).toBe(true);
    expect(t.setAudioMuted).toHaveBeenCalledWith(true);
    expect(changed).toHaveBeenCalledTimes(1);
    t.manager.systemMuted("c1", true);
    t.manager.systemMuted("other", false);
    expect(t.setAudioMuted).toHaveBeenCalledTimes(1);
  });

  it("the app's unmute clears the system's mute too; its mute never sets it", () => {
    const t = withMedia();
    t.manager.toggleMute();
    expect(system.named("unmute")).toHaveLength(0);
    t.manager.toggleMute();
    // MUTATION: not cleared — a car's mute keeps the microphone muted after the app's unmute.
    expect(system.named("unmute").map(c => c.key)).toEqual(["c1"]);
  });
});

/** A recording native bridge. */
function bridge(otherCallLive = false) {
  const calls: Array<{ name: string; args: unknown[] }> = [];
  let listener: ((e: NtfySystemCallEvent) => void) | null = null;
  const words: Array<(w: unknown) => void> = [];
  const b: NtfySystemCallBridge = {
    supported: () => true,
    otherCallLive: () => otherCallLive,
    appAudio: on => void calls.push({ name: "appAudio", args: [on] }),
    begin: (...args) => {
      calls.push({ name: "begin", args });
      return new Promise(r => words.push(r as never));
    },
    active: async token => {
      calls.push({ name: "active", args: [token] });
      return true;
    },
    speaker: async (...args) => void calls.push({ name: "speaker", args }),
    ringback: async (...args) => void calls.push({ name: "ringback", args }),
    unmute: async (...args) => void calls.push({ name: "unmute", args }),
    end: async (...args) => void calls.push({ name: "end", args }),
    endAny: async (...args) => void calls.push({ name: "endAny", args }),
    listen: l => {
      listener = l;
      return () => (listener = null);
    },
  };
  return { b, calls, words, emit: (e: NtfySystemCallEvent) => listener?.(e) };
}

describe("SystemCall on Android", () => {
  it("tells the native side a counter, the kind, two booleans and the one reading of the other call", () => {
    const n = bridge(true);
    const sc = new AndroidSystemCall(n.b);
    const t = sc.begin("call-id-1", "answering", { video: true, speaker: true });
    expect(t.otherCallLive).toBe(true);
    // Never the call's id: a counter it names nothing with.
    expect(n.calls[0]).toEqual({ name: "begin", args: [1, "answering", true, true, true] });
    expect(JSON.stringify(n.calls)).not.toContain("call-id-1");
  });

  it("ends by key: an older call's end never ends a newer call", () => {
    const n = bridge();
    const sc = new AndroidSystemCall(n.b);
    sc.begin("A", "dialing", { video: false, speaker: false });
    sc.begin("B", "answering", { video: false, speaker: false });
    sc.end("A", { cause: "remote", tone: "busy" });
    // MUTATION: an unkeyed end — A's late end closes B and its held phone call.
    expect(n.calls.filter(c => c.name === "end")).toEqual([]);
    sc.end("B", { cause: "local", tone: "none" });
    sc.end("B", { cause: "remote", tone: "busy" });
    // The first end decides; later ones do nothing.
    expect(n.calls.filter(c => c.name === "end")).toEqual([
      { name: "end", args: [2, "local", "none"] },
    ]);
  });

  it("a word that throws is still a word, by the same rule", async () => {
    const n = bridge(false);
    n.b.begin = () => Promise.reject(new TypeError("bridge"));
    const sc = new AndroidSystemCall(n.b);
    const w = await sc.begin("A", "answering", { video: false, speaker: false }).word;
    expect(w).toMatchObject({ outcome: "failed", why: "threw_TypeError" });
  });

  it("a pending or owned key gets its telling back; a refused one is told anew", async () => {
    const n = bridge();
    const sc = new AndroidSystemCall(n.b);
    const first = sc.begin("A", "answering", { video: false, speaker: false });
    expect(sc.begin("A", "answering", { video: false, speaker: false })).toBe(first);
    n.words[0]({ outcome: "failed", why: "cannot_hold", ms: 3 });
    await first.word;
    expect(sc.begin("A", "answering", { video: false, speaker: false })).not.toBe(first);
    expect(n.calls.filter(c => c.name === "begin")).toHaveLength(2);
  });

  it("the system's end of a live call ends the AnChat call of that key", async () => {
    const n = bridge();
    const sc = new AndroidSystemCall(n.b);
    const endedBySystem = jest.fn(async () => undefined);
    const peek = jest
      .spyOn(callManagerModule, "peekCallManager")
      .mockReturnValue({ endedBySystem } as never);
    sc.begin("A", "answering", { video: false, speaker: false });
    n.emit({ type: "ended", token: 1 });
    n.emit({ type: "ended", token: 1 });
    // A token of no live call (an earlier run's, a call ended here) is nothing.
    n.emit({ type: "ended", token: 7 });
    await tick();
    expect(endedBySystem.mock.calls).toEqual([["A"]]);
    peek.mockRestore();
  });

  it("follows a Space that took its live one's id", () => {
    const n = bridge();
    const sc = new AndroidSystemCall(n.b);
    sc.begin("asked", "joining", { video: true, speaker: true });
    sc.rekey("asked", "live");
    sc.end("live");
    // MUTATION: no rekey — the end finds nothing and the phone call stays held.
    expect(n.calls.filter(c => c.name === "end")).toEqual([
      { name: "end", args: [1, "local", "none"] },
    ]);
  });

  it("a binary without the functions reads as unsupported, said once", () => {
    const sc = new AndroidSystemCall(null);
    expect(sc.supported).toBe(false);
    expect(logger.info).toHaveBeenCalledWith("call.system_binary_without_it");
  });
});
