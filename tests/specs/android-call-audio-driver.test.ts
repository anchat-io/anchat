/**
 * Android: one owner for a call's audio, decided once per call from the system's word on it.
 *
 * A call the system's call stack took ("owned") runs on the system: the app's own audio library
 * is never started for it, and the route, the ringback and the end (with its tone) go to the
 * system's call. A call nothing was told about, or that the system did not take while no other
 * call was live ("failed"), runs on the app's own audio exactly as before. A call another call
 * stood in the way of ("blocked") starts nothing: its caller refuses it.
 *
 * Runs the REAL CallAudioController and driver; the audio library, the ring and the system's
 * call are recording fakes.
 */
const mockLog: string[] = [];
jest.mock("react-native-incall-manager", () => ({
  __esModule: true,
  default: {
    start: (o: { media: string }) => mockLog.push(`icm.start:${o.media}`),
    stop: (o?: { busytone?: string }) => mockLog.push(o ? `icm.stop:${o.busytone}` : "icm.stop"),
    startRingback: (t: string) => mockLog.push(`icm.startRingback:${t}`),
    stopRingback: () => mockLog.push("icm.stopRingback"),
    stopRingtone: () => mockLog.push("icm.stopRingtone"),
    setForceSpeakerphoneOn: (on: boolean) => mockLog.push(`icm.speaker:${on}`),
  },
}));
jest.mock("@/calling/native/CallKeepService", () => {
  const keep = {
    presentIncomingCall: () => mockLog.push("keep.presentIncomingCall"),
    startIncomingCallRing: () => mockLog.push("keep.startIncomingCallRing"),
    stopIncomingCallRing: () => mockLog.push("keep.stopIncomingCallRing"),
  };
  return { getCallKeepService: () => keep };
});
jest.mock(
  "@/calling/native/SystemCall",
  () => require("../helpers/fakeSystemCall").systemCallModule,
);
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { EventEmitter } from "events";
import { Platform } from "react-native";
import { fakeSystemCall as system } from "../helpers/fakeSystemCall";
import { logger } from "@/infrastructure/logger";
import { CallAudioController } from "@/calling/audio/CallAudioController";
import { useCallStore } from "@/calling/state/callStore";
import {
  CallDirection,
  CallEndReason,
  CallState,
  CallType,
  type Call,
} from "@/calling/types/CallTypes";

const settle = () => new Promise(r => setImmediate(r));

function fakeCall(over: Partial<Call> = {}): Call {
  return {
    callId: "c1",
    state: CallState.IDLE,
    direction: CallDirection.INCOMING,
    callType: CallType.AUDIO,
    isGroupCall: false,
    callerId: "u2",
    calleeId: "me",
    participants: new Map(),
    isSpeakerEnabled: false,
    connectedAt: null,
    ...over,
  } as unknown as Call;
}

function harness(call: Call) {
  (Platform as { OS: string }).OS = "android";
  const source = Object.assign(new EventEmitter(), {
    getCurrentCall: () => call,
    getUserId: () => "me",
  });
  const controller = new CallAudioController(source as never);
  controller.attach();
  mockLog.length = 0;
  const to = (state: CallState) => {
    const previousState = call.state;
    call.state = state;
    source.emit("call:state_changed", { call, previousState });
  };
  const end = (reason: CallEndReason) => {
    call.state = CallState.ENDED;
    source.emit("call:ended", { call, reason });
  };
  return { controller, to, end };
}

const icm = () => mockLog.filter(l => l.startsWith("icm."));

beforeEach(() => {
  (Platform as { OS: string }).OS = "android";
  system.reset();
  mockLog.length = 0;
  useCallStore.setState({ currentCall: null } as never);
  jest.clearAllMocks();
});

afterAll(() => {
  (Platform as { OS: string }).OS = "ios";
});

