/**
 * The CallKit surface tells a Decline from a hang-up.
 *
 * CallKit reports "the user ended the call" for a Decline of a ringing call and
 * for a hang-up alike. The app ended both locally; a Decline has to reach the
 * server and the caller, and only an incoming call the user never answered is
 * one. Routed by the service itself, not through an event the overlay listens
 * to: a Decline pressed while the app is cold-starting is replayed by CallKit
 * before any listener is attached.
 *
 * Runs the REAL CallKeepService.ios; react-native-callkeep, PushKit and the
 * call manager behind it are fakes.
 *
 * A group ring's CallKit UUID names no call: an End replayed at a cold
 * start before the ring's report reached JS waits for that report, and is declined
 * as that ring.
 * MUTATION: declined as a 1:1 call by its UUID → "a group ring's End replayed before
 * its report is declined as that ring once the report names it".
 */

const mockHandlers: Record<string, (arg: never) => void> = {};
const mockCallKeep = {
  addEventListener: jest.fn((name: string, h: (arg: never) => void) => {
    mockHandlers[`callkeep:${name}`] = h;
  }),
  setup: jest.fn(async () => undefined),
  getCalls: jest.fn(async () => []),
  displayIncomingCall: jest.fn(),
  startCall: jest.fn(),
  setCurrentCallActive: jest.fn(),
  reportConnectedOutgoingCallWithUUID: jest.fn(),
  reportEndCallWithUUID: jest.fn(),
  endCall: jest.fn(),
  updateDisplay: jest.fn(),
};
// Resolved at call time: the import of the service below runs before this file's
// consts do.
jest.mock("react-native-callkeep", () => ({
  __esModule: true,
  default: new Proxy(
    {},
    { get: (_t, name: string) => (mockCallKeep as Record<string, unknown>)[name] },
  ),
}));
jest.mock("react-native-voip-push-notification", () => ({
  __esModule: true,
  default: {
    registerVoipToken: jest.fn(),
    addEventListener: (name: string, h: (arg: never) => void) => {
      mockHandlers[`voip:${name}`] = h;
    },
  },
}));
jest.mock("react-native-webrtc", () => ({
  RTCAudioSession: { audioSessionDidActivate: jest.fn(), audioSessionDidDeactivate: jest.fn() },
}));
jest.mock("@/state/stores/authStore", () => ({ authStore: { getState: () => ({}) } }));
// Every wake names its account by tag alone: this phone's tag table, scripted.
jest.mock("@/infrastructure/notify/pushTopicRuntime", () => ({
  pushTopicKeeper: () => ({
    accountForTag: async (tag: string) => (tag.startsWith("tag-") ? tag.slice(4) : null),
  }),
}));
const mockDecline = jest.fn(async (_callId: string, _account: string | null) => "recorded");
const mockRingOf = jest.fn();
const mockManager = {
  processIncomingInvite: jest.fn(async () => ({ busy: false })),
  judgeInvite: jest.fn((_p: unknown): string | null => null),
};
jest.mock("@/calling/managers/CallManager", () => ({
  declineFromNativeSurface: (callId: string, account: string | null, ring: unknown) => {
    mockRingOf(callId, ring);
    return mockDecline(callId, account);
  },
  getCallManager: () => mockManager,
  peekCallManager: () => mockManager,
}));

import { getCallKeepService } from "@/calling/native/CallKeepService.ios";
import { meshRingUuid } from "@/calling/native/callKitRing";
import { lockedRingCallUuid, ringFromWire, ringHash } from "@/data/crypto/v2/ringSeal";
import { logger } from "@/infrastructure/logger";

const ID = "7c1d4e5a-1111-4222-8333-444455556666";
const call = { callId: ID, callerName: "Bob", isVideo: false };

const fire = (name: string, arg: unknown) => mockHandlers[name]!(arg as never);
const settle = () => new Promise(r => setImmediate(r));

beforeAll(async () => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  await getCallKeepService().initialize({ appName: "AnChat" });
});

