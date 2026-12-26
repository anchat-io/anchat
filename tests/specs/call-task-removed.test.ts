/**
 * Android: the app swiped away from Recents during a call ends the call as a hang-up. The
 * media service survives the task (its process and JavaScript with it) and hears the removal;
 * the call manager then ends the call as the user's hang-up, which sends its end frames (a group
 * call's leave, owed when the network is down). What happens to the process after that, and
 * whether the frames get out before Android stops it, only a device shows.
 *
 * Runs the REAL CallManager; native bridges and the composition root are fakes. The native and
 * the service wiring are held by source scans.
 */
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
jest.mock(
  "@/calling/native/SystemCall",
  () => require("../helpers/fakeSystemCall").systemCallModule,
);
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

import { CallManager } from "@/calling/managers/CallManager";
import { fakeSystemCall as system } from "../helpers/fakeSystemCall";
import { endCallsOnBlock } from "@/calling/endCallsOnBlock";
import {
  CallDirection,
  CallEndReason,
  CallState,
  CallType,
  type Call,
} from "@/calling/types/CallTypes";

function setup(opts: { direction: CallDirection; state: CallState; group?: boolean }) {
  const invoke = jest.fn(async (..._args: unknown[]) => ({}));
  const manager = new CallManager({
    userId: "me",
    turnService: () => ({}) as never,
    rpc: () => ({ invoke }) as never,
    hasInfra: () => true,
  } as never);
  const signaling = {
    hasCallContext: () => true,
    sendEnd: jest.fn(async () => undefined),
    sendReject: jest.fn(async (..._a: unknown[]) => undefined),
    sendGroupCallEnded: jest.fn(async () => undefined),
    sendParticipantLeave: jest.fn(async () => undefined),
    setPeer: jest.fn(),
    sendAccept: jest.fn(async () => undefined),
    clearPeer: jest.fn(),
    selfDeviceId: async () => "ios-me-1",
  };
  (manager as unknown as { signaling: unknown }).signaling = signaling;
  const incoming = opts.direction === CallDirection.INCOMING;
  const call: Call = manager.createCallObject({
    callId: "c1",
    conversationId: "dm-1",
    callType: CallType.AUDIO,
    direction: opts.direction,
    callerId: incoming ? "bob" : "me",
    calleeId: opts.group ? undefined : incoming ? "me" : "bob",
    isGroupCall: opts.group ?? false,
  });
  call.state = opts.state;
  manager.setCurrentCall(call);
  const ended = jest.fn();
  manager.on("call:ended", ended);
  return { manager, signaling, invoke, call, ended };
}

const endReason = (ended: jest.Mock) => (ended.mock.calls[0]?.[0] as { reason: string }).reason;

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
});

import { readFileSync } from "node:fs";
import { join } from "node:path";
const ROOT = join(__dirname, "..", "..");

describe("swiped away during a call", () => {
  it("a live call ends as this user's hang-up, its end frames sent", async () => {
    const t = setup({ direction: CallDirection.OUTGOING, state: CallState.CONNECTED });
    t.call.connectedAt = Date.now() - 5000;
    // MUTATION: ignored — the call runs on with no screen and an open microphone.
    await t.manager.endedByTaskRemoval();
    expect(endReason(t.ended)).toBe(CallEndReason.LOCAL_HANGUP);
    expect(t.signaling.sendEnd).toHaveBeenCalledTimes(1);
  });

  it("the call told to the system ends with it", async () => {
    system.reset();
    const t = setup({ direction: CallDirection.OUTGOING, state: CallState.CONNECTED });
    system.begin("c1", "dialing", { video: false, speaker: false });
    await t.manager.endedByTaskRemoval();
    // MUTATION: the manager's system end removed — a phone call stays held after the swipe.
    expect(system.ends.map(e => e.key)).toEqual(["c1"]);
  });

  it("a call still ringing here, or none, is left alone", async () => {
    const t = setup({ direction: CallDirection.INCOMING, state: CallState.RINGING });
    await t.manager.endedByTaskRemoval();
    expect(t.ended).not.toHaveBeenCalled();
    t.manager.setCurrentCall(null);
    await t.manager.endedByTaskRemoval();
    expect(t.ended).not.toHaveBeenCalled();
  });

  it("the media service hears the removal and leaves the stop to the hang-up", () => {
    const dir = join(ROOT, "modules/anchat-ntfy/android/src/main/java/expo/modules/anchatntfy");
    const service = readFileSync(join(dir, "CallMediaForegroundService.kt"), "utf8");
    const removed = service.slice(service.indexOf("override fun onTaskRemoved"));
    const fn = removed.slice(0, removed.indexOf("\n  }\n"));
    // MUTATION: no onTaskRemoved — nothing hears the swipe.
    expect(fn).toContain("CallTaskRemoved.dispatch()");
    // With no JavaScript to hear it, the call told to the system is closed natively.
    expect(fn).toMatch(/if \(!CallTaskRemoved\.dispatch\(\)\) CallTelecom\.closeAny\(/);
    // Not stopped there: the leave must go out first.
    expect(fn).not.toMatch(/stopSelf|stopForeground/);
    const manifest = readFileSync(
      join(ROOT, "modules/anchat-ntfy/android/src/main/AndroidManifest.xml"),
      "utf8",
    );
    const decl = manifest.slice(
      manifest.indexOf('android:name="expo.modules.anchatntfy.CallMediaForegroundService"'),
    );
    expect(decl.slice(0, decl.indexOf("/>"))).not.toContain('stopWithTask="true"');
    const module = readFileSync(join(dir, "AnchatNtfyModule.kt"), "utf8");
    expect(module).toContain('OnStartObserving("onCallTaskRemoved")');
    const keep = readFileSync(join(ROOT, "src/calling/native/CallKeepService.android.ts"), "utf8");
    expect(keep).toMatch(/addNtfyCallTaskRemovedListener\([\s\S]*?endedByTaskRemoval\(\)/);
  });
});