describe("a call nothing was told about runs on today's audio, call for call", () => {
  // The sequences main's driver makes, recorded from it before the change.
  it("an answered audio call", () => {
    const call = fakeCall();
    const h = harness(call);
    h.to(CallState.RINGING);
    h.to(CallState.CONNECTING);
    h.to(CallState.CONNECTED);
    h.end(CallEndReason.LOCAL_HANGUP);
    expect(mockLog).toEqual([
      "keep.presentIncomingCall",
      "keep.startIncomingCallRing",
      "icm.stopRingback",
      "icm.stopRingtone",
      "keep.stopIncomingCallRing",
      "icm.start:audio",
      "icm.speaker:false",
      "icm.stopRingback",
      "icm.stopRingtone",
      "keep.stopIncomingCallRing",
      "icm.stop",
    ]);
  });

  it("an answered video call", () => {
    const call = fakeCall({ callType: CallType.VIDEO });
    const h = harness(call);
    h.to(CallState.RINGING);
    h.to(CallState.CONNECTING);
    h.end(CallEndReason.REMOTE_HANGUP);
    expect(icm()).toEqual([
      "icm.stopRingback",
      "icm.stopRingtone",
      "icm.start:video",
      "icm.speaker:true",
      "icm.stopRingback",
      "icm.stopRingtone",
      "icm.stop",
    ]);
  });

  it("a placed call with its ringback, answered", () => {
    const call = fakeCall({ direction: CallDirection.OUTGOING, callerId: "me", calleeId: "u2" });
    const h = harness(call);
    h.to(CallState.CALLING);
    h.to(CallState.CONNECTING);
    h.to(CallState.CONNECTED);
    h.end(CallEndReason.LOCAL_HANGUP);
    expect(icm()).toEqual([
      "icm.startRingback:_BUNDLE_",
      "icm.start:audio",
      "icm.speaker:false",
      "icm.stopRingback",
      "icm.stopRingtone",
      "icm.stopRingback",
      "icm.stopRingtone",
      "icm.stop",
    ]);
  });

  it("a placed call declined, with the ending tone", () => {
    const call = fakeCall({ direction: CallDirection.OUTGOING, callerId: "me", calleeId: "u2" });
    const h = harness(call);
    h.to(CallState.CALLING);
    h.end(CallEndReason.DECLINED);
    expect(icm()).toEqual([
      "icm.startRingback:_BUNDLE_",
      "icm.start:audio",
      "icm.speaker:false",
      "icm.stopRingback",
      "icm.stopRingtone",
      "icm.stopRingback",
      "icm.stopRingtone",
      "icm.stop:_DTMF_",
    ]);
  });
});

describe("a call the system took", () => {
  it("never starts the app's audio; route and end go to the system's call", async () => {
    const call = fakeCall();
    const h = harness(call);
    h.to(CallState.RINGING);
    const telling = system.begin("c1", "answering", { video: false, speaker: false }) as never as {
      settle: (o: string) => void;
    };
    h.to(CallState.CONNECTING);
    // The word is still on its way: nothing is started, either way.
    expect(system.named("speaker")).toHaveLength(0);
    telling.settle("owned");
    await settle();
    h.to(CallState.CONNECTED);
    h.controller.setSpeaker(true);
    h.end(CallEndReason.LOCAL_HANGUP);

    // MUTATION: the audio's owner not decided from the word — InCallManager starts beside the system.
    expect(mockLog).not.toContain("icm.start:audio");
    expect(mockLog).not.toContain("icm.stop");
    expect(mockLog).not.toContain("icm.speaker:true");
    expect(system.named("speaker").map(c => c.args[0])).toEqual([false, true]);
    expect(system.ends).toEqual([{ key: "c1", how: { cause: "local", tone: "none" } }]);
    expect(logger.info).toHaveBeenCalledWith("call.audio_owner", { owner: "system", why: "test" });
  });

  it("a placed call: its ringback, then active at the answer, then the busy tone through the system", async () => {
    const call = fakeCall({ direction: CallDirection.OUTGOING, callerId: "me", calleeId: "u2" });
    const h = harness(call);
    const telling = system.begin("c1", "dialing", { video: false, speaker: false }) as never as {
      settle: (o: string) => void;
    };
    telling.settle("owned");
    await settle();
    h.to(CallState.CALLING);
    expect(system.named("ringback").map(c => c.args[0])).toEqual([true]);
    h.end(CallEndReason.BUSY);
    expect(mockLog).not.toContain("icm.startRingback:_BUNDLE_");
    expect(system.named("ringback").map(c => c.args[0])).toEqual([true, false]);
    expect(system.ends).toEqual([{ key: "c1", how: { cause: "remote", tone: "busy" } }]);
  });

  it("the route the system settled on moves the speaker button and is not written back", async () => {
    const call = fakeCall();
    const h = harness(call);
    (
      system.begin("c1", "answering", { video: false, speaker: false }) as never as {
        settle: (o: string) => void;
      }
    ).settle("owned");
    h.to(CallState.CONNECTING);
    await settle();
    const asked = system.named("speaker").length;
    system.emit({ type: "route", key: "c1", route: "speaker" });
    expect(useCallStore.getState().isSpeakerOn).toBe(true);
    expect(call.isSpeakerEnabled).toBe(true);
    // MUTATION: the observed route written back — a loop with the system's route.
    expect(system.named("speaker")).toHaveLength(asked);
    // Another call's route is not this one's.
    system.emit({ type: "route", key: "old", route: "earpiece" });
    expect(useCallStore.getState().isSpeakerOn).toBe(true);
  });
});

describe("the app's own audio is marked as ours before it starts", () => {
  it("so the ring and the next answer never read its mode as another call's", () => {
    const mark = jest
      .spyOn(system, "appAudio")
      .mockImplementation(on => void mockLog.push(`appAudio:${on}`));
    const call = fakeCall();
    const h = harness(call);
    h.to(CallState.RINGING);
    h.to(CallState.CONNECTING);
    h.end(CallEndReason.LOCAL_HANGUP);
    const marks = mockLog.filter(
      l => l.startsWith("appAudio") || l === "icm.start:audio" || l === "icm.stop",
    );
    // MUTATION: marked after InCallManager.start — the ring flips to the waiting tone at Accept.
    expect(marks).toEqual(["appAudio:true", "icm.start:audio", "icm.stop", "appAudio:false"]);
    mark.mockRestore();
  });
});

