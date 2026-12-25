/**
 * The notification's Decline on Android follows the same path as CallKit's.
 *
 * It used to reject a call the manager had seated and, for any other, only mark
 * the id cancelled: nothing told the server, so the caller rang out to
 * NO_ANSWER. Then it went on the event bus to a JS that, with the app behind,
 * had its timers stopped (the decline waited 25-37 s for something else to wake
 * the app), and with the app killed nothing sent it at all.
 *
 * Now the native receiver writes it to a ledger and starts a headless task; the
 * task (or the app's start, for an entry whose task never ran) declines through
 * `declineFromNotification`, waits for the decline to reach the caller, and
 * settles the entry. Runs the REAL CallKeepService.android; the native module,
 * the call manager and the delivery wait behind it are fakes.
 */

const mockNative = {
  cancelNtfyCallNotification: jest.fn(async () => undefined),
  consumePendingNtfyCallAction: jest.fn(
    async (): Promise<{ action: string; payload: string } | null> => null,
  ),
  listNtfyCallDeclines: jest.fn(
    async (): Promise<{ callId: string; payload: string; at: number; ran: boolean }[]> => [],
  ),
  settleNtfyCallDecline: jest.fn(async (_callId: string) => undefined),
  settleNtfyCallLaunch: jest.fn(async () => undefined),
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
const mockHeld: string[] = [];
const mockManager = {
  isInCall: () => false,
  getUserId: () => "acct-1",
  holdNotificationDecline: (callId: string) => void mockHeld.push(callId),
};
jest.mock("@/calling/managers/CallManager", () => ({
  declineFromNativeSurface: (callId: string, account: string | null, ring: unknown) => {
    mockDeclineRing(ring);
    return mockDecline(callId, account);
  },
  getCallManager: () => mockManager,
  peekCallManager: () => mockManager,
}));
// A ring posted before the first unlock is opened by the app with the account's ring keys.
let mockStackUp = true;
const mockStack = () => ({
  callDoors: {
    openRingSeal: async () => ({
      phase: "start",
      callKind: "p2p",
      callId: "real-call",
      callerUserId: "bob",
      media: "AUDIO",
      startedAtMs: 1,
    }),
  },
});
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => {
    if (!mockStackUp) throw new Error("infra not initialized");
    return mockStack();
  },
  tryGetLocalFirstInfra: () => (mockStackUp ? mockStack() : null),
}));
jest.mock("@/data/crypto/v2/ringSeal", () => ({ ringFromWire: () => new Uint8Array(797) }));
// The app's standing: what the service hears of the user leaving and coming back.
let mockForeground: ((edge: string) => void) | null = null;
jest.mock("@/infrastructure/lifecycle/appExcursion", () => ({
  onAppStanding: (h: (edge: string) => void) => {
    mockForeground = h;
    return () => undefined;
  },
}));
const mockDirect = jest.fn(async (_callId: string, _budget: number) => "sent");
const mockMesh = jest.fn(async (_d: unknown, _budget: number) => "sent");
jest.mock("@/calling/managers/declineDelivery", () => ({
  deliverDirectDeclineNow: (callId: string, budget: number) => mockDirect(callId, budget),
  deliverMeshDeclineNow: (d: unknown, budget: number) => mockMesh(d, budget),
}));

import { Platform } from "react-native";
import { getCallKeepService } from "@/calling/native/CallKeepService.android";
import { settleWhenDelivered } from "@/calling/native/notificationDecline";
import { MESH_DECLINE_HOLD_MS } from "@/calling/mesh/meshDeclines";

type Service = {
  handleCallPush(e: { event: string; payload: string }): Promise<void>;
  flushPendingCallActions(): Promise<void>;
  replayHeldDeclines(): Promise<void>;
  declineFromNotification(payload: string): Promise<{
    callId: string;
    account: string | null;
    ring: unknown;
    outcome: string;
  } | null>;
};
const service = () => getCallKeepService() as unknown as Service;
const payload = (callId: string) =>
  JSON.stringify({ callId, callerId: "bob", conversationId: "dm-1" });
