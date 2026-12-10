/**
 * A block ends the 1:1 call between the two.
 *
 * Three roads lead to the same end and the same reason:
 *  - the blocking device itself, which holds the call and ends it as a hang-up
 *    does (CallManager.endedByBlock, fromServer false);
 *  - the blocker's other devices and the person blocked, by user.blocked
 *    (endedByBlock, fromServer true: the server has the block);
 *  - the call's own call.ended carrying the block (`end_reason: "blocked"`,
 *    endedOnServer), which reaches a device that was offline.
 * A Space is never ended by a block, nor a call with anyone else.
 *
 * A calls-only block ("don't call me") takes the same three roads
 * with a reason of its own, CALLS_BLOCKED_BY_YOU, and ends only the call the
 * blocker is rung for: a call the blocker placed stands, and the person blocked
 * is never told — their device ends the call as any remote hang-up.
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

describe("the device that blocks", () => {
  it("ends a RINGING call it was rung by, as a hang-up does, with its own reason", async () => {
    const t = setup({ direction: CallDirection.INCOMING, state: CallState.RINGING });

    await t.manager.endedByBlock("me", "bob", "USER", { fromServer: false });

    expect(endReason(t.ended)).toBe(CallEndReason.BLOCKED_BY_YOU);
    expect(t.signaling.sendEnd).toHaveBeenCalledTimes(1);
  });

  it("ends a call it is placing: its end frame is the ring's end, and no server is asked", async () => {
    const t = setup({ direction: CallDirection.OUTGOING, state: CallState.CALLING });

    await t.manager.endedByBlock("me", "bob", "USER", { fromServer: false });

    expect(endReason(t.ended)).toBe(CallEndReason.BLOCKED_BY_YOU);
    // Before an answer the end frame goes as `call.cancel` with `r` phase end (CallSignaling).
    expect(t.signaling.sendEnd).toHaveBeenCalledTimes(1);
    expect(t.invoke).not.toHaveBeenCalled();
  });

  it("ends a LIVE call", async () => {
    const t = setup({ direction: CallDirection.OUTGOING, state: CallState.CONNECTED });
    t.call.connectedAt = Date.now() - 5000;

    await t.manager.endedByBlock("me", "bob", "USER", { fromServer: false });

    expect(endReason(t.ended)).toBe(CallEndReason.BLOCKED_BY_YOU);
  });

  it("the call stack is reached through endCallsOnBlock, the use case's hand", async () => {
    const t = setup({ direction: CallDirection.OUTGOING, state: CallState.CALLING });
    jest
      .spyOn(await import("@/calling/managers/CallManager"), "peekCallManager")
      .mockReturnValue(t.manager);

    await endCallsOnBlock("me", "bob", "USER");

    expect(endReason(t.ended)).toBe(CallEndReason.BLOCKED_BY_YOU);
    expect(t.signaling.sendEnd).toHaveBeenCalledTimes(1);
  });
});

describe("a device told of a block by sync", () => {
  it("the person blocked: a LIVE call ends with the other's block, saying nothing back", async () => {
    const t = setup({ direction: CallDirection.INCOMING, state: CallState.CONNECTED });

    await t.manager.endedByBlock("bob", "me", "USER", { fromServer: true });

    expect(endReason(t.ended)).toBe(CallEndReason.BLOCKED_BY_THEM);
    expect(t.signaling.sendEnd).not.toHaveBeenCalled();
    expect(t.invoke).not.toHaveBeenCalled();
  });

  it("the blocker's other device: a ringing call ends as this account's own block", async () => {
    const t = setup({ direction: CallDirection.INCOMING, state: CallState.RINGING });

    await t.manager.endedByBlock("me", "bob", "USER", { fromServer: true });

    expect(endReason(t.ended)).toBe(CallEndReason.BLOCKED_BY_YOU);
    expect(t.signaling.sendEnd).not.toHaveBeenCalled();
  });

  it("a late invite for the ended call must not ring", async () => {
    const t = setup({ direction: CallDirection.INCOMING, state: CallState.RINGING });

    await t.manager.endedByBlock("bob", "me", "USER", { fromServer: true });

    const cancelled = (t.manager as unknown as { wasCallIdCancelled(id: string): boolean })
      .wasCallIdCancelled;
    expect(cancelled.call(t.manager, "c1")).toBe(true);
  });
});

describe("a block ends nothing but the 1:1 call between the two", () => {
  it("a call with someone else", async () => {
    const t = setup({ direction: CallDirection.INCOMING, state: CallState.CONNECTED });

    await t.manager.endedByBlock("me", "carol", "USER", { fromServer: false });
    await t.manager.endedByBlock("carol", "me", "USER", { fromServer: true });

    expect(t.ended).not.toHaveBeenCalled();
  });

  it("a block between two other people", async () => {
    const t = setup({ direction: CallDirection.INCOMING, state: CallState.CONNECTED });

    await t.manager.endedByBlock("bob", "carol", "USER", { fromServer: true });

    expect(t.ended).not.toHaveBeenCalled();
  });

  it("a Space, though the person blocked is in it", async () => {
    const t = setup({
      direction: CallDirection.OUTGOING,
      state: CallState.CONNECTED,
      group: true,
    });
    // Even a Space call object that names the person as its other end.
    t.call.calleeId = "bob";

    await t.manager.endedByBlock("me", "bob", "USER", { fromServer: false });

    expect(t.ended).not.toHaveBeenCalled();
    expect(t.manager.getCurrentCall()?.callId).toBe("c1");
  });

  it("no call at all", async () => {
    const t = setup({ direction: CallDirection.INCOMING, state: CallState.CONNECTED });
    await t.manager.endedByBlock("me", "bob", "USER", { fromServer: true });
    t.ended.mockClear();

    await t.manager.endedByBlock("me", "bob", "USER", { fromServer: true });

    expect(t.ended).not.toHaveBeenCalled();
  });
});

describe("a calls-only block", () => {
  it("the blocking device ends a call it is RUNG for, as a hang-up does, with its own reason", async () => {
    const t = setup({ direction: CallDirection.INCOMING, state: CallState.RINGING });

    await t.manager.endedByBlock("me", "bob", "CALLS", { fromServer: false });

    expect(endReason(t.ended)).toBe(CallEndReason.CALLS_BLOCKED_BY_YOU);
    expect(t.signaling.sendEnd).toHaveBeenCalledTimes(1);
  });

  it("ends a LIVE call it was rung for", async () => {
    const t = setup({ direction: CallDirection.INCOMING, state: CallState.CONNECTED });
    t.call.connectedAt = Date.now() - 5000;

    await t.manager.endedByBlock("me", "bob", "CALLS", { fromServer: false });

    expect(endReason(t.ended)).toBe(CallEndReason.CALLS_BLOCKED_BY_YOU);
  });

  it("a call the blocker PLACED stands: blocking calls is no hang-up of one's own call", async () => {
    const t = setup({ direction: CallDirection.OUTGOING, state: CallState.CALLING });

    await t.manager.endedByBlock("me", "bob", "CALLS", { fromServer: false });
    await t.manager.endedByBlock("me", "bob", "CALLS", { fromServer: true });

    expect(t.ended).not.toHaveBeenCalled();
    expect(t.signaling.sendEnd).not.toHaveBeenCalled();
    expect(t.manager.getCurrentCall()?.callId).toBe("c1");
  });

  it("the person blocked is never told: their device ends nothing by the block", async () => {
    const t = setup({ direction: CallDirection.OUTGOING, state: CallState.CALLING });

    await t.manager.endedByBlock("bob", "me", "CALLS", { fromServer: true });

    expect(t.ended).not.toHaveBeenCalled();
  });

  it("the blocker's other device: a ringing call ends as this account's own calls block, saying nothing back", async () => {
    const t = setup({ direction: CallDirection.INCOMING, state: CallState.RINGING });

    await t.manager.endedByBlock("me", "bob", "CALLS", { fromServer: true });

    expect(endReason(t.ended)).toBe(CallEndReason.CALLS_BLOCKED_BY_YOU);
    expect(t.signaling.sendEnd).not.toHaveBeenCalled();
    expect(t.invoke).not.toHaveBeenCalled();
  });

  it("ends nothing but the call with the person: not a Space, not a call with someone else", async () => {
    const other = setup({ direction: CallDirection.INCOMING, state: CallState.CONNECTED });
    await other.manager.endedByBlock("me", "carol", "CALLS", { fromServer: false });
    expect(other.ended).not.toHaveBeenCalled();

    const space = setup({
      direction: CallDirection.INCOMING,
      state: CallState.CONNECTED,
      group: true,
    });
    space.call.callerId = "bob";
    await space.manager.endedByBlock("me", "bob", "CALLS", { fromServer: false });
    expect(space.ended).not.toHaveBeenCalled();
  });

  it("the call stack is reached through endCallsOnBlock with the scope", async () => {
    const t = setup({ direction: CallDirection.INCOMING, state: CallState.RINGING });
    jest
      .spyOn(await import("@/calling/managers/CallManager"), "peekCallManager")
      .mockReturnValue(t.manager);

    await endCallsOnBlock("me", "bob", "CALLS");

    expect(endReason(t.ended)).toBe(CallEndReason.CALLS_BLOCKED_BY_YOU);
  });
});

describe("a group call", () => {
  it("goes on: the person blocked is taken out of this phone's call, nothing ends", async () => {
    const t = setup({ direction: CallDirection.OUTGOING, state: CallState.CONNECTED });
    t.call.mesh = { originCallId: "c0", ringConversationId: null, ringId: null };
    const mesh = (t.manager as unknown as { mesh: { partyBlocked: jest.Mock } }).mesh;
    mesh.partyBlocked = jest.fn(async () => undefined);
    await t.manager.endedByBlock("me", "bob", "USER", { fromServer: false });
    // MUTATION: ended as a 1:1 call — a block of one party ends the call for this phone.
    expect(t.ended).not.toHaveBeenCalled();
    expect(mesh.partyBlocked).toHaveBeenCalledWith("c1", "bob");
  });
});
