/**
 * The notification's Answer on Android is never lost.
 *
 * "the push has an Answer button that does nothing, then
 * the full-screen call comes up and that one answers". Three defects stood
 * between the tap and the answer:
 *
 *  1. The answer began with a permission REQUEST even when the permission was
 *     held, and an Android request waits for MainActivity to resume — so the
 *     accept sat parked while the call kept ringing and the in-app incoming
 *     screen came up over it.
 *  2. That in-app screen then answered the same call a second time.
 *  3. An Answer that arrived before the call could be seated was discarded,
 *     with nothing in the log — and "not seated yet" and "refused" were one
 *     answer, though one must be kept for replay and the other must not.
 *
 * Runs the REAL CallKeepService.android and permission gate; the native
 * bridges and the call manager behind the service are fakes. The manager's own
 * single answer per call is pinned in call-teardown.test.ts.
 */

const mockNative = {
  cancelNtfyCallNotification: jest.fn(async () => undefined),
  consumePendingNtfyCallAction: jest.fn(async () => null),
};
jest.mock(
  "anchat-ntfy",
  () =>
    new Proxy(
      {},
      {
        get: (_t, name: string) =>
          (mockNative as Record<string, unknown>)[name] ?? (() => undefined),
      },
    ),
  { virtual: true },
);

const mockManager = {
  on: () => undefined,
  processIncomingInvite: jest.fn(async () => ({ busy: false })),
  getCurrentCall: jest.fn((): { callId: string; state?: string; callerId?: string } | null => null),
  markCallIdCancelled: () => undefined,
  noteTakenElsewhere: jest.fn(),
  getUserId: () => "me",
};
let mockManagerReady = true;
jest.mock("@/calling/managers/CallManager", () => ({
  getCallManager: () => {
    if (!mockManagerReady) throw new Error("CallManager not initialized");
    return mockManager;
  },
}));

const mockPermissions = {
  getRecordingPermissionsAsync: jest.fn(async () => ({ status: "granted" })),
  requestRecordingPermissionsAsync: jest.fn(async () => ({ status: "granted" })),
  getCameraPermissionsAsync: jest.fn(async () => ({ status: "granted" })),
  requestCameraPermissionsAsync: jest.fn(async () => ({ status: "granted" })),
};
jest.mock("expo-audio", () => ({
  getRecordingPermissionsAsync: () => mockPermissions.getRecordingPermissionsAsync(),
  requestRecordingPermissionsAsync: () => mockPermissions.requestRecordingPermissionsAsync(),
}));
jest.mock("expo-image-picker", () => ({
  getCameraPermissionsAsync: () => mockPermissions.getCameraPermissionsAsync(),
  requestCameraPermissionsAsync: () => mockPermissions.requestCameraPermissionsAsync(),
}));
jest.mock("react-native-webrtc", () => ({
  MediaStream: class {},
  RTCPeerConnection: class {},
  RTCSessionDescription: class {},
  RTCIceCandidate: class {},
  mediaDevices: {},
}));

import { getCallKeepService } from "@/calling/native/CallKeepService.android";
import { ensureMediaPermissions } from "@/calling/managers/WebRTCManager";
import { logger } from "@/infrastructure/logger";

const accept = (callId: string) =>
  (
    getCallKeepService() as unknown as {
      handleCallPush: (e: { event: string; payload: string }) => Promise<void>;
    }
  ).handleCallPush({
    event: "accept",
    payload: JSON.stringify({ callId, callerId: "bob", conversationId: "dm-1" }),
  });

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

