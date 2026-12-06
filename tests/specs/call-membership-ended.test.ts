/**
 * The end of a group membership ends the Space this device sits in there.
 *
 * signaling-relay delivers a Space's frames to its seated, CURRENT members of
 * the group only, so the moment a membership ends — the user left the group on
 * any device, or was removed — the room goes silent for them, before space-reap
 * frees the seat. The named notice is participant.removed-self (applied once,
 * never on a replay: conversation-wipe.test.ts); this is what the call does
 * with it: the Space in that group ends here, with a reason of its own, and
 * nothing is sent — the relay would refuse it, and the seat is space-reap's.
 *
 * Runs the REAL CallManager; native bridges and the composition root are fakes.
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
import {
  CallDirection,
  CallEndReason,
  CallState,
  CallType,
  type Call,
} from "@/calling/types/CallTypes";

function setup(opts: { group: boolean; conversationId: string }) {
  const invoke = jest.fn(async (..._args: unknown[]) => ({}));
  const manager = new CallManager({
    userId: "me",
    turnService: () => ({}) as never,
    rpc: () => ({ invoke }) as never,
    hasInfra: () => true,
    spaces: () => ({ rpc: { invoke } }),
  } as never);
  const signaling = {
    hasCallContext: () => true,
    sendEnd: jest.fn(async () => undefined),
    sendParticipantLeave: jest.fn(async () => undefined),
    clearPeer: jest.fn(),
    selfDeviceId: async () => "ios-me-1",
  };
  (manager as unknown as { signaling: unknown }).signaling = signaling;
  const call: Call = manager.createCallObject({
    callId: opts.group ? "space-1" : "c1",
    conversationId: opts.conversationId,
    callType: opts.group ? CallType.GROUP_VIDEO : CallType.AUDIO,
    direction: CallDirection.INCOMING,
    callerId: "host",
    calleeId: "me",
    isGroupCall: opts.group,
  });
  call.state = CallState.CONNECTED;
  call.connectedAt = Date.now() - 5000;
  if (opts.group) call.space = { deviceId: "ios-me-1", seatKey: "seat-1" };
  manager.setCurrentCall(call);
  const ended = jest.fn();
  manager.on("call:ended", ended);
  return { manager, signaling, invoke, call, ended };
}

const endReason = (ended: jest.Mock) => (ended.mock.calls[0]?.[0] as { reason: string }).reason;
const settle = () => new Promise(r => setTimeout(r, 0));

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
});

it("ends the Space this device sits in, in the group the membership ended in, with its own reason", async () => {
  const t = setup({ group: true, conversationId: "g1" });

  await t.manager.membershipEnded("g1");
  await settle();

  // MUTATION: the membership end ignored — the device sits on a room the
  // relay no longer delivers to; or ended as a kick, a fact it is not.
  expect(endReason(t.ended)).toBe(CallEndReason.GROUP_MEMBERSHIP_ENDED);
  // The server's record ended it: no frames (the relay would refuse them) and
  // no seat release (space-reap's, with the SFU's).
  // MUTATION: fromServer dropped — a leave frame and a space.leave sent for a
  // membership that is over.
  expect(t.signaling.sendParticipantLeave).not.toHaveBeenCalled();
  expect(t.signaling.sendEnd).not.toHaveBeenCalled();
  expect(t.invoke.mock.calls.map(c => c[0])).not.toContain("space.leave");
});

it("leaves a Space in another group alone", async () => {
  const t = setup({ group: true, conversationId: "g2" });
  await t.manager.membershipEnded("g1");
  await settle();
  // MUTATION: without the conversation check, leaving any group ends every Space.
  expect(t.ended).not.toHaveBeenCalled();
});

it("leaves a 1:1 call alone, whatever conversation it is in", async () => {
  const t = setup({ group: false, conversationId: "g1" });
  await t.manager.membershipEnded("g1");
  await settle();
  // MUTATION: without the group-call check, leaving a group ends a 1:1 call
  // placed from it.
  expect(t.ended).not.toHaveBeenCalled();
});
