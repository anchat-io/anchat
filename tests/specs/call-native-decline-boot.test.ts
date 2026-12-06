/**
 * A Decline made before a call manager exists is not lost.
 *
 * The user presses Decline on CallKit (or the Android notification) while the
 * app is cold-starting: the call manager is created only once the account is
 * live, and the native service reaches the decline first. It is queued in the
 * outbox at once when the local database is up, and held by id for the manager
 * either way, which records it like any other decline and never rings for the
 * call.
 *
 * Runs the REAL CallManager module (initializeCallManager) and outbox on real
 * SQLite; the signaling socket and the native bridges are fakes.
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
  endCallsForAccountTeardown,
  initializeCallManager,
  peekCallManager,
  resetCallManager,
} from "@/calling/managers/CallManager";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { CallType } from "@/calling/types/CallTypes";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

let f: LocalDbFixture;
const infraOf = (user: string) => ({
  db: f.db,
  outboxRepo: new OutboxRepository(f.db as never, user),
  selfUserId: () => user,
  // The decline asks for the pull that opens its ring.
  mailboxNotifications: { pull: async () => undefined },
});
beforeEach(async () => {
  f = await makeLocalDb();
  mockInfra = infraOf("me");
  mockOnSubscribe = null;
});
afterEach(async () => {
  resetCallManager();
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

/** The manager took the decline: its ring is declined when it opens, never rung. */
const declinedIn = (m: unknown, callId: string): boolean =>
  (m as { wasCallIdDeclined(id: string): boolean }).wasCallIdDeclined(callId);

describe("a decline made before the call manager exists", () => {
  it("is taken at once when the push named this infra's account, and queues no call.end", async () => {
    const outcome = await declineFromNativeSurface("c1", "me");
    expect(outcome).toBe("queued");

    // The call history is local to the device, so the decline queues
    // no `call.end` history row; what the caller hears is the calling code's.
    expect(outboxEnds()).toEqual([]);
  });

  it("is recorded by the manager once it exists, and the call never rings", async () => {
    await declineFromNativeSurface("c1");
    const invoke = jest.fn(async (..._a: unknown[]) => ({}));

    const manager = await initializeCallManager(config(invoke));
    await flush();

    // No server holds the call; nothing is asked of it (the ring is declined as it opens).
    expect(invoke).not.toHaveBeenCalledWith("call.end", expect.anything(), expect.anything());
    // The retransmitted invite is declined, not seated.
    const result = await manager.processIncomingInvite({
      callId: "c1",
      conversationId: "dm-1",
      callerId: "bob",
      callerName: "Bob",
      callType: CallType.AUDIO,
      isGroupCall: false,
      timestamp: Date.now(),
    });
    expect(result).toEqual({ busy: false, dropped: true, declined: true });
    expect(manager.getCurrentCall()).toBeNull();
  });

  it("is held by id when not even the database is up, and recorded once a manager exists", async () => {
    mockInfra = null;
    expect(await declineFromNativeSurface("c2", "me")).toBe("held");
    expect(outboxEnds()).toEqual([]);

    mockInfra = infraOf("me");
    const invoke = jest.fn(async (..._a: unknown[]) => ({}));
    await initializeCallManager(config(invoke));
    await flush();

    // MUTATION: not handing the held ids to the new manager leaves this at 0.
    // No server holds the call; nothing is asked of it (the ring is declined as it opens).
    expect(invoke).not.toHaveBeenCalledWith("call.end", expect.anything(), expect.anything());
  });

  it("is handed to the manager once, not again by the next one", async () => {
    await declineFromNativeSurface("c3");
    const first = jest.fn(async (..._a: unknown[]) => ({}));
    const one = await initializeCallManager(config(first));
    await flush();
    expect(declinedIn(one, "c3")).toBe(true);
    resetCallManager();

    const second = jest.fn(async (..._a: unknown[]) => ({}));
    const two = await initializeCallManager(config(second));
    await flush();

    expect(declinedIn(two, "c3")).toBe(false);
  });

  it("is held when the manager that took it had no infra, and recorded once the infra is back", async () => {
    // The infra can be absent while the manager exists (a sign-in or recovery
    // still finishing). The manager's providers are resolved per use
    // (CallManagerConfig), so the same manager sees the infra arrive, and a
    // second initializeCallManager for the account hands that manager back
    // (replacing it would clear the call ids it has marked cancelled)
    // and records what it held.
    let infraUp = false;
    const invoke = jest.fn(async (..._a: unknown[]) => ({}));
    const withFlag = {
      ...(config(invoke) as object),
      hasInfra: () => infraUp,
    } as never;
    const first = await initializeCallManager(withFlag);
    await first.declineFromNativeSurface("c5");
    expect(invoke).not.toHaveBeenCalled();

    infraUp = true;
    const next = await initializeCallManager(withFlag);
    await flush();

    expect(next).toBe(first);
    expect(declinedIn(next, "c5")).toBe(true);
  });
});

