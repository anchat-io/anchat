/**
 * A Decline made on the phone's own call surface is a decline.
 *
 * Seen with an iPhone callee and a Pixel caller: the VoIP push rang CallKit,
 * the sealed invite was not opened yet, the user pressed Decline. The app ended
 * the call LOCALLY (LOCAL_HANGUP) and sent nothing, so the caller kept
 * re-sending its invite and rang out to NO_ANSWER, and the callee's history
 * showed a missed call. No server holds the call: a decline is the
 * reject frame (`call.reject`, a stored deposit through the caller's door), sent
 * at once when the ring is open here, or — tapped on a push whose ring deposit
 * is not opened yet — the moment it opens (the decline asks for the pull).
 *
 * Runs the REAL CallManager, SignalingHandler and outbox on real SQLite; the
 * signaling socket, the native bridges and the rest of the composition root are
 * fakes, because this suite runs under Node.
 */

let mockInfra: Record<string, unknown> = {};
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => mockInfra,
  tryGetLocalFirstInfra: () => mockInfra,
  subscribeInfraChange: () => () => undefined,
}));
jest.mock("@/state/stores/authStore", () => ({ authStore: { getState: () => ({}) } }));
jest.mock("@/calling/managers/CallSignaling", () => ({
  CallSignaling: class {},
  sendBestEffort: (_s: string, p?: Promise<void>) => p?.catch(() => undefined),
  // The real one names a party-ended frame at info; no frame here fails that way,
  // so every failure is the WARN it keeps (call-frame-not-sent-log holds the split).
  logFrameFailure: (event: string, fields: Record<string, unknown>, err: unknown) =>
    jest.requireActual("@/infrastructure/logger").logger.warn(event, {
      ...fields,
      error: String(err),
    }),
}));
jest.mock("@/calling/audio/CallAudioController", () => ({ CallAudioController: class {} }));
jest.mock("@/infrastructure/turn", () => ({ TurnUnavailableError: class extends Error {} }));
const mockReportCallEnded = jest.fn();
jest.mock("@/calling/native/CallKeepService", () => {
  const noop = () => undefined;
  const keep = new Proxy(
    {},
    { get: (_t, name) => (name === "reportCallEnded" ? mockReportCallEnded : noop) },
  );
  return { getCallKeepService: () => keep };
});
// CallHistoryService (deriveStatus) is REAL; this is the one heavy leaf it pulls.
jest.mock("@/features/subscription", () => ({ getNftCollectionColor: () => null }));
jest.mock("expo-audio", () => ({}));
jest.mock("expo-image-picker", () => ({}));
jest.mock("@/auth/getAuthToken", () => ({ getAuthToken: async () => null }));
jest.mock("react-native-webrtc", () => ({
  MediaStream: class {},
  RTCPeerConnection: class {},
  RTCSessionDescription: class {},
  RTCIceCandidate: class {},
  mediaDevices: { getUserMedia: jest.fn() },
}));

import { CallManager } from "@/calling/managers/CallManager";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { EventEmitter } from "@/shared/EventEmitter";
import { deriveStatus } from "@/calling/services/CallHistoryService";
import { CallDirection as Dir } from "@/calling/types/CallTypes";
import {
  CallDirection,
  CallEndReason,
  CallState,
  CallType,
  type Call,
  type CallInvitePayload,
} from "@/calling/types/CallTypes";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

let f: LocalDbFixture;
let pulls = 0;
beforeEach(async () => {
  f = await makeLocalDb();
  pulls = 0;
  mockInfra = {
    db: f.db,
    outboxRepo: new OutboxRepository(f.db as never, "me"),
    selfUserId: () => "me",
    mailboxNotifications: {
      pull: async () => {
        pulls++;
      },
    },
  };
});
// A test that seats a call leaves its ring timer armed (30 s): stopped here, or
// it fires after the test, on a fake socket that has no `sendTimeout`, and
// takes the jest worker down with it.
const managers: CallManager[] = [];
afterEach(async () => {
  for (const m of managers.splice(0)) {
    m.clearRingTimeout();
    m.clearConnectTimeout();
  }
  await f.close();
});

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

