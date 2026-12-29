/**
 * A group call's ring on the iPhone, as CallKeepService.ios decides it.
 *
 * The JS side of a ring: each ring of a group call is shown under a CallKit
 * UUID of its own (callKitRing.ts), the one the AppDelegate reported its push
 * under; a group call rung again after the user declined it on CallKit is
 * PRESENTED under its new UUID and never ended by the app, whether or not the
 * live signaling showed the earlier ring first; a 1:1 call's push after a
 * decline is ended at once, under its id, as before; and what CallKit answers
 * to every incoming report is logged, a refusal by its code, with the call and
 * the ring its UUID stands for.
 *
 * Runs the REAL CallKeepService.ios; react-native-callkeep, PushKit, the
 * background time, the delivery and the call manager are fakes.
 *
 * MUTATIONS (each fails the named case, on a Jest-mapped copy):
 *   - CallKit's report answer not listened to            → "says what CallKit answered to a report, a refusal by its code"
 *   - the refusal logged as a success                     → "says what CallKit answered to a report, a refusal by its code"
 *   - the push shown under the call id (no ring UUID)     → "presents a group call rung again after the user declined its ring on CallKit"
 */
const mockHandlers: Record<string, (arg: never) => void> = {};
const mockCallKeep = {
  addEventListener: jest.fn((name: string, h: (arg: never) => void) => {
    mockHandlers[`callkeep:${name}`] = h;
  }),
  setup: jest.fn(async () => undefined),
  getCalls: jest.fn(async (): Promise<unknown[]> => []),
  getInitialEvents: jest.fn(async (): Promise<unknown[]> => []),
  displayIncomingCall: jest.fn(),
  startCall: jest.fn(),
  setCurrentCallActive: jest.fn(),
  reportConnectedOutgoingCallWithUUID: jest.fn(),
  reportEndCallWithUUID: jest.fn(),
  endCall: jest.fn(),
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
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const mockDecline = jest.fn(
  async (_callId: string, _account: string | null, _ring?: unknown) => "queued",
);
// A cold start before the manager is seated: no one to ask but the ring's own age.
const mockNoManager = { now: false };
const mockManager = {
  processIncomingInvite: jest.fn(async () => ({ busy: false })),
  judgeInvite: jest.fn((_p: unknown): string | null => null),
};
jest.mock("@/calling/managers/CallManager", () => ({
  declineFromNativeSurface: (callId: string, account: string | null, ring: unknown) =>
    mockDecline(callId, account, ring),
  getCallManager: () => mockManager,
  peekCallManager: () => (mockNoManager.now ? null : mockManager),
}));
// Every wake names its account by tag alone: this phone's tag table, scripted.
jest.mock("@/infrastructure/notify/pushTopicRuntime", () => ({
  pushTopicKeeper: () => ({
    accountForTag: async (tag: string) => (tag.startsWith("tag-") ? tag.slice(4) : null),
  }),
}));
jest.mock("anchat-background-task", () => ({
  beginBackgroundTime: jest.fn(async () => "bg-1"),
  endBackgroundTime: jest.fn(),
}));
jest.mock("@/calling/managers/declineDelivery", () => ({
  deliverMeshDeclineNow: jest.fn(async () => "sent"),
  deliverDirectDeclineNow: jest.fn(async () => "sent"),
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getCallKeepService } from "@/calling/native/CallKeepService.ios";
import { logger } from "@/infrastructure/logger";
import { meshRingUuid } from "@/calling/native/callKitRing";

const fire = (name: string, arg: unknown) => mockHandlers[name]!(arg as never);
const settle = () => new Promise(r => setImmediate(r));

const G = "53179d38-91f7-4714-8242-b02ceb97b3e6";
const at = (timestamp: number) =>
  new Date(Date.UTC(2026, 10, 8, 14, 0, 0) + timestamp).toISOString();
const ring = (callId: string, timestamp: number, mesh = true) => ({
  callId,
  callerUserId: "alice",
  conversationId: "dm-ad",
  hasVideo: true,
  timestamp,
  // The invitation: the server's invited_at, of which `timestamp` is the ms.
  startedAt: at(timestamp),
  // The account is the tag's, mapped on this phone: no wake names one.
  t: "tag-dave",
  ...(mesh ? { callKind: "mesh", type: "group_call.invite" } : { callKind: "p2p" }),
});
const uuidOf = (callId: string, timestamp: number) => meshRingUuid(callId, at(timestamp));

beforeAll(async () => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  await getCallKeepService().initialize({ appName: "AnChat" });
});
beforeEach(() => jest.clearAllMocks());
afterEach(() => getCallKeepService().removeAllListeners());

const shownFor = (id: string) =>
  mockCallKeep.displayIncomingCall.mock.calls.filter(c => (c as unknown[])[0] === id).length;
const endedFor = (id: string) =>
  mockCallKeep.reportEndCallWithUUID.mock.calls.filter(c => (c as unknown[])[0] === id).length;

it("presents a group call rung again after the user declined its ring on CallKit", async () => {
  fire("voip:notification", ring(G, 1000));
  await settle();
  expect(shownFor(uuidOf(G, 1000))).toBe(1);
  // Never under the call id: CallKit remembers a declined UUID.
  expect(shownFor(G)).toBe(0);
  fire("callkeep:endCall", { callUUID: uuidOf(G, 1000) });
  await settle();
  expect(mockDecline).toHaveBeenCalledWith(G, "dave", { kind: "mesh", ringId: at(1000) });

  fire("voip:notification", ring(G, 5000));
  await settle();
  expect(shownFor(uuidOf(G, 5000))).toBe(1);
  expect(endedFor(uuidOf(G, 5000))).toBe(0);
});

it("swallows the declined ring's own push again, under its own UUID", async () => {
  const id = "2c2c2c2c-1111-4222-8333-444455556666";
  fire("voip:notification", ring(id, 1000));
  await settle();
  fire("callkeep:endCall", { callUUID: uuidOf(id, 1000) });
  await settle();
  // The same push delivered again (or replayed at boot): CallKit was told once
  // more by the AppDelegate, and that report is ended at once.
  fire("voip:notification", ring(id, 1000));
  await settle();
  expect(endedFor(uuidOf(id, 1000))).toBe(1);
  expect(shownFor(uuidOf(id, 1000))).toBe(1);
});

it("presents it too when the live signaling showed the declined ring before its push", async () => {
  const id = "0a0a0a0a-1111-4222-8333-444455556666";
  const keep = getCallKeepService();
  keep.presentIncomingCall({ callId: id, callerName: "Alice", isVideo: true, ringId: at(1000) });
  fire("voip:notification", ring(id, 1000));
  await settle();
  // One ring, one UUID: the push found the live signaling's report.
  expect(shownFor(uuidOf(id, 1000))).toBe(1);
  fire("callkeep:endCall", { callUUID: uuidOf(id, 1000) });
  await settle();
  // The push named the account the live signaling could not.
  expect(mockDecline).toHaveBeenCalledWith(id, "dave", { kind: "mesh", ringId: at(1000) });

  fire("voip:notification", ring(id, 5000));
  await settle();
  expect(endedFor(uuidOf(id, 5000))).toBe(0);
  expect(shownFor(uuidOf(id, 5000))).toBe(1);
});

it("ends a 1:1 call's push after the user declined it, as before", async () => {
  const id = "1b1b1b1b-1111-4222-8333-444455556666";
  fire("voip:notification", ring(id, 1000, false));
  await settle();
  fire("callkeep:endCall", { callUUID: id });
  await settle();

  fire("voip:notification", ring(id, 5000, false));
  await settle();
  expect(endedFor(id)).toBe(1);
  expect(shownFor(id)).toBe(1);
});

it("says what CallKit answered to a report, a refusal by its code", () => {
  const id = "3d3d3d3d-1111-4222-8333-444455556666";
  const uuid = uuidOf(id, 1000);
  fire("callkeep:didDisplayIncomingCall", {
    callUUID: uuid,
    fromPushKit: "1",
    error: "The operation couldn't be completed.",
    errorCode: "CallUUIDAlreadyExists",
    payload: ring(id, 1000),
  });
  expect(logger.warn).toHaveBeenCalledWith("call.callkit_report_refused", {
    callUUID: uuid,
    fromPushKit: true,
    callId: id,
    ringId: at(1000),
    errorCode: "CallUUIDAlreadyExists",
    error: "The operation couldn't be completed.",
  });
  const direct = "4e4e4e4e-1111-4222-8333-444455556666";
  fire("callkeep:didDisplayIncomingCall", {
    callUUID: direct,
    fromPushKit: "0",
    error: "",
    errorCode: "",
    payload: "",
  });
  expect(logger.info).toHaveBeenCalledWith("call.callkit_reported", {
    callUUID: direct,
    fromPushKit: false,
    callId: null,
    ringId: null,
  });
});

describe("a CallKit UUID maps back to its call and its ring", () => {
  // A cold start: the AppDelegate reported the push, the user declined on the
  // lock screen, and RNCallKeep replays both before the push itself is read.
  it("declines a group ring replayed at a cold start as a group ring, from the push the report carried", async () => {
    const id = "5f5f5f5f-1111-4222-8333-444455556666";
    const uuid = uuidOf(id, 1000);
    fire("callkeep:didLoadWithEvents", [
      {
        name: "RNCallKeepDidDisplayIncomingCall",
        data: {
          callUUID: uuid,
          fromPushKit: "1",
          error: "",
          errorCode: "",
          payload: ring(id, 1000),
        },
      },
      { name: "RNCallKeepPerformEndCallAction", data: { callUUID: uuid } },
    ]);
    await settle();
    // MUTATION: without the record of the report, the End is read as a 1:1
    // call whose id is the UUID — the route the server refuses for a group call.
    expect(mockDecline).toHaveBeenCalledTimes(1);
    expect(mockDecline).toHaveBeenCalledWith(id, "dave", { kind: "mesh", ringId: at(1000) });
  });

  it("keeps a 1:1 call's replayed decline as it was: its UUID is its id", async () => {
    const id = "6a6a6a6a-1111-4222-8333-444455556666";
    fire("callkeep:didLoadWithEvents", [
      { name: "RNCallKeepPerformEndCallAction", data: { callUUID: id.toUpperCase() } },
    ]);
    await settle();
    expect(mockDecline).toHaveBeenCalledWith(id, null, { kind: "direct" });
  });

  it("says, and does not guess, when the AppDelegate and the app name one ring two ways", async () => {
    const id = "7b7b7b7b-1111-4222-8333-444455556666";
    fire("callkeep:didDisplayIncomingCall", {
      callUUID: id, // the call id, where the ring's own UUID was due
      fromPushKit: "1",
      error: "",
      errorCode: "",
      payload: ring(id, 1000),
    });
    expect(logger.error).toHaveBeenCalledWith("call.callkit_ring_uuid_mismatch", {
      callUUID: id,
      derived: uuidOf(id, 1000),
      callId: id,
      ringId: at(1000),
    });
    // A live End for it is not taken as a ring this service knows.
    fire("callkeep:endCall", { callUUID: id });
    await settle();
    expect(mockDecline).not.toHaveBeenCalled();
  });

  it("answers, mutes and ends a group ring by its call id, under the ring's UUID", async () => {
    const id = "8c8c8c8c-1111-4222-8333-444455556666";
    const uuid = uuidOf(id, 1000);
    const keep = getCallKeepService();
    const answered = jest.fn();
    const muted = jest.fn();
    keep.on("callAnswered", answered);
    keep.on("callMuted", muted);
    fire("voip:notification", ring(id, 1000));
    await settle();

    fire("callkeep:answerCall", { callUUID: uuid });
    expect(answered).toHaveBeenCalledWith({ callId: id, callUUID: uuid });
    fire("callkeep:didPerformSetMutedCallAction", { callUUID: uuid, muted: true });
    expect(muted).toHaveBeenCalledWith({ callId: id, muted: true });
    // The app's own request coming back is not the person's tap.
    // MUTATION: passed on — a late echo of an older mute undoes a newer one.
    fire("callkeep:didPerformSetMutedCallAction", { callUUID: uuid, muted: false, fromApp: true });
    expect(muted).toHaveBeenCalledTimes(1);

    keep.reportCallEnded(id, "ENDED_BY_USER" as never);
    expect(endedFor(uuid)).toBe(1);
    expect(endedFor(id)).toBe(0);
  });

  it("never hands CallKit a group call's id after the user's own End took its ring", async () => {
    // A group call's id: 32 hex, never a UUID. NSUUID of it is nil, and CallKit threw
    // inside a void native method: the whole app crashed (iPhone 13, five times).
    const id = "9868c565a126a211177081aa5b51ec08";
    const uuid = uuidOf(id, 1000);
    fire("voip:notification", ring(id, 1000));
    await settle();
    // The user declines on the locked screen: the End removes the ring here first...
    fire("callkeep:endCall", { callUUID: uuid });
    await settle();
    mockCallKeep.reportEndCallWithUUID.mockClear();
    // ...then the call manager's end of the same call arrives.
    const keep = getCallKeepService();
    keep.reportCallEnded(id, "DECLINED" as never);
    keep.endCall(id);
    // MUTATION: ringUuidOf falls back to the call id — the non-UUID reaches RNCallKeep again.
    expect(mockCallKeep.reportEndCallWithUUID).not.toHaveBeenCalled();
    expect(mockCallKeep.endCall).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith("call.callkit_end_skipped", {
      action: "report_end",
      callId: id,
      why: "no_callkit_call",
    });
    // A 1:1 call's id IS its CallKit UUID: ended by it even with no entry.
    const direct = "7a7a7a7a-1111-4222-8333-444455556666";
    keep.reportCallEnded(direct, "ENDED_BY_USER" as never);
    expect(endedFor(direct)).toBe(1);
  });

  it("never reads the app's own end of a ring as the user's decline", async () => {
    const id = "9d9d9d9d-1111-4222-8333-444455556666";
    const uuid = uuidOf(id, 1000);
    fire("callkeep:didDisplayIncomingCall", {
      callUUID: uuid,
      fromPushKit: "1",
      error: "",
      errorCode: "",
      payload: ring(id, 1000),
    });
    // The app ends it (a ring that timed out here): CallKit answers with an End.
    getCallKeepService().endCall(id);
    expect(mockCallKeep.endCall).toHaveBeenCalledWith(uuid);
    fire("callkeep:endCall", { callUUID: uuid });
    await settle();
    // MUTATION: keeping the record through endCall declines a ring nobody declined.
    expect(mockDecline).not.toHaveBeenCalled();
  });

  it("ends a push for another account under the UUID the AppDelegate showed it with", async () => {
    const { authStore } = jest.requireMock("@/state/stores/authStore") as {
      authStore: { getState: () => { userId?: string } };
    };
    const spy = jest.spyOn(authStore, "getState").mockReturnValue({ userId: "someone-else" });
    const id = "aeaeaeae-1111-4222-8333-444455556666";
    fire("voip:notification", ring(id, 1000));
    await settle();
    spy.mockRestore();
    expect(endedFor(uuidOf(id, 1000))).toBe(1);
    expect(endedFor(id)).toBe(0);
  });

  it("ends an earlier ring of the same group call still on CallKit when a newer one comes", async () => {
    const id = "bfbfbfbf-1111-4222-8333-444455556666";
    fire("voip:notification", ring(id, 1000));
    await settle();
    fire("voip:notification", ring(id, 5000));
    await settle();
    expect(endedFor(uuidOf(id, 1000))).toBe(1);
    expect(shownFor(uuidOf(id, 5000))).toBe(1);
    // A Decline now is the newer ring's.
    fire("callkeep:endCall", { callUUID: uuidOf(id, 5000) });
    await settle();
    expect(mockDecline).toHaveBeenCalledWith(id, "dave", { kind: "mesh", ringId: at(5000) });
  });
});

describe("a group ring's decline is delivered at once, inside background time", () => {
  const bg = jest.requireMock("anchat-background-task") as {
    beginBackgroundTime: jest.Mock;
    endBackgroundTime: jest.Mock;
  };
  const delivery = jest.requireMock("@/calling/managers/declineDelivery") as {
    deliverMeshDeclineNow: jest.Mock;
    deliverDirectDeclineNow: jest.Mock;
  };

  it("asks iOS for time, drives the queued decline to the server, then gives the time back", async () => {
    const id = "c0c0c0c0-1111-4222-8333-444455556666";
    const order: string[] = [];
    bg.beginBackgroundTime.mockImplementationOnce(async () => (order.push("begin"), "bg-1"));
    mockDecline.mockImplementationOnce(async () => (order.push("queue"), "queued"));
    delivery.deliverMeshDeclineNow.mockImplementationOnce(
      async () => (order.push("deliver"), "sent"),
    );
    bg.endBackgroundTime.mockImplementationOnce(() => order.push("end"));

    fire("voip:notification", ring(id, 1000));
    await settle();
    fire("callkeep:endCall", { callUUID: uuidOf(id, 1000) });
    await settle();
    await settle();

    expect(bg.beginBackgroundTime).toHaveBeenCalledWith("call-decline");
    // MUTATION: leaving the row for the next outbox pass (no delivery) is the
    // decline the others waited 30 s for.
    expect(delivery.deliverMeshDeclineNow).toHaveBeenCalledWith(
      { callId: id, ringId: at(1000), account: "dave" },
      25_000,
    );
    expect(bg.endBackgroundTime).toHaveBeenCalledWith("bg-1");
    expect(order).toEqual(["begin", "queue", "deliver", "end"]);
  });

  it("still delivers, in the time iOS leaves, when background time is refused", async () => {
    const id = "c1c1c1c1-1111-4222-8333-444455556666";
    bg.beginBackgroundTime.mockImplementationOnce(async () => {
      throw new Error("E_BG_DENIED");
    });
    fire("voip:notification", ring(id, 1000));
    await settle();
    fire("callkeep:endCall", { callUUID: uuidOf(id, 1000) });
    await settle();
    await settle();
    expect(logger.warn).toHaveBeenCalledWith(
      "call.decline_background_time_unavailable",
      expect.objectContaining({ callId: id }),
    );
    expect(delivery.deliverMeshDeclineNow).toHaveBeenCalledWith(
      { callId: id, ringId: at(1000), account: "dave" },
      5_000,
    );
    expect(bg.endBackgroundTime).not.toHaveBeenCalled();
  });

  it("waits for a 1:1 decline's reject inside background time too", async () => {
    // The ring opens at the pull the decline asks for, and its reject deposit goes then.
    const id = "c2c2c2c2-1111-4222-8333-444455556666";
    fire("voip:notification", ring(id, 1000, false));
    await settle();
    fire("callkeep:endCall", { callUUID: id });
    await settle();
    expect(mockDecline).toHaveBeenCalledWith(id, "dave", { kind: "direct" });
    // MUTATION: no background time — iOS suspends the app before the reject leaves.
    expect(bg.beginBackgroundTime).toHaveBeenCalledWith("call-decline");
    expect(delivery.deliverDirectDeclineNow).toHaveBeenCalledWith(id, expect.any(Number));
    expect(delivery.deliverMeshDeclineNow).not.toHaveBeenCalled();
  });
});

describe("a ring's end from its push", () => {
  it("ends the CallKit call only when the seal names its call id AND its caller, or is our own", async () => {
    const id = "c3c3c3c3-1111-4222-8333-444455556666";
    fire("voip:notification", ring(id, 1000, false));
    await settle();
    const keep = getCallKeepService();
    const ended = jest.fn();
    keep.on("callEnded", ended);

    // MUTATION: the caller not compared — a contact's seal ends another contact's call by its id.
    expect(
      keep.endRingFromPush({ callId: id, ringId: "", callerUserId: "mallory", ownDevice: false }),
    ).toBe(false);
    expect(ended).not.toHaveBeenCalled();

    expect(
      keep.endRingFromPush({ callId: id, ringId: "", callerUserId: "alice", ownDevice: false }),
    ).toBe(true);
    // MUTATION: no `ringEnd` — the overlay hangs up (LOCAL_HANGUP), kept as missed.
    expect(ended).toHaveBeenCalledWith({ callId: id, callUUID: id, ringEnd: { own: false } });
  });

  it("an own device's seal (it took the call) ends the ring whoever rang", async () => {
    const id = "c4c4c4c4-1111-4222-8333-444455556666";
    fire("voip:notification", ring(id, 1000, false));
    await settle();
    const ended = jest.fn();
    getCallKeepService().on("callEnded", ended);
    expect(
      getCallKeepService().endRingFromPush({
        callId: id,
        ringId: "",
        callerUserId: "dave",
        ownDevice: true,
      }),
    ).toBe(true);
    // Answered elsewhere: nothing of it is kept here.
    expect(ended).toHaveBeenCalledWith({ callId: id, callUUID: id, ringEnd: { own: true } });
  });
});

describe("the AppDelegate judges a ring's staleness on the wake's server second", () => {
  const plugin = readFileSync(
    join(__dirname, "..", "..", "plugins", "withPushKitAppDelegate.js"),
    "utf8",
  );
  it("reads `ts`, bounds the future too, and takes a wake without one as stale", () => {
    expect(plugin).toContain('(dict["ts"] as? NSNumber)');
    expect(plugin).toContain(
      "AppDelegate.ringStaleness(startedAtMs: opened.startedAtMs, sentS: sentS, nowMs: nowMs)",
    );
    // MUTATION: only the past bounded — a start stamped ahead rings for ever.
    expect(plugin).toContain('if ageMs < -ringFutureBoundMs { return "ring.stale_future" }');
    expect(plugin).toContain(
      'guard let sentS = sentS else { return "ring.stale_no_server_second" }',
    );
  });

  it("judges staleness by ONE rule on both platforms, the phone's clock a named bound", () => {
    const kotlin = readFileSync(
      join(
        __dirname,
        "../../modules/anchat-ntfy/android/src/main/java/expo/modules/anchatntfy/CallNotifications.kt",
      ),
      "utf8",
    );
    // The same four outcomes, in the same order, on the same inputs.
    const swiftRule = [
      'guard let sentS = sentS else { return "ring.stale_no_server_second" }',
      'if ageMs > staleInviteMs { return "ring.stale" }',
      'if ageMs < -ringFutureBoundMs { return "ring.stale_future" }',
      'if nowMs - sentMs > staleInviteMs { return "ring.clock_skew" }',
    ];
    const kotlinRule = [
      'if (sentS == null) return "ring.stale_no_server_second"',
      'if (ageMs > STALE_INVITE_MS) return "ring.stale"',
      'if (ageMs < -RING_FUTURE_BOUND_MS) return "ring.stale_future"',
      'if (nowMs - sentMs > STALE_INVITE_MS) return "ring.clock_skew"',
    ];
    const inOrder = (src: string, lines: string[]) =>
      lines.map(l => src.indexOf(l)).every((i, k, all) => i >= 0 && (k === 0 || i > all[k - 1]!));
    // MUTATION: Android on the phone's clock alone, the iPhone on the server's alone — a skewed
    // clock rings on one platform and not the other, and a refusal by the clock has no name.
    expect(inOrder(plugin, swiftRule)).toBe(true);
    expect(inOrder(kotlin, kotlinRule)).toBe(true);
    expect(kotlin).toContain(
      "val why = ringStaleness(opened.startedAtMs, sentS, System.currentTimeMillis())",
    );
    expect(plugin).toMatch(/private static let ringFutureBoundMs: Int64 = 60_000/);
    expect(kotlin).toContain("private const val RING_FUTURE_BOUND_MS = 60_000L");
  });

  it("remembers a ring's end that came first, across a restart, on Android", () => {
    const dir = "../../modules/anchat-ntfy/android/src/main/java/expo/modules/anchatntfy/";
    const kotlin = readFileSync(join(__dirname, dir, "CallNotifications.kt"), "utf8");
    const memory = readFileSync(join(__dirname, dir, "RingMemory.kt"), "utf8");
    // MUTATION: the ring's callers in memory alone — an end after a restart ends nothing.
    expect(kotlin).not.toContain("ringingCallers");
    expect(kotlin).toContain(
      "RingMemory.ringing(ctx, callId, ringIdOfEnvelope(envelope), ringCaller)",
    );
    expect(kotlin).toContain(
      "RingMemory.endedBeforeRing(ctx, opened.callId, opened.ringId, if (own) null else opened.callerUserId)",
    );
    expect(kotlin).toContain(
      "if (RingMemory.takeEndedBeforeRing(ctx, opened.callId, opened.ringId, opened.callerUserId)) {",
    );
    // A group ring is remembered by its call id AND its invitation, the key the
    // iPhone's JS uses (`ringMemoryKey`). MUTATION: by the call id alone.
    expect(memory).toContain("private fun keyOf(callId: String, ringId: String) =");
    expect(memory).toContain('if (ringId.isEmpty()) callId else "$callId|$ringId"');
    // Across a restart in its sealed record, written behind: a ring never waits on its own seal.
    expect(memory).toContain(
      "PhoneRecords.ringMemory(ctx).setBehind(if (rings.length() == 0) null else record(rings))",
    );
    expect(memory).not.toContain("getSharedPreferences");
    expect(memory).toContain("if (by.isNotEmpty() && by != caller) return@synchronized false");
  });
});

describe("a ring start under the account's own key", () => {
  it("never rings, on either platform, before anything is shown", () => {
    const plugin = readFileSync(
      join(__dirname, "..", "..", "plugins", "withPushKitAppDelegate.js"),
      "utf8",
    );
    const kotlin = readFileSync(
      join(
        __dirname,
        "../../modules/anchat-ntfy/android/src/main/java/expo/modules/anchatntfy/CallNotifications.kt",
      ),
      "utf8",
    );
    // MUTATION: taken — the own key's seal (meant for `call.taken`) rings this account.
    const swiftGuard = "guard opened.callerUserId != account else {";
    expect(plugin).toContain(swiftGuard);
    // Inside the opener, after the phase check and before the ring is handed on.
    const swiftOpen = plugin.indexOf('guard opened.phase == "start" else');
    expect(swiftOpen).toBeGreaterThan(0);
    expect(plugin.indexOf(swiftGuard)).toBeGreaterThan(swiftOpen);
    expect(plugin.indexOf(swiftGuard)).toBeLessThan(
      plugin.indexOf("return .opened(opened, account: account, directory: directory)"),
    );
    const kotlinGuard = "if (start && opened.callerUserId == account) {";
    expect(kotlin).toContain(kotlinGuard);
    expect(kotlin.indexOf(kotlinGuard)).toBeLessThan(
      kotlin.indexOf("val envelope = ringEnvelope(opened, account, rText, tag)"),
    );
    expect(kotlin).toContain("ring.own_account_start");
    expect(plugin).toContain("ring.own_account_start");
  });
});

describe("a ring's end that comes before its ring", () => {
  it("is remembered, and the ring CallKit reports a moment later is ended at once", async () => {
    const id = "8c8c8c8c-1111-4222-8333-444455556666";
    // The end, opened first: no ring of the call is held here.
    expect(
      getCallKeepService().endRingFromPush({
        callId: id,
        ringId: "",
        callerUserId: "alice",
        ownDevice: false,
      }),
    ).toBe(false);
    fire("callkeep:didDisplayIncomingCall", {
      callUUID: id,
      fromPushKit: "1",
      error: "",
      errorCode: "",
      payload: ring(id, 1000, false),
    });
    await settle();
    // MUTATION: the early end forgotten — the ring rings for a call that is over.
    expect(endedFor(id)).toBe(1);
    expect(logger.info).toHaveBeenCalledWith("call.ring_ended_before_it_rang", {});
  });

  it("an early end from another caller ends nothing of the ring", async () => {
    const id = "9d9d9d9d-1111-4222-8333-444455556666";
    getCallKeepService().endRingFromPush({
      callId: id,
      ringId: "",
      callerUserId: "mallory",
      ownDevice: false,
    });
    fire("callkeep:didDisplayIncomingCall", {
      callUUID: id,
      fromPushKit: "1",
      error: "",
      errorCode: "",
      payload: ring(id, 1000, false),
    });
    await settle();
    expect(endedFor(id)).toBe(0);
  });

  it("is remembered for THAT invitation of a group call, never for the call's next one", async () => {
    const id = "4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f";
    // The end of the first invitation (ts 1000), opened before its ring.
    expect(
      getCallKeepService().endRingFromPush({
        callId: id,
        ringId: at(1000),
        callerUserId: "alice",
        ownDevice: false,
      }),
    ).toBe(false);
    // The second invitation of the same call rings: another ring.
    fire("callkeep:didDisplayIncomingCall", {
      callUUID: uuidOf(id, 2000),
      fromPushKit: "1",
      error: "",
      errorCode: "",
      payload: ring(id, 2000),
    });
    await settle();
    // MUTATION: keyed on the call id alone — the re-invitation is ended at once.
    expect(endedFor(uuidOf(id, 2000))).toBe(0);
    // The first invitation's ring, when CallKit reports it, is the one ended.
    fire("callkeep:didDisplayIncomingCall", {
      callUUID: uuidOf(id, 1000),
      fromPushKit: "1",
      error: "",
      errorCode: "",
      payload: ring(id, 1000),
    });
    await settle();
    expect(endedFor(uuidOf(id, 1000))).toBe(1);
  });

  it("ends a ring CallKit was given before this JS ran, by the caller its report named", async () => {
    const id = "aeaeaeae-1111-4222-8333-444455556666";
    fire("callkeep:didDisplayIncomingCall", {
      callUUID: id,
      fromPushKit: "1",
      error: "",
      errorCode: "",
      payload: ring(id, 1000, false),
    });
    await settle();
    // MUTATION: only the in-memory call map read — after a restart the ring rings on.
    expect(
      getCallKeepService().endRingFromPush({
        callId: id,
        ringId: "",
        callerUserId: "alice",
        ownDevice: false,
      }),
    ).toBe(true);
    expect(endedFor(id)).toBe(1);
  });
});

describe("a sealed ring is seated from the AppDelegate's report, not from the raw push", () => {
  // What the AppDelegate reports a 1:1 ring to CallKit with: the seal opened natively, in the
  // contract's names. The raw push PushKit hands JS is only `type`, `t`, `r` and `ts`.
  const opened = (callId: string) => ({
    type: "ring",
    t: "tag",
    r: "seal",
    ts: 1,
    ringState: "opened",
    callId,
    callerUserId: "alice",
    callerDeviceId: "alice-phone",
    hasVideo: false,
    callKind: "p2p",
    timestamp: Date.now(),
    startedAt: new Date().toISOString(),
    ringDepositId: "dep-1",
  });

  it("leaves the raw sealed push alone: nothing shown, nothing seated, nothing thrown", async () => {
    fire("voip:notification", { type: "ring", t: "tag", r: "seal", ts: 1 });
    await settle();
    expect(mockCallKeep.displayIncomingCall).not.toHaveBeenCalled();
    expect(mockManager.processIncomingInvite).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith("call.voip_ring_left_to_report", {});
  });

  it("seats the opened ring from its report, and shows nothing again", async () => {
    const id = "7a7a7a7a-1111-4222-8333-444455556666";
    fire("callkeep:didDisplayIncomingCall", {
      callUUID: id,
      fromPushKit: "1",
      payload: opened(id),
    });
    await settle();
    expect(mockManager.processIncomingInvite).toHaveBeenCalledWith(
      expect.objectContaining({ callId: id, callerId: "alice" }),
    );
    expect(mockCallKeep.displayIncomingCall).not.toHaveBeenCalled();
  });

  it("at a cold start, answers the replayed Answer only after the replayed report seated the call", async () => {
    const id = "8b8b8b8b-1111-4222-8333-444455556666";
    const order: string[] = [];
    let release!: () => void;
    mockManager.processIncomingInvite.mockImplementationOnce(async () => {
      await new Promise<void>(r => (release = r));
      order.push("seated");
      return { busy: false };
    });
    getCallKeepService().on("callAnswered", () => order.push("answered"));
    fire("callkeep:didLoadWithEvents", [
      {
        name: "RNCallKeepDidDisplayIncomingCall",
        data: { callUUID: id, fromPushKit: "1", payload: opened(id) },
      },
      { name: "RNCallKeepPerformAnswerCallAction", data: { callUUID: id } },
    ]);
    await settle();
    expect(order).toEqual([]);
    release();
    await settle();
    await settle();
    expect(order).toEqual(["seated", "answered"]);
  });
});

describe("a ring that was over before it reached JS is never shown", () => {
  // Signed out while a call rang this account; signed in again, the replayed ring was given to
  // CallKit first and judged after, and flashed on screen. Judged first now, on every JS path.
  const reported = (callId: string, timestamp: number) => ({
    type: "ring",
    t: "tag",
    r: "seal",
    ts: 1,
    ringState: "opened",
    callId,
    callerUserId: "alice",
    callerDeviceId: "alice-phone",
    hasVideo: false,
    callKind: "p2p",
    timestamp,
    startedAt: new Date(timestamp).toISOString(),
    ringDepositId: "dep-1",
  });
  const reasonsFor = (id: string) =>
    mockCallKeep.reportEndCallWithUUID.mock.calls
      .filter(c => (c as unknown[])[0] === id)
      .map(c => (c as unknown[])[1]);
  afterEach(() => {
    mockManager.judgeInvite.mockImplementation(() => null);
    mockNoManager.now = false;
  });

  it("a stale ring replayed at sign-in is not shown, and still goes to the manager to be recorded", async () => {
    const id = "5a5a5a5a-1111-4222-8333-444455556666";
    mockManager.judgeInvite.mockImplementation(() => "stale");
    fire("voip:notification", ring(id, Date.now() - 5 * 60_000, false));
    await settle();
    // MUTATION: shown before judged (the old order) — the dead ring flashes on CallKit.
    expect(shownFor(id)).toBe(0);
    // Nothing was shown here, so nothing is ended here: the manager's guard settles it.
    expect(endedFor(id)).toBe(0);
    // MUTATION: the dead ring not handed on — its MISSED row and late notice are never written.
    expect(mockManager.processIncomingInvite).toHaveBeenCalledWith(
      expect.objectContaining({ callId: id }),
    );
    expect(logger.info).toHaveBeenCalledWith(
      "call.voip_ring_dead_on_arrival",
      expect.objectContaining({ callId: id, reason: "stale", reportedNatively: false }),
    );
  });

  it("a cancelled ring the AppDelegate already reported is ended at once, as unanswered, and seated nowhere", async () => {
    const id = "6b6b6b6b-1111-4222-8333-444455556666";
    mockManager.judgeInvite.mockImplementation(() => "cancelled");
    fire("callkeep:didDisplayIncomingCall", {
      callUUID: id,
      fromPushKit: "1",
      payload: reported(id, Date.now()),
    });
    await settle();
    expect(shownFor(id)).toBe(0);
    // MUTATION: left to the manager's guard — the PushKit report rings on while JS awaits.
    expect(reasonsFor(id)).toEqual([3]);
    // Not held as a ring: its caller's end, coming later, finds no ring here to end.
    expect(
      getCallKeepService().endRingFromPush({
        callId: id,
        ringId: "",
        callerUserId: "alice",
        ownDevice: false,
      }),
    ).toBe(false);
  });

  it("a ring this account declined is ended as declined", async () => {
    const id = "7c7c7c7c-1111-4222-8333-444455556666";
    mockManager.judgeInvite.mockImplementation(() => "declined_here");
    fire("callkeep:didDisplayIncomingCall", {
      callUUID: id,
      fromPushKit: "1",
      payload: reported(id, Date.now()),
    });
    await settle();
    expect(reasonsFor(id)).toEqual([5]);
  });

  it("a live ring is still shown at once, and a natively reported live one is left ringing", async () => {
    const shownId = "8d8d8d8d-1111-4222-8333-444455556666";
    fire("voip:notification", ring(shownId, Date.now(), false));
    await settle();
    // MUTATION: every ring judged dead — a live call never rings.
    expect(shownFor(shownId)).toBe(1);
    expect(endedFor(shownId)).toBe(0);

    const nativeId = "9e9e9e9e-1111-4222-8333-444455556666";
    fire("callkeep:didDisplayIncomingCall", {
      callUUID: nativeId,
      fromPushKit: "1",
      payload: reported(nativeId, Date.now()),
    });
    await settle();
    expect(shownFor(nativeId)).toBe(0);
    expect(endedFor(nativeId)).toBe(0);
    expect(mockManager.processIncomingInvite).toHaveBeenCalledWith(
      expect.objectContaining({ callId: nativeId }),
    );
  });

  it("with no manager seated yet, the ring's age alone decides", async () => {
    mockNoManager.now = true;
    const stale = "afafafaf-1111-4222-8333-444455556666";
    const fresh = "b0b0b0b0-1111-4222-8333-444455556666";
    fire("voip:notification", ring(stale, Date.now() - 5 * 60_000, false));
    fire("voip:notification", ring(fresh, Date.now(), false));
    await settle();
    // MUTATION: no judgement without a manager — a cold start shows the dead ring.
    expect(shownFor(stale)).toBe(0);
    expect(shownFor(fresh)).toBe(1);
    expect(mockManager.processIncomingInvite).not.toHaveBeenCalled();
  });

  it("a ring whose end came first is not shown at all", async () => {
    const id = "c1c1c1c1-1111-4222-8333-444455556666";
    getCallKeepService().endRingFromPush({
      callId: id,
      ringId: "",
      callerUserId: "alice",
      ownDevice: false,
    });
    fire("voip:notification", ring(id, Date.now(), false));
    await settle();
    // MUTATION: the early end read after the display (the old order) — shown, then ended.
    expect(shownFor(id)).toBe(0);
    expect(logger.info).toHaveBeenCalledWith("call.ring_ended_before_it_rang", {});
  });
});

describe("the CallKit module exists before the first VoIP push of a cold launch", () => {
  // The plugin is the source: `ios/` is generated from it at every prebuild and is not in the
  // repository (.gitignore), so CI has no AppDelegate.swift to read.
  it("the AppDelegate the plugin writes makes RNCallKeep before it registers for PushKit", () => {
    const text = readFileSync(
      join(__dirname, "..", "..", "plugins/withPushKitAppDelegate.js"),
      "utf8",
    );
    const made = text.indexOf("_ = RNCallKeep()");
    const registry = text.indexOf("PKPushRegistry(queue: DispatchQueue.main)");
    // MUTATION: the early RNCallKeep() dropped or moved after the registry — a cold launch's
    // answer reaches no CallKit delegate.
    expect(made).toBeGreaterThan(-1);
    expect(made).toBeLessThan(registry);
  });
});

describe("the stale-call sweep never ends a call of this launch", () => {
  const sweep = () =>
    (
      getCallKeepService() as unknown as { sweepStaleNativeCalls(): Promise<void> }
    ).sweepStaleNativeCalls();

  it("leaves the cold start's answered ring, named by RNCallKeep's queue, and ends an outgoing ghost", async () => {
    const answered = "9c9c9c9c-1111-4222-8333-444455556666";
    const ghost = "0d0d0d0d-1111-4222-8333-444455556666";
    mockCallKeep.getCalls.mockResolvedValueOnce([
      { callUUID: answered.toUpperCase(), outgoing: false, hasConnected: true, hasEnded: false },
      { callUUID: ghost.toUpperCase(), outgoing: true, hasConnected: true, hasEnded: false },
    ]);
    mockCallKeep.getInitialEvents.mockResolvedValueOnce([
      { name: "RNCallKeepDidDisplayIncomingCall", data: { callUUID: answered, fromPushKit: "1" } },
      { name: "RNCallKeepPerformAnswerCallAction", data: { callUUID: answered } },
    ]);
    await sweep();
    // MUTATION: the queue not read — the answered call is ended as a ghost.
    expect(endedFor(answered.toUpperCase())).toBe(0);
    expect(endedFor(ghost.toUpperCase())).toBe(1);
  });
});

describe("an Answer tapped before JS seated the call is driven by whichever path seats it", () => {
  it("the call's own frames seat it (presentIncomingCall): the stashed Answer is answered", async () => {
    const id = "1e1e1e1e-1111-4222-8333-444455556666";
    const answered: string[] = [];
    getCallKeepService().on("callAnswered", (e: { callId: string }) => answered.push(e.callId));
    fire("callkeep:answerCall", { callUUID: id });
    await settle();
    expect(answered).toEqual([]);
    getCallKeepService().presentIncomingCall({ callId: id, isVideo: false });
    // MUTATION: no completion on this path — the Answer stays stashed and the ring rings on.
    await settle();
    expect(answered).toEqual([id]);
  });
});

describe("an answered incoming call JS does not know at its start is the user's Answer", () => {
  const sweep = () =>
    (
      getCallKeepService() as unknown as { sweepStaleNativeCalls(): Promise<void> }
    ).sweepStaleNativeCalls();

  it("is not ended at once; the path that seats it answers it; unseated, it goes at the ring's end", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate"] });
    try {
      const kept = "2f2f2f2f-1111-4222-8333-444455556666";
      const lost = "3a3a3a3a-1111-4222-8333-444455556666";
      const answered: string[] = [];
      getCallKeepService().on("callAnswered", (e: { callId: string }) => answered.push(e.callId));
      mockCallKeep.getCalls.mockResolvedValueOnce([
        { callUUID: kept.toUpperCase(), outgoing: false, hasConnected: true, hasEnded: false },
      ]);
      mockCallKeep.getInitialEvents.mockResolvedValueOnce([]);
      await sweep();
      // MUTATION: ended as a ghost at the sweep — the answered call is lost.
      expect(endedFor(kept.toUpperCase())).toBe(0);
      getCallKeepService().presentIncomingCall({ callId: kept, isVideo: false });
      await settle();
      expect(answered).toEqual([kept]);

      mockCallKeep.getCalls.mockResolvedValueOnce([
        { callUUID: lost.toUpperCase(), outgoing: false, hasConnected: true, hasEnded: false },
      ]);
      mockCallKeep.getInitialEvents.mockResolvedValueOnce([]);
      await sweep();
      expect(endedFor(lost.toUpperCase())).toBe(0);
      mockCallKeep.getCalls.mockResolvedValueOnce([
        { callUUID: lost.toUpperCase(), outgoing: false, hasConnected: true, hasEnded: false },
      ]);
      jest.advanceTimersByTime(60_000);
      await settle();
      await settle();
      expect(endedFor(lost.toUpperCase())).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
