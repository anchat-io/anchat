/**
 * The 20 s connect deadline is for media
 * negotiation, not for a Space whose start is still waiting on the network.
 *
 * A host's call is CONNECTING from the tap. The deadline used to arm on that
 * transition, so a start held by a socket that took 20 s to come back ended
 * the call ("The call did not connect") while `space.start` was still queued,
 * and the Space it made stood with nobody to host it. A Space's deadline now
 * starts where the SFU join does; a 1:1 call enters CONNECTING once answered,
 * so its deadline is unchanged.
 *
 * Runs the REAL CallManager and GroupCallHandler; native bridges, the
 * composition root, the SFU client and the server are fakes (same mocks as
 * call-account-teardown.test.ts).
 */

jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => ({}) }));
jest.mock("@/state/stores/authStore", () => ({ authStore: { getState: () => ({}) } }));
jest.mock("@/calling/managers/CallSignaling", () => ({
  CallSignaling: class {},
  sendBestEffort: (_s: string, p?: Promise<void>) => p?.catch(() => undefined),
}));
jest.mock("@/calling/audio/CallAudioController", () => ({ CallAudioController: class {} }));
jest.mock("@/calling/services/CallHistoryService", () => ({ deriveStatus: () => "COMPLETED" }));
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
jest.mock("@/auth/getAuthToken", () => ({ getAuthToken: async () => null }));
jest.mock("react-native-webrtc", () => ({
  MediaStream: class {},
  RTCPeerConnection: class {},
  RTCSessionDescription: class {},
  RTCIceCandidate: class {},
  mediaDevices: { getUserMedia: jest.fn() },
}));

import { getCallManager, resetCallManager } from "@/calling/managers/CallManager";
import { CONNECT_TIMEOUT_MS } from "@/calling/managers/constants";
import { CallDirection, CallEndReason, CallState, CallType } from "@/calling/types/CallTypes";

const SPACE = {
  space_id: "",
  conversation_id: "conv-1",
  host_user_id: "me",
  host_tier: "PREMIUM",
  max_participants: 4,
  started_at: "2026-10-31T10:00:00.000Z",
  ends_at: null,
  ended_at: null,
};

/** A promise settled from outside — an answer still on the wire. */
function pending<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

function setup() {
  const start = pending<unknown>();
  const invoke = jest.fn(async (op: string, payload?: { space_id?: string }): Promise<unknown> => {
    if (op === "space.start") return start.promise;
    if (op === "space.join") {
      return {
        space: { ...SPACE, space_id: payload?.space_id },
        seat_key: "seat-1",
        seats: [],
        seats_ok: true,
        read_at: "x",
      };
    }
    return {};
  });
  const manager = getCallManager({
    userId: "me",
    turnService: () => ({ ensureFresh: async () => ({ ok: true }) }) as never,
    rpc: () => ({ invoke }) as never,
    spaces: () => ({
      rpc: { invoke },
      db: { runInTransaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({}) },
      spaceRepo: { upsertSpace: jest.fn(), replaceHeldSeats: jest.fn(), setMute: jest.fn() },
      callHistoryRepo: { insertLocal: jest.fn() },
    }),
    hasInfra: () => true,
  } as never);
  const signaling = {
    selfDeviceId: async () => "dev-1",
    setGroupCall: jest.fn(),
    sendParticipantJoin: jest.fn(async () => undefined),
    sendTimeout: jest.fn(async () => undefined),
    sendEnd: jest.fn(async () => undefined),
    sendGroupCallEnded: jest.fn(async () => undefined),
    sendParticipantLeave: jest.fn(async () => undefined),
    hasCallContext: () => true,
    clearPeer: jest.fn(),
    cleanup: jest.fn(),
  };
  (manager as unknown as { signaling: unknown }).signaling = signaling;
  // The SFU join that never completes: the welcome is what is awaited.
  const joinRoom = jest.fn(() => new Promise<void>(() => {}));
  const sfu = {
    on: jest.fn(),
    setReadmit: jest.fn(),
    joinRoom,
    leaveRoom: jest.fn(async () => undefined),
    mute: jest.fn(),
    stopVideo: jest.fn(),
    getLocalStream: () => null,
  };
  jest.spyOn(manager, "constructSFUClient").mockReturnValue(sfu as never);
  manager.setWebRTCManager({ cleanup: jest.fn() } as never);
  const errors = jest.fn();
  const ended = jest.fn();
  manager.on("call:error", errors);
  manager.on("call:ended", ended);
  return { manager, invoke, start, joinRoom, errors, ended };
}

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

beforeEach(() => jest.useFakeTimers());
afterEach(() => {
  jest.useRealTimers();
  resetCallManager();
});