const flush = () => new Promise(r => setTimeout(r, 0));

beforeAll(() => {
  (Platform as { OS: string }).OS = "android";
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterAll(() => {
  (Platform as { OS: string }).OS = "ios";
});
beforeEach(() => {
  jest.clearAllMocks();
  mockHeld.length = 0;
  mockNative.listNtfyCallDeclines.mockResolvedValue([]);
});

describe("the notification's Decline, taken from its payload", () => {
  it("declines the call, whether or not this process holds it", async () => {
    const taken = await service().declineFromNotification(payload("c1"));
    // MUTATION: marking the id cancelled only (the old unseated branch) never
    // reaches the manager's decline.
    expect(mockDecline).toHaveBeenCalledWith("c1", null);
    expect(taken).toMatchObject({ callId: "c1", outcome: "recorded", ring: { kind: "direct" } });
  });

  it("hands over the account the ring is for on this phone, never a wake's claim", async () => {
    // An opened ring: CallNotifications mapped its tag and wrote the account.
    await service().declineFromNotification(
      JSON.stringify({ callId: "c5", ringState: "opened", recipientUserId: "acct-1" }),
    );
    expect(mockDecline).toHaveBeenLastCalledWith("c5", "acct-1");

    // A locked ring carries the tag alone: mapped now.
    // MUTATION: `recipientUserId` read from any payload — a wake's claim names the account.
    await service().declineFromNotification(
      JSON.stringify({ callId: "c9", recipientUserId: "acct-3", t: "unmapped" }),
    );
    expect(mockDecline).toHaveBeenLastCalledWith("c9", null);
  });

  it("takes a group ring's decline down the group-call route from what the push said", async () => {
    await service().declineFromNotification(
      JSON.stringify({
        callId: "g1",
        callerUserId: "alice",
        conversationId: "dm-ad",
        callKind: "mesh",
        startedAt: "2026-11-08T14:03:21.517Z",
      }),
    );
    // MUTATION: a ring left out sends a group ring down the 1:1 route.
    expect(mockDeclineRing).toHaveBeenLastCalledWith({
      kind: "mesh",
      ringId: "2026-11-08T14:03:21.517Z",
    });
  });

  it("holds a 1:1 ring declined on the manager for the life of the entry, under its account only", async () => {
    await service().declineFromNotification(
      JSON.stringify({ callId: "c5", ringState: "opened", recipientUserId: "acct-1" }),
    );
    // MUTATION: not held — the ring, opened minutes later, is recorded missed.
    expect(mockHeld).toEqual(["c5"]);
    await service().declineFromNotification(
      JSON.stringify({ callId: "c6", ringState: "opened", recipientUserId: "acct-9" }),
    );
    expect(mockHeld).toEqual(["c5"]);
  });

  it("opens a ring posted before the first unlock and declines its real call", async () => {
    const taken = await service().declineFromNotification(
      JSON.stringify({
        type: "call.invite",
        callId: "locked-id",
        callKind: "p2p",
        ringState: "unopened_locked",
        r: "AAAA",
        t: "tag-acct-1",
      }),
    );
    // MUTATION: declined under the locked id — the real ring, opened later, is missed.
    expect(mockDecline).toHaveBeenCalledWith("real-call", "acct-1");
    expect(taken).toMatchObject({ callId: "real-call" });
    expect(mockHeld).toEqual(["real-call"]);
  });

  it("keeps a ring posted before the first unlock while no account stack can open it", async () => {
    mockStackUp = false;
    try {
      mockNative.listNtfyCallDeclines.mockResolvedValue([
        {
          callId: "locked-id",
          payload: JSON.stringify({ callId: "locked-id", ringState: "unopened_locked", r: "AAAA" }),
          at: 1,
          ran: true,
        },
      ]);
      await service().replayHeldDeclines();
      // MUTATION: read as a ring that does not open — the decline is settled and dropped.
      expect(mockNative.settleNtfyCallDecline).not.toHaveBeenCalled();
      expect(mockDecline).not.toHaveBeenCalled();
    } finally {
      mockStackUp = true;
    }
  });

  it("is null for a payload that names no call, and declines nothing", async () => {
    expect(await service().declineFromNotification("not json")).toBeNull();
    expect(mockDecline).not.toHaveBeenCalled();
  });

  it("is no longer a bus event: a live `decline` push declines nothing", async () => {
    // One path, JS alive or not: the receiver no longer dispatches it.
    // MUTATION: the bus case kept — a decline is sent twice, once by a JS whose timers stop.
    await service().handleCallPush({ event: "decline", payload: payload("c2") });
    expect(mockDecline).not.toHaveBeenCalled();
  });

  it("still reads a mesh cancel, which names no invitation", async () => {
    const parse = (
      getCallKeepService() as unknown as { parseEnvelope(json: string): unknown }
    ).parseEnvelope(JSON.stringify({ callId: "g1", conversationId: "dm-ad", callKind: "mesh" }));
    expect(parse).toMatchObject({ callId: "g1", callKind: "mesh" });
    expect(parse).not.toHaveProperty("ringId");
  });
});

describe("the ledger's entry is settled once the decline reached the caller", () => {
  const taken = (outcome: string, ring: unknown = { kind: "direct" }) =>
    ({ callId: "c1", account: "me", ring, outcome }) as never;

  it("at once when the manager's outcome is final", async () => {
    for (const outcome of ["recorded", "refused", "forbidden", "not_found", "ended"]) {
      mockNative.settleNtfyCallDecline.mockClear();
      expect(await settleWhenDelivered("c1", taken(outcome), 1000)).toBe("settled");
      expect(mockNative.settleNtfyCallDecline).toHaveBeenCalledWith("c1");
    }
    expect(mockDirect).not.toHaveBeenCalled();
  });

  it("a ring not opened yet: waited for, then settled; kept when it did not go in time", async () => {
    expect(await settleWhenDelivered("c1", taken("queued"), 1000)).toBe("settled");
    // MUTATION: not waited for — the task ends, the timers stop, the reject waits for a later wake.
    expect(mockDirect).toHaveBeenCalledWith("c1", 1000);
    mockNative.settleNtfyCallDecline.mockClear();
    mockDirect.mockResolvedValueOnce("unsent");
    // MUTATION: settled whatever — a decline that never left is forgotten.
    expect(await settleWhenDelivered("c1", taken("queued"), 1000)).toBe("kept");
    expect(mockNative.settleNtfyCallDecline).not.toHaveBeenCalled();
  });

  it("held in memory: kept", async () => {
    expect(await settleWhenDelivered("c1", taken("held"), 1000)).toBe("kept");
    expect(mockNative.settleNtfyCallDecline).not.toHaveBeenCalled();
  });

  it("a group ring's decline is waited for as the group call's", async () => {
    const mesh = { kind: "mesh", ringId: "seat-1" };
    expect(await settleWhenDelivered("g1", taken("queued", mesh), 1000)).toBe("settled");
    expect(mockMesh).toHaveBeenCalledWith({ callId: "c1", ringId: "seat-1", account: "me" }, 1000);
    mockMesh.mockResolvedValueOnce("unsent");
    expect(await settleWhenDelivered("g1", taken("held", mesh), 1000)).toBe("kept");
  });
});

describe("the app replays every decline the ledger still holds", () => {
  it("at its start: every entry, whether or not its task started, once, settled when delivered", async () => {
    mockNative.listNtfyCallDeclines.mockResolvedValue([
      { callId: "c3", payload: payload("c3"), at: 1, ran: false },
      { callId: "c4", payload: payload("c4"), at: 2, ran: true },
    ]);
    await service().flushPendingCallActions();
    await flush();
    // MUTATION: entries whose task started skipped — a task that could not settle leaves its
    //   decline to nothing, and the ring, opened later, is missed.
    expect(mockDecline.mock.calls).toEqual([
      ["c3", null],
      ["c4", null],
    ]);
    expect(mockNative.settleNtfyCallDecline.mock.calls).toEqual([["c3"], ["c4"]]);
  });

  it("at every foreground: a decline whose task Android refused to start beside a live JS", async () => {
    // The receiver wrote the entry; the start was refused; the app's JS lives behind.
    getCallKeepService();
    await (service() as unknown as { initialize(): Promise<unknown> }).initialize();
    expect(mockForeground).not.toBeNull();
    mockNative.listNtfyCallDeclines.mockResolvedValue([
      { callId: "c7", payload: payload("c7"), at: 1, ran: false },
    ]);
    mockForeground!("leave");
    await flush();
    expect(mockDecline).not.toHaveBeenCalled();
    mockForeground!("return");
    await flush();
    await flush();
    // MUTATION: replayed at the start only — the caller rings out while the app is in front.
    expect(mockDecline).toHaveBeenCalledWith("c7", null);
  });

  it("not a decline a replay is still waiting on", async () => {
    mockNative.listNtfyCallDeclines.mockResolvedValue([
      { callId: "c8", payload: payload("c8"), at: 1, ran: true },
    ]);
    mockDecline.mockResolvedValue("queued");
    let deliver: (v: string) => void = () => undefined;
    mockDirect.mockImplementationOnce(() => new Promise(r => (deliver = r)));
    await service().replayHeldDeclines();
    await service().replayHeldDeclines();
    // MUTATION: replayed again while the first waits — every foreground declines and pulls anew.
    expect(mockDecline).toHaveBeenCalledTimes(1);
    deliver("sent");
    await flush();
    mockDecline.mockResolvedValue("recorded");
  });

  it("settles a group ring's entry older than such a ring can ring, instead of replaying it", async () => {
    const group = (startedAt: string) =>
      JSON.stringify({ callId: "g9", callKind: "mesh", startedAt, type: "group_call.invite" });
    mockNative.listNtfyCallDeclines.mockResolvedValue([
      {
        callId: "g9",
        payload: group("seat-9"),
        at: Date.now() - MESH_DECLINE_HOLD_MS - 1,
        ran: true,
      },
    ]);
    await service().replayHeldDeclines();
    // MUTATION: replayed whatever its age — declined and pulled again at every foreground for a day.
    expect(mockDecline).not.toHaveBeenCalled();
    expect(mockNative.settleNtfyCallDecline).toHaveBeenCalledWith("g9");
    mockNative.settleNtfyCallDecline.mockClear();
    mockNative.listNtfyCallDeclines.mockResolvedValue([
      { callId: "g9", payload: group("seat-9"), at: Date.now(), ran: true },
    ]);
    await service().replayHeldDeclines();
    await flush();
    expect(mockDecline).toHaveBeenCalledWith("g9", null);
  });

  it("settles an entry whose payload names no ring: nothing can ever be sent for it", async () => {
    mockNative.listNtfyCallDeclines.mockResolvedValue([
      { callId: "x1", payload: "{", at: 1, ran: false },
    ]);
    await service().flushPendingCallActions();
    expect(mockDecline).not.toHaveBeenCalled();
    expect(mockNative.settleNtfyCallDecline).toHaveBeenCalledWith("x1");
  });

  it("keeps an entry the decline of which failed", async () => {
    mockNative.listNtfyCallDeclines.mockResolvedValue([
      { callId: "c6", payload: payload("c6"), at: 1, ran: false },
    ]);
    mockDecline.mockRejectedValueOnce(new Error("database not open"));
    await service().flushPendingCallActions();
    await flush();
    expect(mockNative.settleNtfyCallDecline).not.toHaveBeenCalled();
  });
});