describe("a route settled before the word", () => {
  it("is shown on the speaker button once the system owns the call", async () => {
    const call = fakeCall();
    const h = harness(call);
    const telling = system.begin("c1", "answering", { video: false, speaker: false }) as never as {
      settle: (o: string) => void;
    };
    h.to(CallState.CONNECTING);
    useCallStore.getState().setSpeakerOn(false);
    // The system settled the speaker while the word was still on its way: no audio owner heard it.
    system.emit({ type: "route", key: "c1", route: "speaker" });
    expect(useCallStore.getState().isSpeakerOn).toBe(false);
    telling.settle("owned");
    await settle();
    // MUTATION: not replayed — the button shows the earpiece while the sound is on the speaker.
    expect(useCallStore.getState().isSpeakerOn).toBe(true);
  });
});

describe("a call the system did not take", () => {
  it("failed with no other call: today's audio starts once, with the route and ringback asked meanwhile", async () => {
    const call = fakeCall({ direction: CallDirection.OUTGOING, callerId: "me", calleeId: "u2" });
    const h = harness(call);
    const telling = system.begin("c1", "dialing", { video: false, speaker: false }) as never as {
      settle: (o: string) => void;
    };
    h.to(CallState.CALLING);
    h.controller.setSpeaker(true);
    expect(icm()).toEqual([]);
    telling.settle("failed");
    await settle();
    expect(icm()).toEqual(["icm.start:audio", "icm.speaker:true", "icm.startRingback:_BUNDLE_"]);
    expect(logger.info).toHaveBeenCalledWith("call.audio_owner", { owner: "app", why: "test" });
  });

  it("released before the word: a late word starts nothing", async () => {
    const call = fakeCall();
    const h = harness(call);
    const telling = system.begin("c1", "answering", { video: false, speaker: false }) as never as {
      settle: (o: string) => void;
    };
    h.to(CallState.CONNECTING);
    h.end(CallEndReason.LOCAL_HANGUP);
    telling.settle("failed");
    await settle();
    // MUTATION: no generation check — the app's session starts for a call that is over.
    expect(mockLog).not.toContain("icm.start:audio");
    expect(system.ends).toEqual([{ key: "c1", how: { cause: "local", tone: "none" } }]);
  });

  it("blocked: nothing starts", async () => {
    system.otherCallLive = true;
    const call = fakeCall();
    const h = harness(call);
    const telling = system.begin("c1", "answering", { video: false, speaker: false }) as never as {
      settle: (o: string) => void;
    };
    h.to(CallState.CONNECTING);
    telling.settle("blocked");
    await settle();
    expect(mockLog).not.toContain("icm.start:audio");
    expect(system.named("speaker")).toHaveLength(0);
  });
});

describe("a placed call the system will not make active", () => {
  it("is asked again at CONNECTED, then moves to today's audio", async () => {
    system.activeAnswers = [false, false];
    const call = fakeCall({ direction: CallDirection.OUTGOING, callerId: "me", calleeId: "u2" });
    const h = harness(call);
    (
      system.begin("c1", "dialing", { video: false, speaker: false }) as never as {
        settle: (o: string) => void;
      }
    ).settle("owned");
    await settle();
    h.to(CallState.CALLING);
    h.to(CallState.CONNECTING);
    await settle();
    expect(system.named("active")).toHaveLength(1);
    expect(mockLog).not.toContain("icm.start:audio");
    h.to(CallState.CONNECTED);
    await settle();
    expect(system.named("active")).toHaveLength(2);
    // MUTATION: no rescue — the system's watchdog ends a healthy call that stays "dialing".
    expect(system.ends.map(e => e.key)).toEqual(["c1"]);
    expect(icm()).toContain("icm.start:audio");
    expect(logger.info).toHaveBeenCalledWith("call.audio_owner", {
      owner: "app",
      why: "not_active",
    });
  });
});

describe("the safety nets", () => {
  it("an idle reset stops today's audio and ends anything told to the system", () => {
    const h = new CallAudioController({
      on: () => undefined,
      getCurrentCall: () => null,
    } as never);
    mockLog.length = 0;
    h.attach();
    expect(icm()).toContain("icm.stop");
    expect(system.named("endAny").map(c => c.args[0])).toEqual(["idle_reset"]);
  });

  it("dispose ends the system's call of a live call", async () => {
    const call = fakeCall();
    const h = harness(call);
    (
      system.begin("c1", "answering", { video: false, speaker: false }) as never as {
        settle: (o: string) => void;
      }
    ).settle("owned");
    h.to(CallState.CONNECTING);
    await settle();
    h.controller.dispose();
    expect(system.ends.map(e => e.key)).toEqual(["c1"]);
    expect(mockLog).not.toContain("icm.stop");
  });
});
