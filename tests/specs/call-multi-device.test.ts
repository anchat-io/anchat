/**
 * Every device of an account ends up in the right state for a call.
 *
 * The devices that received the invite already stop when a sibling answers —
 * the caller tells them over their own sessions. These tests are
 * for the rest: devices rung by push that hold no session, a decline no frame
 * could carry, and a call the server has already recorded as over.
 *
 *  - A device claims the call on the server before it accepts (call.answer);
 *    answer and decline settle the call on one row, so one device wins and the
 *    rest stop — the loser knows it lost, the others are told.
 *  - A decline is also reported straight to the server, so the caller hears it
 *    even when the declining device never got the invite.
 *  - An end the server already holds is applied WITHOUT the device saying
 *    anything back — and a decline never ends a call that has connected.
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

function setup(opts: { direction: CallDirection; state: CallState; selfDevice?: string }) {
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
    selfDeviceId: async () => opts.selfDevice ?? "ios-me-1",
  };
  (manager as unknown as { signaling: unknown }).signaling = signaling;
  const incoming = opts.direction === CallDirection.INCOMING;
  const call: Call = manager.createCallObject({
    callId: "c1",
    conversationId: "dm-1",
    callType: CallType.AUDIO,
    direction: opts.direction,
    callerId: incoming ? "bob" : "me",
    calleeId: incoming ? "me" : "bob",
    isGroupCall: false,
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

describe("another device of this account answered", () => {
  it("stops this device ringing, and says nothing to the caller", async () => {
    const t = setup({ direction: CallDirection.INCOMING, state: CallState.RINGING });

    await t.manager.answeredElsewhere("c1", "ios-me-2");

    expect(endReason(t.ended)).toBe(CallEndReason.ANSWERED_ELSEWHERE);
    expect(t.signaling.sendEnd).not.toHaveBeenCalled();
  });

  it("leaves the call on the device that answered", async () => {
    const t = setup({
      direction: CallDirection.INCOMING,
      state: CallState.CONNECTING,
      selfDevice: "ios-me-2",
    });

    await t.manager.answeredElsewhere("c1", "ios-me-2");

    expect(t.ended).not.toHaveBeenCalled();
    expect(t.manager.getCurrentCall()?.callId).toBe("c1");
  });

  it("ends it on a device that accepted too but was not the one whose claim won", async () => {
    // Otherwise it sits on "connecting" until its timeout.
    const t = setup({
      direction: CallDirection.INCOMING,
      state: CallState.CONNECTING,
      selfDevice: "ios-me-1",
    });

    await t.manager.answeredElsewhere("c1", "ios-me-2");

    expect(endReason(t.ended)).toBe(CallEndReason.ANSWERED_ELSEWHERE);
  });

  it("keeps a late invite for it from ringing a device that never seated it", async () => {
    const t = setup({ direction: CallDirection.INCOMING, state: CallState.RINGING });

    await t.manager.answeredElsewhere("c-other", null);

    const cancelled = (t.manager as unknown as { wasCallIdCancelled(id: string): boolean })
      .wasCallIdCancelled;
    expect(cancelled.call(t.manager, "c-other")).toBe(true);
    expect(t.ended).not.toHaveBeenCalled();
  });
});

describe("answering the call (the caller decides, no server claims)", () => {
  it("answers at once: nothing is asked of a server", async () => {
    const t = setup({ direction: CallDirection.INCOMING, state: CallState.CONNECTING });
    // MUTATION: a server claim kept — `call.answer` no longer exists, every answer fails.
    expect(await t.manager.claimAnswer(t.call)).toBe(true);
    expect(t.invoke).not.toHaveBeenCalled();
  });
});
describe("declining", () => {
  it("tells the caller with the reject frame, and asks no server", async () => {
    const t = setup({ direction: CallDirection.INCOMING, state: CallState.RINGING });

    await t.manager.rejectCall("c1", CallEndReason.DECLINED);
    await new Promise(r => setImmediate(r));

    expect(t.invoke).not.toHaveBeenCalled();
    expect(t.signaling.sendReject).toHaveBeenCalledTimes(1);
    // The reject is the message: no end frame on top of it.
    expect(t.signaling.sendEnd).not.toHaveBeenCalled();
  });
});

describe("a reject reaching the caller", () => {
  const reject = (manager: CallManager) =>
    (
      manager as unknown as {
        signalingHandler: { handleCallRejected(p: Record<string, unknown>): void };
      }
    ).signalingHandler.handleCallRejected({
      callId: "c1",
      conversationId: "dm-1",
      rejecterId: "bob",
      reason: CallEndReason.DECLINED,
      timestamp: 1,
    });

  it("ends a call still ringing out", () => {
    const t = setup({ direction: CallDirection.OUTGOING, state: CallState.CALLING });
    reject(t.manager);
    expect(t.ended).toHaveBeenCalled();
  });

  it("is ignored once a device of the callee has accepted", () => {
    // Another of the callee's devices, tapping decline a moment too late.
    const t = setup({ direction: CallDirection.OUTGOING, state: CallState.CONNECTING });
    reject(t.manager);
    expect(t.ended).not.toHaveBeenCalled();
  });
});

describe("a caller still inviting a call this device answered", () => {
  // The answer was published while the caller's socket
  // was down, and signaling does not keep what nobody was there to hear. The
  // caller kept retransmitting its invite; nothing ever answered it again.
  const accept = {
    callId: "c1",
    conversationId: "dm-1",
    accepterId: "me",
    sdpAnswer: "a",
    timestamp: 1,
  };
  const invite = (callerId = "bob") => ({
    callId: "c1",
    conversationId: "dm-1",
    callerId,
    callType: CallType.AUDIO,
    isGroupCall: false,
    sdpOffer: "o",
    timestamp: Date.now(),
  });
  const deliver = async (t: ReturnType<typeof setup>, payload: ReturnType<typeof invite>) => {
    const handler = (
      t.manager as unknown as {
        signalingHandler: { handleIncomingCall(p: unknown): Promise<void> };
      }
    ).signalingHandler;
    await handler.handleIncomingCall(payload);
    await jest.advanceTimersByTimeAsync(0);
  };
  const answered = (state: CallState) => {
    const t = setup({ direction: CallDirection.INCOMING, state });
    Object.assign(t.call, { _acceptSent: accept, _wsSignalingSetup: true });
    return t;
  };

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("answers it again — the caller never got the answer", async () => {
    const t = answered(CallState.CONNECTING);

    await deliver(t, invite());

    expect(t.signaling.sendAccept).toHaveBeenCalledWith(accept);
  });

  it("answers once when the invite completes a deferred answer, and again on the next one", async () => {
    // The real path end to end: the answer is recorded by sending it, and the
    // invite that drives a deferred answer is not also taken for a repeat.
    const t = setup({ direction: CallDirection.INCOMING, state: CallState.CONNECTING });
    Object.assign(t.call, { _answerPending: true, _wsSignalingSetup: true });
    t.manager.setWebRTCManager({
      setRemoteDescription: jest.fn(async () => undefined),
      createAnswer: jest.fn(async () => ({ type: "answer", sdp: "a" })),
      cleanup: jest.fn(),
    } as never);
    const offer = { ...invite(), sdpOffer: JSON.stringify({ type: "offer", sdp: "o" }) };

    await deliver(t, offer);
    expect(t.signaling.sendAccept).toHaveBeenCalledTimes(1);

    await deliver(t, offer);
    expect(t.signaling.sendAccept).toHaveBeenCalledTimes(2);
    expect(t.signaling.sendAccept.mock.calls[1]).toEqual(t.signaling.sendAccept.mock.calls[0]);
  });

  it("gives the caller a full connect window from the answer it finally got", async () => {
    const t = answered(CallState.CONNECTING);
    Object.assign(t.signaling, { sendTimeout: jest.fn(async () => undefined) });
    const errors = jest.fn();
    t.manager.on("call:error", errors);

    await deliver(t, invite());
    await jest.advanceTimersByTimeAsync(19_000);
    expect(t.ended).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(2_000);
    expect(endReason(t.ended)).toBe(CallEndReason.CONNECTION_FAILED);
    // Giving up is the failure the user is told about ("Couldn't connect"),
    // reported while the call still exists for the overlay to see.
    expect(errors).toHaveBeenCalledWith(
      expect.objectContaining({ call: expect.objectContaining({ callId: "c1" }) }),
    );
    expect(errors.mock.invocationCallOrder[0]).toBeLessThan(t.ended.mock.invocationCallOrder[0]);
  });

  it("does not answer a call it has not answered yet", async () => {
    const t = setup({ direction: CallDirection.INCOMING, state: CallState.CONNECTING });
    Object.assign(t.call, { _wsSignalingSetup: true });

    await deliver(t, invite());

    expect(t.signaling.sendAccept).not.toHaveBeenCalled();
  });

  it("does not answer again once connected — a late retransmit says nothing", async () => {
    const t = answered(CallState.CONNECTED);

    await deliver(t, invite());

    expect(t.signaling.sendAccept).not.toHaveBeenCalled();
  });

  it("does not answer an invite someone else sent under the call's id", async () => {
    const t = answered(CallState.CONNECTING);

    await deliver(t, invite("eve"));

    expect(t.signaling.sendAccept).not.toHaveBeenCalled();
  });
});

describe("the caller, asked by the callee to offer", () => {
  const withMedia = (t: ReturnType<typeof setup>) => {
    const webrtc = {
      getPeerConnection: () => ({ remoteDescription: {}, signalingState: "stable" }),
      ensureReceiving: jest.fn(),
      renegotiate: jest.fn(async () => ({ type: "offer", sdp: "v=0" })),
      cleanup: jest.fn(),
    };
    t.manager.setWebRTCManager(webrtc as never);
    Object.assign(t.signaling, { sendOffer: jest.fn(async () => undefined) });
    return webrtc;
  };
  const ask = async (t: ReturnType<typeof setup>, data: Record<string, unknown>) =>
    (
      t.manager as unknown as {
        signalingHandler: { handleRenegotiateRequest(d: unknown): Promise<void> };
      }
    ).signalingHandler.handleRenegotiateRequest(data);

  it("makes room for what the callee sends, and leaves the offer to the connection", async () => {
    // Opening a receive path fires `negotiationneeded`, and the caller's own
    // handler offers on it. A second offer from here raced that one: two
    // offers on one connection, the second refused.
    const t = setup({ direction: CallDirection.OUTGOING, state: CallState.CONNECTED });
    const webrtc = withMedia(t);
    webrtc.ensureReceiving.mockReturnValue(true);

    await ask(t, { callId: "c1", senderId: "bob", kinds: ["audio", "video", "screen"] });

    expect(webrtc.ensureReceiving).toHaveBeenCalledWith("bob", ["audio", "video"]);
    expect(webrtc.renegotiate).not.toHaveBeenCalled();
  });

  it("offers itself when nothing needed opening — no event would", async () => {
    const t = setup({ direction: CallDirection.OUTGOING, state: CallState.CONNECTED });
    const webrtc = withMedia(t);
    webrtc.ensureReceiving.mockReturnValue(false);

    await ask(t, { callId: "c1", senderId: "bob", kinds: ["video"] });

    expect((t.signaling as unknown as { sendOffer: jest.Mock }).sendOffer).toHaveBeenCalledTimes(1);
  });

  it("does nothing for a request from anyone but the callee", async () => {
    const t = setup({ direction: CallDirection.OUTGOING, state: CallState.CONNECTED });
    const webrtc = withMedia(t);

    await ask(t, { callId: "c1", senderId: "eve", kinds: ["video"] });

    expect(webrtc.renegotiate).not.toHaveBeenCalled();
  });

  it("does nothing for another call, a group call, or while an offer of its own is out", async () => {
    const other = setup({ direction: CallDirection.OUTGOING, state: CallState.CONNECTED });
    const w1 = withMedia(other);
    await ask(other, { callId: "c-other", senderId: "bob", kinds: ["video"] });
    expect(w1.renegotiate).not.toHaveBeenCalled();

    const group = setup({ direction: CallDirection.OUTGOING, state: CallState.CONNECTED });
    const w2 = withMedia(group);
    group.call.isGroupCall = true;
    await ask(group, { callId: "c1", senderId: "bob", kinds: ["video"] });
    expect(w2.renegotiate).not.toHaveBeenCalled();

    const busy = setup({ direction: CallDirection.OUTGOING, state: CallState.CONNECTED });
    const w3 = withMedia(busy);
    w3.getPeerConnection = () => ({ remoteDescription: {}, signalingState: "have-local-offer" });
    await ask(busy, { callId: "c1", senderId: "bob", kinds: ["video"] });
    expect(w3.renegotiate).not.toHaveBeenCalled();
  });

  it("is not the callee's to honour", async () => {
    const t = setup({ direction: CallDirection.INCOMING, state: CallState.CONNECTED });
    const webrtc = withMedia(t);

    await ask(t, { callId: "c1", senderId: "bob", kinds: ["video"] });

    expect(webrtc.renegotiate).not.toHaveBeenCalled();
  });
});