/** The signaling socket: the real handler listens on it, the sends are recorded. */
function fakeSignaling(opts: { session: boolean }) {
  const s = new EventEmitter() as EventEmitter & Record<string, unknown>;
  Object.assign(s, {
    hasCallContext: () => true,
    hasSession: jest.fn(() => opts.session),
    sendEnd: jest.fn(async () => undefined),
    sendReject: jest.fn(async (..._a: unknown[]) => undefined),
    sendRing: jest.fn(async () => undefined),
    sendBusy: jest.fn(async () => undefined),
    setPeer: jest.fn(),
    clearPeer: jest.fn(),
  });
  return s as typeof s & {
    hasSession: jest.Mock;
    sendReject: jest.Mock;
    sendEnd: jest.Mock;
    setPeer: jest.Mock;
  };
}

function setup(
  opts: {
    seated?: { state: CallState; direction?: CallDirection };
    hasInfra?: boolean;
    session?: boolean;
  } = {},
) {
  const invoke = jest.fn(async (..._args: unknown[]) => ({}));
  const manager = new CallManager({
    userId: "me",
    turnService: () => ({}) as never,
    rpc: () => ({ invoke }) as never,
    hasInfra: () => opts.hasInfra ?? true,
  } as never);
  managers.push(manager);
  const signaling = fakeSignaling({ session: opts.session ?? true });
  (manager as unknown as { signaling: unknown }).signaling = signaling;
  (
    manager as unknown as { signalingHandler: { setupSignalingHandlers(s: unknown): void } }
  ).signalingHandler.setupSignalingHandlers(signaling);

  let call: Call | null = null;
  if (opts.seated) {
    const incoming = (opts.seated.direction ?? CallDirection.INCOMING) === CallDirection.INCOMING;
    call = manager.createCallObject({
      callId: "c1",
      conversationId: "dm-1",
      callType: CallType.AUDIO,
      direction: opts.seated.direction ?? CallDirection.INCOMING,
      callerId: incoming ? "bob" : "me",
      calleeId: incoming ? "me" : "bob",
      isGroupCall: false,
    });
    call.state = opts.seated.state;
    manager.setCurrentCall(call);
  }
  const ended = jest.fn();
  manager.on("call:ended", ended);
  return { manager, signaling, invoke, call, ended };
}

const invite = (callId = "c1"): CallInvitePayload => ({
  callId,
  conversationId: "dm-1",
  callerId: "bob",
  callerName: "Bob",
  callType: CallType.AUDIO,
  isGroupCall: false,
  timestamp: Date.now(),
});

const flush = () => new Promise(r => setImmediate(r));
describe("the user declines a call that rings on the native surface", () => {
  it("sends the caller the reject for a seated ringing call, and asks no server anything", async () => {
    const t = setup({ seated: { state: CallState.RINGING } });

    expect(await t.manager.declineFromNativeSurface("c1")).toBe("recorded");
    await flush();

    // MUTATION: endCall() here (the old route) sends no reject.
    expect(t.signaling.sendReject).toHaveBeenCalledWith(
      expect.objectContaining({ callId: "c1", reason: CallEndReason.DECLINED, rejecterId: "me" }),
    );
    expect(t.invoke).not.toHaveBeenCalled();
    const reason = (t.ended.mock.calls[0]?.[0] as { reason: string }).reason;
    expect(reason).toBe(CallEndReason.DECLINED);
    expect(t.manager.getCurrentCall()).toBeNull();
  });

  it("reads a DECLINED end as DECLINED and a local hang-up of a never-connected call as MISSED", () => {
    const base = { direction: Dir.INCOMING, connectedAt: undefined } as unknown as Call;
    expect(deriveStatus({ ...base, endReason: CallEndReason.DECLINED } as Call)).toBe("DECLINED");
    expect(deriveStatus({ ...base, endReason: CallEndReason.LOCAL_HANGUP } as Call)).toBe("MISSED");
  });

  it("declines a ring nothing is seated for from its id: queued, the mailbox pulled, never rung", async () => {
    const t = setup();

    expect(await t.manager.declineFromNativeSurface("c1")).toBe("queued");
    await flush();

    // The ring opens at this pull, and its reject goes then.
    // MUTATION: no pull — the reject waits for the next unrelated wake.
    expect(pulls).toBe(1);
    expect(t.invoke).not.toHaveBeenCalled();
    // MUTATION: not marked declined — the ring opening later rings.
    const result = await t.manager.processIncomingInvite(invite("c1"));
    expect(result).toEqual({ busy: false, dropped: true, declined: true });
    expect(t.manager.getCurrentCall()).toBeNull();
  });

  it("answers the ring that opens after the decline with the reject, over the session it made", async () => {
    const t = setup({ session: true });
    await t.manager.declineFromNativeSurface("c1");
    t.signaling.emit("invite", invite("c1"));
    await flush();
    await flush();
    expect(t.signaling.sendReject).toHaveBeenCalledWith(
      expect.objectContaining({ callId: "c1", reason: CallEndReason.DECLINED }),
    );
    expect(t.manager.getCurrentCall()).toBeNull();
  });

  it("leaves the call that IS seated alone when the decline is for another call", async () => {
    const t = setup({ seated: { state: CallState.CONNECTED } });
    await t.manager.declineFromNativeSurface("c2");
    await flush();
    expect(t.manager.getCurrentCall()?.callId).toBe("c1");
    expect(t.signaling.sendReject).not.toHaveBeenCalled();
  });

  it("is held, not lost, when there is no infra to send it through", async () => {
    const t = setup({ seated: { state: CallState.RINGING }, hasInfra: false });
    const settled = await t.manager.declineFromNativeSurface("c1");
    expect(settled).toBe("held");
    expect(t.signaling.sendReject).not.toHaveBeenCalled();
  });
});