afterEach(() => {
  getCallKeepService().removeAllListeners();
});

describe("the user ends a call on CallKit", () => {
  it("declines an incoming call they never answered, under the account its push named", async () => {
    const keep = getCallKeepService();
    const named = "5d5d5d5d-1111-4222-8333-aaaabbbbcccc";
    fire("voip:notification", {
      callId: named,
      callerUserId: "bob",
      conversationId: "dm-1",
      hasVideo: false,
      callKind: "p2p",
      timestamp: Date.now(),
      // The account is the tag's, mapped on this phone: no wake names one.
      t: "tag-acct-1",
    });
    await settle();
    keep.removeAllListeners();

    fire("callkeep:endCall", { callUUID: named });
    await settle();

    // MUTATION: dropping the account hands the manager a decline of no account.
    expect(mockDecline).toHaveBeenCalledWith(named, "acct-1");
  });

  it("declines an incoming call they never answered", async () => {
    const keep = getCallKeepService();
    const ended = jest.fn();
    keep.on("callEnded", ended);
    keep.presentIncomingCall(call);

    fire("callkeep:endCall", { callUUID: ID });
    await settle();

    // MUTATION: emitting callEnded for it (the old route) ends the call locally
    // and tells nobody.
    expect(mockDecline).toHaveBeenCalledWith(ID, null);
    expect(ended).not.toHaveBeenCalled();
  });

  it("keeps a hang-up of a call they answered a hang-up", async () => {
    const keep = getCallKeepService();
    const ended = jest.fn();
    keep.on("callEnded", ended);
    keep.presentIncomingCall({ ...call, callId: "c-answered" });

    fire("callkeep:answerCall", { callUUID: "c-answered" });
    fire("callkeep:endCall", { callUUID: "c-answered" });
    await settle();

    expect(mockDecline).not.toHaveBeenCalled();
    expect(ended).toHaveBeenCalledWith({
      callId: "c-answered",
      callUUID: "c-answered",
      reason: "ENDED_BY_USER",
    });
  });

  it("keeps a hang-up of a call answered in the app a hang-up", async () => {
    // Accepted in-app: CallKit was never asked, but the call connected.
    const keep = getCallKeepService();
    const ended = jest.fn();
    keep.on("callEnded", ended);
    keep.presentIncomingCall({ ...call, callId: "c-inapp" });
    keep.reportCallConnected("c-inapp");

    fire("callkeep:endCall", { callUUID: "c-inapp" });
    await settle();

    expect(mockDecline).not.toHaveBeenCalled();
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it("keeps the end of an outgoing call a hang-up", async () => {
    const keep = getCallKeepService();
    const ended = jest.fn();
    keep.on("callEnded", ended);
    const out = "0f0f0f0f-1111-4222-8333-444455556666";
    keep.startCall(out, "Bob");

    fire("callkeep:endCall", { callUUID: out });
    await settle();

    expect(mockDecline).not.toHaveBeenCalled();
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it("ignores the end of a call it holds no entry for", async () => {
    // Not a replay: the echo of an end the app asked for itself.
    fire("callkeep:endCall", { callUUID: "c-unknown" });
    await settle();

    expect(mockDecline).not.toHaveBeenCalled();
  });
});

describe("a Decline pressed while the app was starting", () => {
  const replay = (events: unknown[]) => fire("callkeep:didLoadWithEvents", events);
  const push = () =>
    fire("voip:notification", {
      callId: ID,
      callerUserId: "bob",
      conversationId: "dm-1",
      hasVideo: false,
      callKind: "p2p",
      timestamp: Date.now(),
    });

  it("is declined from the replayed CallKit action, before the push that names the call is read", async () => {
    // RNCallKeep replays its cached actions at setup, PushKit's push later: the
    // service holds no entry for the call yet, and the id is the CallKit UUID.
    replay([{ name: "RNCallKeepPerformEndCallAction", data: { callUUID: ID.toUpperCase() } }]);
    await settle();

    // MUTATION: ignoring an End for an unknown call (the old `if (call)`) loses it.
    expect(mockDecline).toHaveBeenCalledWith(ID, null);
  });

  it("does not ring the call again when its push is replayed afterwards", async () => {
    replay([{ name: "RNCallKeepPerformEndCallAction", data: { callUUID: ID.toUpperCase() } }]);
    mockCallKeep.displayIncomingCall.mockClear();
    mockManager.processIncomingInvite.mockClear();

    push();
    await settle();

    // CallKit has ended this call for the user's Decline: showing it again
    // would ring a call they said no to.
    expect(mockCallKeep.displayIncomingCall).not.toHaveBeenCalled();
    expect(mockManager.processIncomingInvite).not.toHaveBeenCalled();
  });

  it("is a decline even when they had answered first, and that answer is never completed", async () => {
    const keep = getCallKeepService();
    const answered = jest.fn();
    keep.on("callAnswered", answered);

    replay([
      { name: "RNCallKeepPerformAnswerCallAction", data: { callUUID: ID.toUpperCase() } },
      { name: "RNCallKeepPerformEndCallAction", data: { callUUID: ID.toUpperCase() } },
    ]);
    push();
    await settle();

    expect(mockDecline).toHaveBeenCalledWith(ID, null);
    expect(answered).not.toHaveBeenCalled();
  });

  it("answered on CallKit before the push is read, then ended, is a hang-up", async () => {
    // The answer is stashed, the push seats the call and completes it: from
    // then on the call is an answered one.
    const keep = getCallKeepService();
    const ended = jest.fn();
    keep.on("callEnded", ended);

    // Another call: the ids declined above are remembered for the process.
    const other = "9a8b7c6d-5555-4666-8777-888899990000";
    replay([
      { name: "RNCallKeepPerformAnswerCallAction", data: { callUUID: other.toUpperCase() } },
    ]);
    fire("voip:notification", {
      callId: other,
      callerUserId: "bob",
      conversationId: "dm-1",
      hasVideo: false,
      callKind: "p2p",
      timestamp: Date.now(),
    });
    await settle();
    mockDecline.mockClear();
    fire("callkeep:endCall", { callUUID: other });
    await settle();

    expect(mockDecline).not.toHaveBeenCalled();
    expect(ended).toHaveBeenCalledTimes(1);
  });
});

describe("a push for a call the user has declined", () => {
  const push = (callId: string) =>
    fire("voip:notification", {
      callId,
      callerUserId: "bob",
      conversationId: "dm-1",
      hasVideo: false,
      callKind: "p2p",
      timestamp: Date.now(),
    });

  it("ends the CallKit call the push made AppDelegate report, and rings for nothing", async () => {
    // A duplicate delivery after a decline made in the app's lifetime (not only
    // the replay at boot): PushKit makes every push a reported call.
    const id = "11111111-aaaa-4bbb-8ccc-222233334444";
    getCallKeepService().presentIncomingCall({ ...call, callId: id });
    fire("callkeep:endCall", { callUUID: id });
    await settle();
    mockCallKeep.displayIncomingCall.mockClear();
    mockCallKeep.reportEndCallWithUUID.mockClear();

    push(id);
    await settle();

    // MUTATION: returning without reportEndCallWithUUID leaves a ringing ghost;
    // remembering only replayed ids lets the duplicate ring again.
    expect(mockCallKeep.reportEndCallWithUUID).toHaveBeenCalledWith(id, 1);
    expect(mockCallKeep.displayIncomingCall).not.toHaveBeenCalled();
  });

  it("clears an answer stashed for a call whose End was replayed", async () => {
    const id = "22222222-aaaa-4bbb-8ccc-333344445555";
    fire("callkeep:didLoadWithEvents", [
      { name: "RNCallKeepPerformAnswerCallAction", data: { callUUID: id.toUpperCase() } },
      { name: "RNCallKeepPerformEndCallAction", data: { callUUID: id.toUpperCase() } },
    ]);
    await settle();

    // MUTATION: the stash outlives the End it was answered before.
    expect(
      (getCallKeepService() as unknown as { pendingAnswerCallUUID: string | null })
        .pendingAnswerCallUUID,
    ).toBeNull();
  });
});

describe("a group ring declined before its report reached JS", () => {
  it("a group ring's End replayed before its report is declined as that ring once the report names it", async () => {
    const callId = "ab".repeat(16);
    const seat = "cd".repeat(16);
    const uuid = meshRingUuid(callId, seat);
    mockDecline.mockClear();
    mockRingOf.mockClear();
    // RNCallKeep's queue held the End and not the report (or the report came after it).
    fire("callkeep:didLoadWithEvents", [
      { name: "RNCallKeepPerformEndCallAction", data: { callUUID: uuid.toUpperCase() } },
    ]);
    await settle();
    // Its UUID is no call id: nothing is declined under it.
    expect(mockDecline).not.toHaveBeenCalled();

    // The AppDelegate's report of the ring, naming the call and the seat.
    fire("callkeep:didDisplayIncomingCall", {
      callUUID: uuid,
      fromPushKit: "1",
      payload: {
        type: "ring",
        ringState: "opened",
        callId,
        callerUserId: "bob",
        recipientUserId: "acct-1",
        hasVideo: false,
        callKind: "mesh",
        timestamp: Date.now(),
        startedAt: seat,
      },
    });
    await settle();
    expect(mockDecline).toHaveBeenCalledWith(callId, "acct-1");
    expect(mockRingOf).toHaveBeenCalledWith(callId, { kind: "mesh", ringId: seat });
    // CallKit ended it for the Decline: the report is ended, and nothing rings.
    expect(mockManager.processIncomingInvite).not.toHaveBeenCalledWith(
      expect.objectContaining({ callId }),
    );
  });
});

// The iOS audio module names every call by the CallKit UUID startCall returns: an
// incoming call's must be the one CallKit was given, never a call id.
describe("the CallKit UUID startCall returns for the audio module", () => {
  beforeEach(() => mockCallKeep.startCall.mockClear());

  it("is a group ring's own UUID, and starts no second CallKit call", () => {
    const keep = getCallKeepService();
    const groupId = "ef".repeat(16);
    const ringUuid = keep.presentIncomingCall({
      callId: groupId,
      callerName: "Bob",
      isVideo: false,
      ringId: "seat-1",
    });
    expect(ringUuid).toBe(meshRingUuid(groupId, "seat-1"));
    expect(keep.startCall(groupId, "Bob")).toBe(ringUuid);
    expect(mockCallKeep.startCall).not.toHaveBeenCalled();
  });

  it("is a ring's locked UUID once the ring reported before the first unlock is opened", async () => {
    const keep = getCallKeepService();
    const r = Buffer.alloc(797, 9).toString("base64");
    const locked = lockedRingCallUuid(ringFromWire(r));
    fire("voip:notification", { callId: locked, ringState: "unopened_locked", r });
    await settle();
    await settle();
    const real = "3e3e3e3e-1111-4222-8333-444455556666";
    expect(keep.adoptLockedRing(ringHash(ringFromWire(r)), real, "bob", "Bob")).toBe(true);
    expect(keep.startCall(real, "Bob")).toBe(locked);
    expect(mockCallKeep.startCall).not.toHaveBeenCalled();
  });

  it("refuses a group call's id with no CallKit call, by name, and gives CallKit nothing", () => {
    const warn = jest.spyOn(logger, "warn");
    const groupId = "12".repeat(16);
    expect(getCallKeepService().startCall(groupId, "Bob")).toBeNull();
    expect(mockCallKeep.startCall).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith("call.callkit_start_refused", {
      callId: groupId,
      why: "not_a_callkit_uuid",
    });
    warn.mockRestore();
  });
});