describe("a Space's connect deadline", () => {
  it("does not run while `space.start` waits on the socket", async () => {
    const t = setup();
    const call = await t.manager.initiateGroupCall("conv-1");
    await jest.advanceTimersByTimeAsync(0);
    expect(call.state).toBe(CallState.CONNECTING);
    expect(t.invoke).toHaveBeenCalledWith("space.start", expect.anything(), expect.anything());

    // Three times the deadline, the start still held.
    await jest.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS * 3);

    // MUTATION: the deadline armed on entering CONNECTING (CallManager
    // updateCallState, no `isGroupCall` exception) — the call ends with "The
    // call did not connect" at 20 s while the start is queued.
    expect(t.errors).not.toHaveBeenCalled();
    expect(t.ended).not.toHaveBeenCalled();
    expect(t.manager.getCurrentCall()).toBe(call);
    expect(call.state).toBe(CallState.CONNECTING);
  });

  it("starts when the SFU join does, and ends a call the SFU never welcomes", async () => {
    const t = setup();
    const call = await t.manager.initiateGroupCall("conv-1");
    await jest.advanceTimersByTimeAsync(0);
    // The server answers, however late: the seat is taken and the room joined.
    t.start.resolve({ space: { ...SPACE, space_id: call.callId } });
    await jest.advanceTimersByTimeAsync(0);
    expect(t.joinRoom).toHaveBeenCalledWith(call.callId);

    await jest.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS - 1);
    expect(t.errors).not.toHaveBeenCalled();
    expect(call.state).toBe(CallState.CONNECTING);

    // MUTATION: no arming at the join — a room that never welcomes the device
    // hangs the call, camera and microphone held, with no end.
    await jest.advanceTimersByTimeAsync(1);
    expect(t.errors).toHaveBeenCalledTimes(1);
    expect(t.errors.mock.calls[0][0].error.message).toBe("The call did not connect");
    expect(t.ended).toHaveBeenCalledWith({ call, reason: CallEndReason.CONNECTION_FAILED });
  });

  it("counts from the join, not from the tap", async () => {
    const t = setup();
    const call = await t.manager.initiateGroupCall("conv-1");
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS - 1_000); // the socket is slow
    t.start.resolve({ space: { ...SPACE, space_id: call.callId } });
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS - 1);
    // 39 s after the tap: the join has had 19.999 s.
    expect(t.errors).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(t.errors).toHaveBeenCalledTimes(1);
  });
});

describe("a 1:1 call's connect deadline is the same as it was", () => {
  it("starts on entering CONNECTING, which a 1:1 call does once answered", async () => {
    const t = setup();
    const call = t.manager.createCallObject({
      callId: "c1",
      conversationId: "conv-1",
      callType: CallType.VIDEO,
      direction: CallDirection.OUTGOING,
      callerId: "me",
      calleeId: "bob",
      isGroupCall: false,
    });
    call.state = CallState.CALLING;
    t.manager.setCurrentCall(call);

    t.manager.updateCallState(CallState.CONNECTING);
    await jest.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS - 1);
    expect(t.errors).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);

    // MUTATION: the deadline dropped for every call — a 1:1 call whose ICE
    // never completes hangs.
    expect(t.errors).toHaveBeenCalledTimes(1);
    expect(t.ended).toHaveBeenCalledWith({ call, reason: CallEndReason.CONNECTION_FAILED });
  });
});

describe("a restart during setup gets one more connect window", () => {
  const connecting = () => {
    const t = setup();
    const call = t.manager.createCallObject({
      callId: "c2",
      conversationId: "conv-1",
      callType: CallType.AUDIO,
      direction: CallDirection.OUTGOING,
      callerId: "me",
      calleeId: "bob",
      isGroupCall: false,
    });
    call.state = CallState.CALLING;
    t.manager.setCurrentCall(call);
    t.manager.updateCallState(CallState.CONNECTING);
    return { t, call };
  };

  it("an ICE failure two seconds before the deadline is not cut off as its restart begins", async () => {
    const { t, call } = connecting();
    await jest.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS - 2_000);
    t.manager.extendConnectTimeoutForRestart();
    await jest.advanceTimersByTimeAsync(2_000);
    // MUTATION: an extend that does not re-arm ends the call here, as on the device.
    expect(t.ended).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS - 2_000);
    expect(t.ended).toHaveBeenCalledWith({ call, reason: CallEndReason.CONNECTION_FAILED });
  });

  it("only once per call: a call that keeps failing still ends", async () => {
    const { t } = connecting();
    await jest.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS - 1_000);
    t.manager.extendConnectTimeoutForRestart();
    await jest.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS - 1_000);
    // MUTATION: an extend without its once-per-call bound pushes the end out for ever.
    t.manager.extendConnectTimeoutForRestart();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(t.ended).toHaveBeenCalledTimes(1);
  });
});
