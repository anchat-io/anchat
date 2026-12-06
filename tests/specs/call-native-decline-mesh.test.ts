/**
 * A group ring declined on the phone's own call surface always goes the
 * group-call route, whether or not the app had set the ring
 * up: the decline of that ring's SEAT, chosen from what the push said (a mesh
 * ring), never `call.end` tried first. It is no outbox row: the
 * decline needs the seat's secret, which the ring's sealed deposit carries, so
 * it is noted (`meshDeclines`) and the mailbox pulled, and the ring that opens
 * is declined on a call cap instead of rung (`MeshCalls.onRing`).
 *
 * Runs the REAL CallManager module and outbox on real SQLite; the signaling
 * socket and the native bridges are fakes (the harness of
 * call-native-decline-boot.test.ts).
 *
 * MUTATIONS (each fails the named case, on a Jest-mapped copy):
 *   - declineBeforeManager queues call.end for a mesh ring        → "before any manager: noted as the decline of that ring, the mailbox pulled"
 *   - declineUnseated tries the 1:1 route for a mesh ring          → "with a manager that never seated it: the group call's decline, no call.end"
 *   - the held decline handed back without its ring                → "held through a cold start: the manager notes the group call's decline"
 *   - the group call's id cancelled by its decline                 → "with a manager that never seated it: the group call's decline, no call.end"
 */

let mockInfra: Record<string, unknown> | null = null;
const mockInfraListeners = new Set<() => void>();
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => {
    if (!mockInfra) throw new Error("infra not initialized");
    return mockInfra;
  },
  tryGetLocalFirstInfra: () => mockInfra,
  subscribeInfraChange: (cb: () => void) => {
    mockInfraListeners.add(cb);
    return () => mockInfraListeners.delete(cb);
  },
}));
// Runs at the moment a manager subscribes to incoming calls (initialize()).
let mockOnSubscribe: (() => void) | null = null;
jest.mock("@/state/stores/authStore", () => ({ authStore: { getState: () => ({}) } }));
jest.mock("@/calling/managers/CallSignaling", () => ({
  CallSignaling: class {
    on() {}
    setPeer() {}
    async sendReject() {}
    clearPeer() {}
    setOwnMediaReader() {}
    async subscribeToIncomingCalls() {
      mockOnSubscribe?.();
    }
    cleanup() {}
  },
  sendBestEffort: (_s: string, p?: Promise<void>) => p?.catch(() => undefined),
}));
jest.mock("@/calling/audio/CallAudioController", () => ({
  CallAudioController: class {
    attach() {}
    dispose() {}
  },
}));
jest.mock("@/calling/services/CallHistoryService", () => ({ deriveStatus: () => "COMPLETED" }));
jest.mock("@/infrastructure/turn", () => ({ TurnUnavailableError: class extends Error {} }));
jest.mock("@/calling/native/CallKeepService", () => {
  const noop = () => undefined;
  const keep = new Proxy({}, { get: () => noop });
  return { getCallKeepService: () => keep };
});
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

import {
  declineFromNativeSurface,
  initializeCallManager,
  resetCallManager,
} from "@/calling/managers/CallManager";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { clearMeshDeclines, takeMeshDecline } from "@/calling/mesh/meshDeclines";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

let f: LocalDbFixture;
const pulls = jest.fn(async () => undefined);
const infraOf = (user: string) => ({
  db: f.db,
  outboxRepo: new OutboxRepository(f.db as never, user),
  selfUserId: () => user,
  mailboxNotifications: { pull: pulls },
});
beforeEach(async () => {
  f = await makeLocalDb();
  mockInfra = infraOf("me");
  mockOnSubscribe = null;
});
afterEach(async () => {
  resetCallManager();
  clearMeshDeclines();
  pulls.mockClear();
  await f.close();
});

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

const config = (invoke: jest.Mock, userId = "me") =>
  ({
    userId,
    turnService: () => ({ hasValidCredentials: () => true }) as never,
    rpc: () => ({ invoke }) as never,
    hasInfra: () => true,
  }) as never;

const outboxEnds = () =>
  f.raw.prepare(`SELECT idempotency_key, payload FROM outbox WHERE op = 'call.end'`).all() as {
    idempotency_key: string;
    payload: string;
  }[];

const flush = () => new Promise(r => setImmediate(r));

const RING = "a".repeat(32);
const MESH = { kind: "mesh", ringId: RING } as const;

const outboxRows = () => f.raw.prepare(`SELECT op FROM outbox`).all() as { op: string }[];

const expectOneGroupDecline = (ring = RING) => {
  // MUTATION: an outbox row for a seat op — the outbox sends on the account's own
  // socket, which the server refuses (SEAT_OP_NEEDS_CAP_SOCKET), and which names it.
  expect(outboxRows()).toEqual([]);
  expect(pulls).toHaveBeenCalled();
  expect(takeMeshDecline("g1", ring, "me")).toBe(true);
  expect(outboxEnds()).toEqual([]);
};

describe("a group ring's decline takes the group-call route", () => {
  it("before any manager: noted as the decline of that ring, the mailbox pulled", async () => {
    expect(await declineFromNativeSurface("g1", "me", MESH)).toBe("queued");
    expectOneGroupDecline();
  });

  it("with a manager that never seated it: the group call's decline, no call.end", async () => {
    const invoke = jest.fn(async (..._a: unknown[]) => ({}));
    const manager = await initializeCallManager(config(invoke));
    await flush();

    expect(await declineFromNativeSurface("g1", "me", MESH)).toBe("queued");
    expectOneGroupDecline();
    expect(invoke).not.toHaveBeenCalledWith("call.end", expect.anything(), expect.anything());
    // The same group call may ring here again, as a new invitation.
    expect(
      (
        manager as unknown as { recentlyCancelledCallIds: Map<string, unknown> }
      ).recentlyCancelledCallIds.has("g1"),
    ).toBe(false);
  });

  it("held through a cold start: the manager notes the group call's decline", async () => {
    mockInfra = null;
    // The replayed End knew the ring from the report CallKit was given, not the account.
    expect(await declineFromNativeSurface("g1", null, MESH)).toBe("held");
    expect(pulls).not.toHaveBeenCalled();

    mockInfra = infraOf("me");
    const invoke = jest.fn(async (..._a: unknown[]) => ({}));
    await initializeCallManager(config(invoke));
    await flush();
    await flush();

    expectOneGroupDecline();
    expect(invoke).not.toHaveBeenCalledWith("call.end", expect.anything(), expect.anything());
  });

  it("two rings of one group call are two declines", async () => {
    await declineFromNativeSurface("g1", "me", MESH);
    await declineFromNativeSurface("g1", "me", { kind: "mesh", ringId: "b".repeat(32) });
    expect(takeMeshDecline("g1", RING, "me")).toBe(true);
    expect(takeMeshDecline("g1", "b".repeat(32), "me")).toBe(true);
  });

  it("a 1:1 call's decline takes no group-call route, and queues no call.end", async () => {
    expect(await declineFromNativeSurface("c1", "me")).toBe("queued");
    expect(outboxEnds()).toEqual([]);
    expect(takeMeshDecline("c1", RING, "me")).toBe(false);
  });
});