describe("a second delivery of a call while its first is being seated", () => {
  it("keeps the offer the second carried for the seat the first is making", async () => {
    const t = setup();
    let release: () => void = () => {};
    const looked = new Promise<void>(r => (release = r));
    jest.spyOn(t.manager, "resolveUserProfile").mockImplementation(async () => {
      await looked;
      return {};
    });
    // The push ring (no offer) is mid-seat when the stored ring (with the offer) opens.
    const first = t.manager.processIncomingInvite(invite("c9"));
    await flush();
    const second = await t.manager.processIncomingInvite({ ...invite("c9"), sdpOffer: "offer-9" });
    expect(second).toEqual({ busy: false });
    release();
    await first;
    // MUTATION: the second delivery dropped whole — no retransmit comes, and the answer never goes.
    expect(
      (t.manager.getCurrentCall() as (Call & { _pendingOffer?: string }) | null)?._pendingOffer,
    ).toBe("offer-9");
  });
});

describe("the ghost-ring judgement asked before a ring is shown", () => {
  const old = (callId: string): CallInvitePayload => ({
    ...invite(callId),
    timestamp: Date.now() - 5 * 60_000,
  });

  it("judges stale, cancelled and declined rings, and does nothing while judging", async () => {
    const t = setup();
    t.manager.markCallIdCancelled("c2");
    await t.manager.declineFromNativeSurface("c3");
    mockReportCallEnded.mockClear();
    expect(t.manager.judgeInvite(old("c1"))).toBe("stale");
    expect(t.manager.judgeInvite(invite("c1"))).toBeNull();
    expect(t.manager.judgeInvite(invite("c2"))).toBe("cancelled");
    expect(t.manager.judgeInvite(invite("c3"))).toBe("declined_here");
    // MUTATION: the judgement ends the native ring itself — a path that asks before it presents
    // ends a ring it never showed, and the guard after it ends it twice.
    expect(mockReportCallEnded).not.toHaveBeenCalled();
  });

  it("judges a group call's ring by its age alone: its id outlives one invitation", () => {
    const t = setup();
    t.manager.markCallIdCancelled("g1");
    const mesh = { ...invite("g1"), callKind: "mesh" as const, ringId: "r2" };
    // MUTATION: the cancelled id read for a group ring — its next invitation is never shown.
    expect(t.manager.judgeInvite(mesh)).toBeNull();
    expect(t.manager.judgeInvite({ ...mesh, timestamp: Date.now() - 5 * 60_000 })).toBe("stale");
  });

  it("still drops the same stale invite on arrival and ends its native ring, as before", async () => {
    const t = setup();
    // The MISSED row's own write is covered elsewhere; here only that it is asked for.
    const recorded = jest
      .spyOn(
        t.manager as unknown as { recordUnseatedMissed(p: unknown): Promise<void> },
        "recordUnseatedMissed",
      )
      .mockResolvedValue(undefined);
    mockReportCallEnded.mockClear();
    expect(await t.manager.processIncomingInvite(old("c4"))).toEqual({
      busy: false,
      dropped: true,
    });
    expect(recorded).toHaveBeenCalledWith(expect.objectContaining({ callId: "c4" }));
    expect(mockReportCallEnded).toHaveBeenCalledWith("c4", CallEndReason.CANCELLED);
  });
});