describe("an Answer tapped on the notification", () => {
  it("keeps the answer for replay when there is no call manager to seat it yet", async () => {
    // The boot race: JS is up, the manager is not.
    mockManagerReady = false;
    const warn = jest.spyOn(logger, "warn");
    const answered = jest.fn();
    getCallKeepService().on("callAnswered", answered);

    await accept("c1");
    mockManagerReady = true;

    expect(mockManager.processIncomingInvite).not.toHaveBeenCalled();
    expect(answered).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith("call.notification_accept_deferred", { callId: "c1" });
    // The persisted copy is the only record the user answered.
    expect(mockNative.consumePendingNtfyCallAction).not.toHaveBeenCalled();
  });

  it("drops the answer when the call was refused, so no later replay answers it", async () => {
    // Busy, cancelled or stale: the caller has been told; the answer is spent.
    mockManager.getCurrentCall.mockReturnValue(null);
    const warn = jest.spyOn(logger, "warn");
    const answered = jest.fn();
    getCallKeepService().on("callAnswered", answered);

    await accept("c3");

    expect(answered).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith("call.notification_accept_refused", {
      callId: "c3",
      outcome: "refused",
    });
    expect(mockNative.consumePendingNtfyCallAction).toHaveBeenCalled();
  });

  it("drops the answer when seating it threw — a replay would fail the same way", async () => {
    // Not the boot race: the manager is there and failed.
    mockManager.processIncomingInvite.mockRejectedValueOnce(new Error("profile lookup failed"));
    mockManager.getCurrentCall.mockReturnValue(null);
    const error = jest.spyOn(logger, "error");
    const answered = jest.fn();
    getCallKeepService().on("callAnswered", answered);

    await accept("c4");

    expect(answered).not.toHaveBeenCalled();
    expect(mockNative.cancelNtfyCallNotification).not.toHaveBeenCalled();

    expect(error).toHaveBeenCalledWith("call.seat_failed", {
      callId: "c4",
      error: "Error: profile lookup failed",
    });
    expect(mockNative.consumePendingNtfyCallAction).toHaveBeenCalled();
  });

  it("answers, and drops the persisted copy, once the call is seated", async () => {
    mockManager.getCurrentCall.mockReturnValue({ callId: "c2" });
    const answered = jest.fn();
    getCallKeepService().on("callAnswered", answered);

    await accept("c2");

    expect(answered).toHaveBeenCalledWith({ callId: "c2", callUUID: "c2" });
    expect(mockNative.consumePendingNtfyCallAction).toHaveBeenCalled();
  });
});

describe("a cancel push for a call", () => {
  const cancel = (callId: string, callerId = "bob") =>
    (
      getCallKeepService() as unknown as {
        handleCallPush: (e: { event: string; payload: string }) => Promise<void>;
      }
    ).handleCallPush({
      event: "call.ended",
      payload: JSON.stringify({ callId, callerId, conversationId: "dm-1" }),
    });

  it("stops it while it rings, saying the caller ended the ring", async () => {
    mockManager.getCurrentCall.mockReturnValue({
      callId: "c5",
      state: "RINGING",
      callerId: "bob",
    });
    const ended = jest.fn();
    getCallKeepService().on("callEnded", ended);

    await cancel("c5");

    // MUTATION: no `ringEnd` — the overlay hangs up (LOCAL_HANGUP) and keeps it as missed.
    expect(ended).toHaveBeenCalledWith({ callId: "c5", callUUID: "c5", ringEnd: { own: false } });
    expect(mockManager.noteTakenElsewhere).not.toHaveBeenCalled();
  });

  it("says another device of the account answered when the seal is the account's own", async () => {
    // Answered on the other phone, kept as missed on the Pixel.
    mockManager.getCurrentCall.mockReturnValue({
      callId: "c7",
      state: "RINGING",
      callerId: "bob",
    });
    const ended = jest.fn();
    getCallKeepService().on("callEnded", ended);

    await cancel("c7", "me");

    expect(ended).toHaveBeenCalledWith({ callId: "c7", callUUID: "c7", ringEnd: { own: true } });
    expect(mockManager.noteTakenElsewhere).toHaveBeenCalledWith("c7");
  });

  it("keeps the account's word even when the caller's end already stopped the ring", async () => {
    // Nothing is seated any more: the word must still reach the ring kept as unsettled.
    mockManager.getCurrentCall.mockReturnValue(null);
    mockManager.noteTakenElsewhere.mockClear();
    const ended = jest.fn();
    getCallKeepService().on("callEnded", ended);

    await cancel("c8", "me");

    // MUTATION: the own seal dropped with no call seated — the ring is kept as missed.
    expect(mockManager.noteTakenElsewhere).toHaveBeenCalledWith("c8");
    expect(ended).not.toHaveBeenCalled();
  });

  it("ends nothing when the ring's end names another caller than the call's", async () => {
    mockManager.getCurrentCall.mockReturnValue({
      callId: "c5",
      state: "RINGING",
      callerId: "carol",
    });
    const ended = jest.fn();
    getCallKeepService().on("callEnded", ended);

    await cancel("c5");

    // MUTATION: the caller not compared — anyone holding a ring key ends another's call by its id.
    expect(ended).not.toHaveBeenCalled();
  });

  it("does not hang up a call this device has answered", async () => {
    // A sibling's decline racing this device's answer.
    mockManager.getCurrentCall.mockReturnValue({ callId: "c6", state: "CONNECTING" });
    const ended = jest.fn();
    getCallKeepService().on("callEnded", ended);

    await cancel("c6");

    expect(ended).not.toHaveBeenCalled();
  });
});

