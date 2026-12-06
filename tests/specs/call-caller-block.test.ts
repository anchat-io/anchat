/**
 * A block stops calls both ways: the person who blocked cannot
 * ring the person they blocked. The device reads its own block — and whether
 * its unblock has landed — BEFORE the call exists: refused there, nothing is
 * painted, nothing is sent, nothing is recorded (refused after the
 * "Calling…" paint, a call left a CallKit call, a history row, an outbox pair
 * and a screen behind).
 */

// The screens' alert is read off this one (the app's alert).
jest.mock("@/shared/alert", () => ({ showAlert: jest.fn() }));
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
jest.mock("@/calling/native/CallKeepService", () => {
  const noop = () => undefined;
  const keep = new Proxy({}, { get: () => noop });
  return { getCallKeepService: () => keep };
});
jest.mock("@/calling/managers/CallSignaling", () => ({
  CallSignaling: class {},
  sendBestEffort: () => undefined,
}));
// What CallManager reads its blocks and outbox through, recorded.
const asked: Array<[string, unknown[]]> = [];
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => ({
    blockRepo: {
      isUserBlocked: async (...a: unknown[]) => {
        asked.push(["isUserBlocked", a]);
        return true;
      },
      isCallBlocked: async (...a: unknown[]) => {
        asked.push(["isCallBlocked", a]);
        return true;
      },
    },
    outboxRepo: {
      unblockInFlightFor: async (...a: unknown[]) => {
        asked.push(["unblockInFlightFor", a]);
        return null;
      },
    },
  }),
}));
jest.mock("@/state/stores/authStore", () => ({ authStore: { getState: () => ({}) } }));
jest.mock("@/calling/audio/CallAudioController", () => ({ CallAudioController: class {} }));
jest.mock("@/calling/services/CallHistoryService", () => ({ deriveStatus: () => "COMPLETED" }));
jest.mock("@/infrastructure/turn", () => ({ TurnUnavailableError: class extends Error {} }));

import { CallManager } from "@/calling/managers/CallManager";
import { P2PCallHandler } from "@/calling/managers/handlers/P2PCallHandler";
import { CallType } from "@/calling/types/CallTypes";

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
});

function managerBlocking(
  blocks: boolean,
  unblock: "sending" | "parked" | null = null,
  blocksCalls = false,
) {
  let current: unknown = null;
  const seen = {
    turn: 0,
    invoked: [] as string[],
    errors: [] as Array<{ code?: string }>,
    ended: 0,
    painted: 0,
  };
  const manager = {
    isInCall: () => false,
    getUserId: () => "alice",
    getDisplayName: () => "Alice",
    getAvatarUrl: () => undefined,
    resolveUserProfile: async () => ({}),
    createCallObject: (c: Record<string, unknown>) => ({ ...c, startedAt: Date.now() }),
    setCurrentCall: (c: unknown) => {
      seen.painted++;
      current = c;
    },
    getCurrentCall: () => current,
    updateCallState: () => undefined,
    blocksUser: async (id: string) => blocks && id === "bob",
    blocksCallsOf: async (id: string) => blocksCalls && id === "bob",
    unblockInFlight: async (id: string) => (id === "bob" ? unblock : null),
    getTurnService: () => ({
      ensureFresh: async () => {
        seen.turn++;
        return { ok: false, reason: "test_stops_here" };
      },
    }),
    getRpc: () => ({
      invoke: async (op: string) => {
        seen.invoked.push(op);
        return {};
      },
    }),
    emit: (event: string, payload: { error: { code?: string } }) => {
      if (event === "call:error") seen.errors.push(payload.error);
    },
    endCallInternal: async () => {
      seen.ended++;
      current = null;
    },
  };
  return { handler: new P2PCallHandler(manager as never), seen };
}

const settle = () => new Promise(r => setTimeout(r, 0));