describe("a decline belongs to the account it was made under", () => {
  it("is queued only in the outbox of the account the push named", async () => {
    // The outbox is the infra's account's, and a row there is sent as that account.
    const outcome = await declineFromNativeSurface("c1", "someone-else");

    // MUTATION: writing the row whenever an infra is up queues it on the wrong account.
    expect(outcome).toBe("held");
    expect(outboxEnds()).toEqual([]);
  });

  it("is only held when the push named no account, and says so", async () => {
    // A replayed CallKit End knows the call's id and nothing else.
    const { logger } = await import("@/infrastructure/logger");
    const warn = jest.spyOn(logger, "warn");

    expect(await declineFromNativeSurface("c1")).toBe("held");

    expect(outboxEnds()).toEqual([]);
    expect(warn).toHaveBeenCalledWith("call.decline_waiting_for_manager", {
      callId: "c1",
      queued: false,
      why: "no_account",
    });
  });

  it("goes to the first manager when it named no account, and the server judges it", async () => {
    await declineFromNativeSurface("c1");
    const invoke = jest.fn(async (..._a: unknown[]) => ({}));

    const manager = await initializeCallManager(config(invoke));
    await flush();

    // The ring it declines opens under that account, or never opens here at all.
    expect(declinedIn(manager, "c1")).toBe(true);
  });

  it("is dropped, with a log, by a manager of another account", async () => {
    const { logger } = await import("@/infrastructure/logger");
    const warn = jest.spyOn(logger, "warn");
    await declineFromNativeSurface("c1", "me");
    const invoke = jest.fn(async (..._a: unknown[]) => ({}));

    const manager = await initializeCallManager(config(invoke, "someone-else"));
    await flush();

    // MUTATION: handing every held id to every manager records it as the wrong account.
    expect(invoke).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith("call.decline_dropped_other_account", { callId: "c1" });
    // Nor is the call cancelled there.
    expect(
      (manager as unknown as { wasCallIdCancelled(id: string): boolean }).wasCallIdCancelled("c1"),
    ).toBe(false);
  });

  it("is forgotten when the manager is reset", async () => {
    await declineFromNativeSurface("c1", "me");
    resetCallManager();
    const invoke = jest.fn(async (..._a: unknown[]) => ({}));

    await initializeCallManager(config(invoke));
    await flush();

    // MUTATION: not clearing in resetCallManager hands a retired account's decline on.
    expect(invoke).not.toHaveBeenCalled();
  });

  it("is forgotten by an account teardown, even with no manager to end", async () => {
    await declineFromNativeSurface("c1", "me");
    await endCallsForAccountTeardown("me");
    const invoke = jest.fn(async (..._a: unknown[]) => ({}));

    await initializeCallManager(config(invoke));
    await flush();

    // MUTATION: not clearing in endCallsForAccountTeardown.
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("the hand-over", () => {
  it("marks the held calls cancelled BEFORE the manager subscribes to incoming calls", async () => {
    await declineFromNativeSurface("c1", "me");
    let cancelledWhenSubscribing: boolean | null = null;
    mockOnSubscribe = () => {
      cancelledWhenSubscribing = (
        peekCallManager() as unknown as { wasCallIdCancelled(id: string): boolean }
      ).wasCallIdCancelled("c1");
    };

    await initializeCallManager(config(jest.fn(async (..._a: unknown[]) => ({}))));

    // MUTATION: marking after initialize() leaves a window in which the caller's
    // invite is seated and rings.
    expect(cancelledWhenSubscribing).toBe(true);
  });

  it("takes a decline held for want of infra the moment infra is there, with no re-init", async () => {
    // Nothing guarantees a re-init: initializeCallManager runs when the
    // overlay's deviceServing flips, and a user's infra is promoted once.
    let up = false;
    const invoke = jest.fn(async (..._a: unknown[]) => ({}));
    const manager = await initializeCallManager({
      ...(config(invoke) as object),
      hasInfra: () => up,
    } as never);
    expect(await manager.declineFromNativeSurface("c6")).toBe("held");
    expect(invoke).not.toHaveBeenCalled();

    up = true;
    for (const cb of [...mockInfraListeners]) cb();
    await flush();

    // MUTATION: without the infra subscription it waits for a re-init that may never come.
    expect(declinedIn(manager, "c6")).toBe(true);
  });

  it("does not take it for an infra that is another account's", async () => {
    let up = false;
    const invoke = jest.fn(async (..._a: unknown[]) => ({}));
    const manager = await initializeCallManager({
      ...(config(invoke) as object),
      hasInfra: () => up,
    } as never);
    await manager.declineFromNativeSurface("c7");

    up = true;
    mockInfra = infraOf("someone-else");
    for (const cb of [...mockInfraListeners]) cb();
    await flush();

    expect(invoke).not.toHaveBeenCalled();
  });

  it("holds a seated call's decline too, and records it when infra is back", async () => {
    // A decline of a RINGING call made with no infra must not end as a local
    // hang-up that tells nobody: it waits like an unseated one.
    let up = false;
    const invoke = jest.fn(async (..._a: unknown[]) => ({}));
    const manager = await initializeCallManager({
      ...(config(invoke) as object),
      hasInfra: () => up,
    } as never);
    await manager.processIncomingInvite({
      callId: "c9",
      conversationId: "dm-1",
      callerId: "bob",
      callerName: "Bob",
      callType: CallType.AUDIO,
      isGroupCall: false,
      timestamp: Date.now(),
    });
    expect(manager.getCurrentCall()?.callId).toBe("c9");

    expect(await manager.declineFromNativeSurface("c9")).toBe("held");
    up = true;
    for (const cb of [...mockInfraListeners]) cb();
    await flush();

    // MUTATION: ending the call without holding its decline loses it.
    expect(declinedIn(manager, "c9")).toBe(true);
  });

  it("holds a decline for another account than the live manager's under that account", async () => {
    // The push was for acct-2; the manager is me's. Not recorded as me.
    const invoke = jest.fn(async (..._a: unknown[]) => ({}));
    const manager = await initializeCallManager(config(invoke));

    const outcome = await declineFromNativeSurface("c1", "acct-2");

    // MUTATION: handing it to the live manager records another account's decline as me.
    expect(outcome).toBe("held");
    expect(invoke).not.toHaveBeenCalled();
    expect(
      (manager as unknown as { wasCallIdCancelled(id: string): boolean }).wasCallIdCancelled("c1"),
    ).toBe(false);

    // A manager of acct-2 takes it.
    const second = jest.fn(async (..._a: unknown[]) => ({}));
    const other = await initializeCallManager(config(second, "acct-2"));
    await flush();
    expect(declinedIn(other, "c1")).toBe(true);
  });

  it("still takes the live manager's own account's decline", async () => {
    const invoke = jest.fn(async (..._a: unknown[]) => ({}));
    await initializeCallManager(config(invoke));

    // Its ring is not open here yet: the reject goes when it opens.
    expect(await declineFromNativeSurface("c1", "me")).toBe("queued");
  });
});