describe("the permission check an answer starts with", () => {
  it("asks for nothing that is already granted", async () => {
    // A request goes through MainActivity and waits for it to resume.
    await ensureMediaPermissions("VIDEO");

    expect(mockPermissions.requestRecordingPermissionsAsync).not.toHaveBeenCalled();
    expect(mockPermissions.requestCameraPermissionsAsync).not.toHaveBeenCalled();
  });

  it("asks for what is missing", async () => {
    mockPermissions.getRecordingPermissionsAsync.mockResolvedValueOnce({ status: "undetermined" });

    await ensureMediaPermissions("AUDIO");

    expect(mockPermissions.requestRecordingPermissionsAsync).toHaveBeenCalledTimes(1);
  });
});

describe("a call wake seats the call from its ids", () => {
  // The wake contract: no callType, no callerName; hasVideo and
  // callKind say what the call is ("p2p", no conversation type),
  // callerUserId who rings.
  const invite = async (fields: Record<string, unknown>) => {
    mockManager.processIncomingInvite.mockClear();
    await (
      getCallKeepService() as unknown as {
        handleCallPush: (e: { event: string; payload: string }) => Promise<void>;
      }
    ).handleCallPush({
      event: "call.invite",
      payload: JSON.stringify({
        kind: "wake",
        v: 1,
        type: "call.invite",
        recipientUserId: "me",
        callId: "w1",
        conversationId: "dm-1",
        callerUserId: "bob",
        startedAt: "2026-11-03T10:00:00.000Z",
        timestamp: 1_788_000_000_000,
        ...fields,
      }),
    });
    return (mockManager.processIncomingInvite.mock.calls[0] as unknown[])[0] as Record<
      string,
      unknown
    >;
  };

  it.each([
    [{ callKind: "p2p", hasVideo: false }, "AUDIO", false],
    [{ callKind: "p2p", hasVideo: true }, "VIDEO", false],
  ])("%j is a %s call", async (fields, callType, isGroupCall) => {
    const seated = await invite(fields);
    expect(seated).toMatchObject({
      callId: "w1",
      callerId: "bob",
      callType,
      isGroupCall,
      timestamp: 1_788_000_000_000,
    });
  });

  it.each([[{ conversationType: "DIRECT" }], [{ callKind: "space" }]])(
    "a ring of %j is refused, not seated",
    async fields => {
      mockManager.processIncomingInvite.mockClear();
      // MUTATION: the kind check gone — a ring built the old way (or of a kind
      // nothing sends) seats a call this device cannot name.
      await (
        getCallKeepService() as unknown as {
          handleCallPush: (e: { event: string; payload: string }) => Promise<void>;
        }
      ).handleCallPush({
        event: "call.invite",
        payload: JSON.stringify({
          kind: "wake",
          v: 1,
          type: "call.invite",
          recipientUserId: "me",
          callId: "w2",
          conversationId: "dm-1",
          callerUserId: "bob",
          hasVideo: false,
          timestamp: 1_788_000_000_000,
          ...fields,
        }),
      });
      expect(mockManager.processIncomingInvite).not.toHaveBeenCalled();
    },
  );
});
