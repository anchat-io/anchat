/**
 * The notification's Decline on Android follows the same path as CallKit's.
 *
 * It used to reject a call the manager had seated and, for any other, only mark
 * the id cancelled: nothing told the server, so the caller rang out to
 * NO_ANSWER. A Decline pressed before the manager existed (a cold start, the
 * persisted action) was dropped with a console warning.
 *
 * Runs the REAL CallKeepService.android; the native module and the call manager
 * behind it are fakes.
 */

const mockNative = {
  cancelNtfyCallNotification: jest.fn(async () => undefined),
  consumePendingNtfyCallAction: jest.fn(
    async (): Promise<{ action: string; payload: string } | null> => null,
  ),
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

// Every wake names its account by tag alone: this phone's tag table, scripted.
jest.mock("@/infrastructure/notify/pushTopicRuntime", () => ({
  pushTopicKeeper: () => ({
    accountForTag: async (tag: string) => (tag.startsWith("tag-") ? tag.slice(4) : null),
  }),
}));
const mockDecline = jest.fn(async (_callId: string, _account: string | null) => "recorded");
const mockDeclineRing = jest.fn();
jest.mock("@/calling/managers/CallManager", () => ({
  declineFromNativeSurface: (callId: string, account: string | null, ring: unknown) => {
    mockDeclineRing(ring);
    return mockDecline(callId, account);
  },
  getCallManager: () => {
    throw new Error("a decline must not need the manager itself");
  },
}));

import { getCallKeepService } from "@/calling/native/CallKeepService.android";

type Service = {
  handleCallPush(e: { event: string; payload: string }): Promise<void>;
  flushPendingCallActions(): Promise<void>;
};
const service = () => getCallKeepService() as unknown as Service;
const payload = (callId: string) =>
  JSON.stringify({ callId, callerId: "bob", conversationId: "dm-1" });

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

describe("the notification's Decline", () => {
  it("declines the call, whether or not this process holds it", async () => {
    await service().handleCallPush({ event: "decline", payload: payload("c1") });

    // MUTATION: marking the id cancelled only (the old unseated branch) never
    // reaches the manager's decline.
    expect(mockDecline).toHaveBeenCalledWith("c1", null);
    // The persisted copy was handled live: it must not replay at the next boot.
    expect(mockNative.consumePendingNtfyCallAction).toHaveBeenCalled();
  });

  it("declines from the persisted action at a cold start", async () => {
    mockNative.consumePendingNtfyCallAction.mockResolvedValueOnce({
      action: "decline",
      payload: payload("c2"),
    });

    await service().flushPendingCallActions();

    expect(mockDecline).toHaveBeenCalledWith("c2", null);
  });

  it("keeps the persisted action when the decline could not be made", async () => {
    // The next boot decides again; discarding it would drop the decline.
    mockDecline.mockRejectedValueOnce(new Error("database not open"));

    await service().handleCallPush({ event: "decline", payload: payload("c3") });

    expect(mockNative.consumePendingNtfyCallAction).not.toHaveBeenCalled();
  });

  it("does not decline when a sibling device answered", async () => {
    // The shared path must not swallow the other actions.
    await service().handleCallPush({ event: "call.answered", payload: payload("c4") });

    expect(mockDecline).not.toHaveBeenCalled();
  });

  it("hands over the account the ring is for on this phone, never a wake's claim", async () => {
    // An opened ring: CallNotifications mapped its tag and wrote the account.
    await service().handleCallPush({
      event: "decline",
      payload: JSON.stringify({ callId: "c5", ringState: "opened", recipientUserId: "acct-1" }),
    });
    expect(mockDecline).toHaveBeenLastCalledWith("c5", "acct-1");

    // A locked ring carries the tag alone: mapped now.
    await service().handleCallPush({
      event: "decline",
      payload: JSON.stringify({ callId: "c8", ringState: "unopened_locked", t: "tag-acct-2" }),
    });
    expect(mockDecline).toHaveBeenLastCalledWith("c8", "acct-2");

    // MUTATION: `recipientUserId` read from any payload — a wake's claim names the account.
    await service().handleCallPush({
      event: "decline",
      payload: JSON.stringify({ callId: "c9", recipientUserId: "acct-3", t: "unmapped" }),
    });
    expect(mockDecline).toHaveBeenLastCalledWith("c9", null);
  });

  it("keeps the persisted action while the decline is only held in memory", async () => {
    // No infra and no outbox yet: the persisted copy is the one record that
    // survives the process dying.
    mockDecline.mockResolvedValueOnce("held");

    await service().handleCallPush({ event: "decline", payload: payload("c6") });

    // MUTATION: discarding it on any outcome loses the decline with the process.
    expect(mockNative.consumePendingNtfyCallAction).not.toHaveBeenCalled();
  });

  it("drops the persisted action once the outbox holds the decline", async () => {
    mockDecline.mockResolvedValueOnce("queued");

    await service().handleCallPush({ event: "decline", payload: payload("c7") });

    expect(mockNative.consumePendingNtfyCallAction).toHaveBeenCalled();
  });

  it("cannot write a held replayed action back: the manager's hold is what carries it", async () => {
    // The native module's consume reads and deletes, and has no call to write the
    // action back: the replayed action is gone either way, and the manager's hold
    // (with its infra watch) is what carries the decline.
    mockNative.consumePendingNtfyCallAction.mockResolvedValueOnce({
      action: "decline",
      payload: payload("c8"),
    });
    mockDecline.mockResolvedValueOnce("held");

    await service().flushPendingCallActions();

    expect(mockDecline).toHaveBeenCalledWith("c8", null);
    // Consumed once by the replay itself, and not discarded a second time.
    expect(mockNative.consumePendingNtfyCallAction).toHaveBeenCalledTimes(1);
  });
});

describe("a group ring's Decline names its ring", () => {
  it("takes the group-call route from what the push said, before anything is seated", async () => {
    await service().handleCallPush({
      event: "decline",
      payload: JSON.stringify({
        callId: "g1",
        callerUserId: "alice",
        conversationId: "dm-ad",
        callKind: "mesh",
        startedAt: "2026-11-08T14:03:21.517Z",
      }),
    });
    // MUTATION: a ring left out sends a group ring down the 1:1 route.
    expect(mockDeclineRing).toHaveBeenLastCalledWith({
      kind: "mesh",
      ringId: "2026-11-08T14:03:21.517Z",
    });
  });

  it("keeps a 1:1 call's Decline on the 1:1 route", async () => {
    await service().handleCallPush({ event: "decline", payload: payload("c9") });
    expect(mockDeclineRing).toHaveBeenLastCalledWith({ kind: "direct" });
  });

  it("still reads a mesh cancel, which names no invitation", async () => {
    // A rung invitee's ring ended (call.ended, callKind mesh, no startedAt): an
    // envelope refused for want of an invitation would leave it ringing.
    const parse = (
      getCallKeepService() as unknown as { parseEnvelope(json: string): unknown }
    ).parseEnvelope(JSON.stringify({ callId: "g1", conversationId: "dm-ad", callKind: "mesh" }));
    expect(parse).toMatchObject({ callId: "g1", callKind: "mesh" });
    expect(parse).not.toHaveProperty("ringId");
  });
});