const refusal = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: { code?: string; unblock?: string }) => ({ code: e.code, unblock: e.unblock }),
  );

it("a call to someone this account blocked is refused before it exists, by name", async () => {
  const { handler, seen } = managerBlocking(true);
  expect(await refusal(handler.initiateCall("dm-1", "bob", CallType.AUDIO))).toEqual({
    code: "CALL_BLOCKED_BY_CALLER",
    unblock: undefined,
  });
  await settle();
  expect(seen).toEqual({ turn: 0, invoked: [], errors: [], ended: 0, painted: 0 });
});

it("a call to someone whose calls this account blocked is refused before it exists, by its own name", async () => {
  const { handler, seen } = managerBlocking(false, null, true);
  // MUTATION: not asked — the ring sounds on the callee and the answer is refused at our
  // silent door.
  expect(await refusal(handler.initiateCall("dm-1", "bob", CallType.AUDIO))).toEqual({
    code: "CALLS_BLOCKED_BY_CALLER",
    unblock: undefined,
  });
  await settle();
  expect(seen).toEqual({ turn: 0, invoked: [], errors: [], ended: 0, painted: 0 });
});

it("a call while this account's unblock is on its way is refused as that — sending or parked", async () => {
  for (const unblock of ["sending", "parked"] as const) {
    const { handler, seen } = managerBlocking(false, unblock);
    expect(await refusal(handler.initiateCall("dm-1", "bob", CallType.AUDIO))).toEqual({
      code: "CALL_UNBLOCK_PENDING",
      unblock,
    });
    await settle();
    expect(seen.painted).toBe(0);
    expect(seen.invoked).toEqual([]);
  }
});

it("a call to someone not blocked is painted and goes on to set up", async () => {
  const { handler, seen } = managerBlocking(false);
  expect(await refusal(handler.initiateCall("dm-1", "bob", CallType.AUDIO))).toBeNull();
  await settle();
  expect(seen.painted).toBe(1);
  expect(seen.turn).toBe(1);
});

it("the manager asks whether THIS account blocks the callee — blocker first", async () => {
  const manager = new CallManager({
    userId: "alice",
    turnService: () => ({}) as never,
    rpc: () => ({}) as never,
    hasInfra: () => true,
  } as never);
  asked.length = 0;
  expect(await manager.blocksUser("bob")).toBe(true);
  expect(await manager.blocksCallsOf("bob")).toBe(true);
  expect(await manager.unblockInFlight("bob")).toBeNull();
  expect(asked).toEqual([
    ["isUserBlocked", ["alice", "bob"]],
    ["isCallBlocked", ["alice", "bob"]],
    ["unblockInFlightFor", ["bob"]],
  ]);
});

describe("what the screen that asked for the call says", () => {
  // Every screen that starts a call says it through this one function.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { showAlert } = require("@/shared/alert") as { showAlert: (...a: unknown[]) => void };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { alertCallNotStarted } = require("@/calling/callNotStartedAlert") as {
    alertCallNotStarted: (e: unknown) => void;
  };
  const said = (e: unknown) => {
    const alert = showAlert as jest.Mock;
    alert.mockClear();
    alertCallNotStarted(e);
    const [title, body] = alert.mock.calls[0];
    return `${title}: ${body}`;
  };

  it("names each refusal, and only refusals", () => {
    expect(said({ code: "CALL_BLOCKED_BY_CALLER" })).toMatch(/You blocked this user/);
    expect(said({ code: "CALLS_BLOCKED_BY_CALLER" })).toMatch(/blocked calls from this person/);
    expect(said({ code: "CALL_UNBLOCK_PENDING", unblock: "sending" })).toMatch(
      /Try again in a moment/,
    );
    expect(said({ code: "CALL_UNBLOCK_PENDING", unblock: "parked" })).toMatch(/open it again/);
    expect(said(new Error("TURN down"))).toMatch(/^Couldn't connect/);
  });
});
