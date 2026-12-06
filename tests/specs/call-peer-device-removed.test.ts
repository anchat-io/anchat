/**
 * A device removed from its account's roster during a call is dropped by this phone the moment the
 * removal is applied.
 *
 * Since Orama 0.4.6 a concealed capability is bound to no device, so the gateway no longer closes a
 * removed device's call-cap sockets: before this, only the next signalling send threw ("not on
 * their roster any more"), and a 1:1 call's media ran on until then. The roster advance
 * (`PEER_ROSTER_ADVANCED`) reaches the call manager, which asks the signalling what the removal
 * took (`CallSignaling.removedFromRoster`, its own cases in call-over-doors) and:
 *   - ends a 1:1 call bound to the removed device, `PEER_DEVICE_REMOVED`, sending it nothing;
 *   - hands a group call's party to `MeshCalls.partyDeviceRemoved` (its own cases in mesh-calls).
 *
 * Runs the REAL CallManager; the signalling is a stub that answers what the removal took.
 *
 * MUTATIONS (each fails the named case):
 *   - the 1:1 end left to the next send                       → "a 1:1 call bound to the removed device ends now, by name, with nothing sent to it"
 *   - an end frame sealed to the removed device               → "a 1:1 call bound to the removed device ends now, by name, with nothing sent to it"
 *   - the mesh party left to the server's state               → "a group call's party on the removed device goes to the mesh by name"
 *   - the advance not wired to the call manager               → "the roster advance reaches the call manager"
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

import { readFileSync } from "fs";
import { join } from "path";
import { CallManager } from "@/calling/managers/CallManager";
import { callEndedText } from "@/calling/callEndedText";
import { CallDirection, CallEndReason, CallState, CallType } from "@/calling/types/CallTypes";

function setup(removal: { direct: string[]; mesh: { callId: string; userId: string } | null }) {
  const manager = new CallManager({
    userId: "me",
    turnService: () => ({}) as never,
    rpc: () => ({ invoke: jest.fn() }) as never,
    hasInfra: () => true,
  } as never);
  const signaling = {
    hasCallContext: () => true,
    removedFromRoster: jest.fn(async (_u: string) => removal),
    sendEnd: jest.fn(async () => undefined),
    clearPeer: jest.fn(),
  };
  (manager as unknown as { signaling: unknown }).signaling = signaling;
  const meshRemoved = jest.fn(async (..._a: unknown[]) => undefined);
  (manager as unknown as { mesh: { partyDeviceRemoved: unknown } }).mesh.partyDeviceRemoved =
    meshRemoved;
  const call = manager.createCallObject({
    callId: "c1",
    conversationId: "dm-1",
    callType: CallType.AUDIO,
    direction: CallDirection.OUTGOING,
    callerId: "me",
    calleeId: "bob",
    isGroupCall: false,
  });
  call.state = CallState.CONNECTED;
  call.connectedAt = Date.now() - 5000;
  manager.setCurrentCall(call);
  const ended = jest.fn();
  manager.on("call:ended", ended);
  return { manager, signaling, meshRemoved, ended };
}

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
});

describe("a peer's device removed during a call", () => {
  it("a 1:1 call bound to the removed device ends now, by name, with nothing sent to it", async () => {
    const t = setup({ direct: ["c1"], mesh: null });
    await t.manager.peerRosterAdvanced("bob");
    expect(t.signaling.removedFromRoster).toHaveBeenCalledWith("bob");
    expect((t.ended.mock.calls[0]?.[0] as { reason: string }).reason).toBe(
      CallEndReason.PEER_DEVICE_REMOVED,
    );
    // No end frame is sealed to a device off the roster.
    await new Promise(r => setImmediate(r));
    expect(t.signaling.sendEnd).not.toHaveBeenCalled();
    expect(callEndedText(false, CallEndReason.PEER_DEVICE_REMOVED)).toBe(
      "Call ended: their device was removed from their account",
    );
  });

  it("a removal that took nothing of this call ends nothing", async () => {
    const t = setup({ direct: ["another-call"], mesh: null });
    await t.manager.peerRosterAdvanced("bob");
    expect(t.ended).not.toHaveBeenCalled();
    expect(t.meshRemoved).not.toHaveBeenCalled();
  });

  it("a group call's party on the removed device goes to the mesh by name", async () => {
    const t = setup({ direct: [], mesh: { callId: "g".repeat(32), userId: "bob" } });
    await t.manager.peerRosterAdvanced("bob");
    expect(t.meshRemoved).toHaveBeenCalledWith("g".repeat(32), "bob");
    expect(t.ended).not.toHaveBeenCalled();
  });

  it("the roster advance reaches the call manager", () => {
    const root = readFileSync(
      join(__dirname, "../../src/infrastructure/CompositionRoot.ts"),
      "utf8",
    );
    expect(root).toMatch(
      /emitter\.on\(PEER_ROSTER_ADVANCED, payload => \{[\s\S]{0,300}peekCallManager\(\)\?\.peerRosterAdvanced\(userId\)/,
    );
  });
});
