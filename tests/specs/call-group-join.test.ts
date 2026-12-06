/**
 * Joining a Space: the server's seat first, then media; and a call that ends
 * while it is being joined stays ended.
 *
 * Joining waits on TURN, then on the server's seat (`space.join`), then on the
 * SFU. The call can end during any of them — hung up, the Space ended — and
 * what ran after carried on as if it had not: a room joined with the
 * microphone open for a call that was over, and a failure that ended "the
 * current call", which by then could be a newer one. And a Space the server
 * refuses (full, removed, ended) must never open the microphone at all.
 *
 * Runs the REAL GroupCallHandler; the manager, server, SFU and TURN are fakes.
 */

const mockMicPermission = jest.fn(async () => undefined);
jest.mock("@/calling/managers/WebRTCManager", () => ({
  ensureMicrophonePermission: () => mockMicPermission(),
}));
jest.mock("@/calling/managers/CallSignaling", () => ({ sendBestEffort: () => undefined }));
jest.mock("@/infrastructure/turn", () => ({ TurnUnavailableError: class extends Error {} }));

import { GroupCallHandler, SpaceCallError } from "@/calling/managers/handlers/GroupCallHandler";
import { CallState, CallType } from "@/calling/types/CallTypes";
import { RequestNeverSentError, RpcError } from "@/infrastructure/sync/types";

function pending<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const SPACE = {
  space_id: "g1",
  conversation_id: "group-1",
  host_user_id: "host",
  host_tier: "PREMIUM",
  max_participants: 4,
  started_at: "2026-10-01T10:00:00.000Z",
  ends_at: "2026-10-01T11:00:00.000Z",
  ended_at: null,
};

function setup() {
  mockMicPermission.mockClear();
  const call: Record<string, unknown> & { callId: string; state: CallState } = {
    callId: "g1",
    conversationId: "group-1",
    callType: CallType.GROUP_VIDEO,
    state: CallState.CONNECTING,
    isLocalAudioMuted: false,
  };
  let current: typeof call | null = call;
  const turn = pending<{ ok: boolean }>();
  const join = pending<void>();
  // The SFU client's listeners and its readmit, so a test can drive them.
  const sfuListeners: Record<string, (payload: never) => void> = {};
  let readmit: (() => Promise<void>) | null = null;
  const sfu = {
    on: (event: string, fn: (payload: never) => void) => {
      sfuListeners[event] = fn;
    },
    setReadmit: (fn: () => Promise<void>) => {
      readmit = fn;
    },
    joinRoom: jest.fn(() => join.promise),
    leaveRoom: jest.fn(async () => undefined),
    setMuted: jest.fn(async () => undefined),
    getLocalStream: () => null,
  };
  // The server: every space.* op answers from here, or throws what is set.
  const answers: Record<string, unknown> = {
    "space.start": { space: SPACE },
    "space.join": { space: SPACE, seat_key: "seat-1", seats: [], seats_ok: true, read_at: "x" },
    "space.leave": { left: true },
    "space.end": { ended: true },
  };
  const refusals: Record<string, Error> = {};
  const invoke = jest.fn(async (op: string, _payload?: unknown) => {
    if (refusals[op]) throw refusals[op];
    return answers[op];
  });
  const signaling = {
    selfDeviceId: async () => "dev-1",
    setGroupCall: jest.fn(),
    sendParticipantJoin: jest.fn(async () => undefined),
  };
  const manager = {
    getCurrentCall: () => current,
    isLive: (c: unknown) => c === current,
    getTurnService: () => ({ ensureFresh: () => turn.promise }),
    updateCallState: (s: CallState) => {
      call.state = s;
    },
    constructSFUClient: jest.fn(() => sfu),
    startConnectTimeout: jest.fn(),
    setSFUClient: () => undefined,
    getDisplayName: () => "me",
    getUserId: () => "me",
    getAvatarUrl: () => undefined,
    resolveUserProfile: jest.fn(async (id: string) => ({ displayName: `name-of-${id}` })),
    getSignaling: () => signaling,
    getSpaceDeps: () => ({
      rpc: { invoke },
      db: { runInTransaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({}) },
      spaceRepo: { upsertSpace: jest.fn(), replaceHeldSeats: jest.fn() },
      callHistoryRepo: { insertLocal: jest.fn() },
    }),
    endCallInternal: jest.fn(async () => {
      current = null;
    }),
    emit: jest.fn(),
  };
  const handler = new GroupCallHandler(manager as never);
  handlers.push(handler);
  return {
    micPermission: mockMicPermission,
    handler,
    manager,
    signaling,
    sfu,
    turn,
    join,
    invoke,
    refusals,
    call,
    ops: () => invoke.mock.calls.map(c => c[0]),
    sfuEmit: (event: string, payload: unknown) => sfuListeners[event]?.(payload as never),
    readmit: () => readmit!(),
    end: () => {
      current = null;
    },
  };
}

const settle = () => new Promise(r => setImmediate(r));

// A join that lands starts the 30 s heartbeat; each test's handler stops it.
const handlers: GroupCallHandler[] = [];
afterEach(() => handlers.splice(0).forEach(h => h.stopHeartbeat()));

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

it("does not join the room of a call that ended during the TURN fetch", async () => {
  const t = setup();
  const joining = t.handler.joinGroupCall();
  await settle();

  t.end();
  t.turn.resolve({ ok: true });
  await joining;

  expect(t.ops()).toEqual([]);
  expect(t.manager.constructSFUClient).not.toHaveBeenCalled();
});

it("does not end the current call for a TURN failure of one that already ended", async () => {
  const t = setup();
  const joining = t.handler.joinGroupCall();
  await settle();

  t.end();
  t.turn.resolve({ ok: false });
  await joining;

  expect(t.manager.endCallInternal).not.toHaveBeenCalled();
});

it("takes the server's seat before any media, and joins the room the Space names", async () => {
  const t = setup();
  const joining = t.handler.joinGroupCall();
  t.turn.resolve({ ok: true });
  await settle();
  t.join.resolve();
  await joining;

  expect(t.ops()).toEqual(["space.join"]);
  expect(t.invoke.mock.calls[0][1]).toEqual({ space_id: "g1", device_id: "dev-1" });
  expect(t.sfu.joinRoom).toHaveBeenCalledWith("g1");
  // The host frames are the server row's host's, not whoever spoke first.
  expect(t.signaling.setGroupCall).toHaveBeenCalledWith("g1", "group-1", "host");
  // Everyone joins with the microphone off and no camera at all: the join
  // asked for the microphone's permission only.
  expect(t.sfu.setMuted).toHaveBeenCalledWith(true);
  expect(t.micPermission).toHaveBeenCalledTimes(1);
  expect(t.call.isLocalVideoEnabled).toBe(false);
  expect(t.call.space).toEqual({ deviceId: "dev-1", seatKey: "seat-1" });
});

it("never opens the microphone for a Space the server refuses", async () => {
  const t = setup();
  t.refusals["space.join"] = new RpcError({ code: "SPACE_FULL", message: "this Space is full" });
  const joining = t.handler.joinGroupCall();
  t.turn.resolve({ ok: true });

  const err = await joining.catch(e => e);
  expect(err).toBeInstanceOf(SpaceCallError);
  expect((err as SpaceCallError).friendly.code).toBe("SPACE-005");
  expect(t.manager.constructSFUClient).not.toHaveBeenCalled();
  expect(t.signaling.setGroupCall).not.toHaveBeenCalled();
});

it("frees the seat it got for a call that ended while the server answered", async () => {
  const t = setup();
  let answer!: () => void;
  t.invoke.mockImplementationOnce(
    () =>
      new Promise(res => {
        answer = () =>
          res({ space: SPACE, seat_key: "seat-1", seats: [], seats_ok: true, read_at: "x" });
      }),
  );
  const joining = t.handler.joinGroupCall();
  t.turn.resolve({ ok: true });
  await settle();

  t.end();
  answer();
  await joining;
  await settle();

  expect(t.ops()).toEqual(["space.join", "space.leave"]);
  expect(t.manager.constructSFUClient).not.toHaveBeenCalled();
});

it("leaves the room it finished joining after the call ended", async () => {
  // The floor under SFUClient's own refusal: a join that completed anyway.
  const t = setup();
  const joining = t.handler.joinGroupCall();
  t.turn.resolve({ ok: true });
  await settle();
  expect(t.sfu.joinRoom).toHaveBeenCalled();

  t.end();
  t.join.resolve();
  await joining;

  expect(t.sfu.leaveRoom).toHaveBeenCalledTimes(1);
  expect(t.sfu.setMuted).not.toHaveBeenCalled();
  expect(t.signaling.sendParticipantJoin).not.toHaveBeenCalled();
});

it("does not end the current call for a join failure of one that already ended", async () => {
  const t = setup();
  const joining = t.handler.joinGroupCall();
  t.turn.resolve({ ok: true });
  await settle();

  t.end();
  t.join.reject(new Error("sfu socket closed"));
  await joining;

  expect(t.manager.endCallInternal).not.toHaveBeenCalled();
});

describe("starting a Space", () => {
  const runSetup = (t: ReturnType<typeof setup>) =>
    (t.handler as unknown as { runGroupSetup: (call: unknown) => Promise<void> }).runGroupSetup(
      t.call,
    );

  it("starts it on the server, then sits in it like anyone", async () => {
    const t = setup();
    const starting = runSetup(t);
    t.turn.resolve({ ok: true });
    await settle();
    t.join.resolve();
    await starting;

    expect(t.ops()).toEqual(["space.start", "space.join"]);
    expect(t.invoke.mock.calls[0][1]).toEqual({ space_id: "g1", conversation_id: "group-1" });
    expect(t.manager.endCallInternal).not.toHaveBeenCalled();
  });

  it("shows the server's refusal and ends the call, with no Space to clean up", async () => {
    const t = setup();
    t.refusals["space.start"] = new RpcError({ code: "TIER_GATE", message: "paid tier" });
    const starting = runSetup(t);
    t.turn.resolve({ ok: true });
    await starting;

    const errorEmit = t.manager.emit.mock.calls.find(c => c[0] === "call:error");
    expect((errorEmit?.[1] as { error: SpaceCallError }).error.friendly.code).toBe("SPACE-003");
    expect(t.manager.endCallInternal).toHaveBeenCalled();
    expect(t.ops()).toEqual(["space.start"]);
  });

  it("ends a Space it started but could not sit in, rather than leave it LIVE", async () => {
    const t = setup();
    t.refusals["space.join"] = new RpcError({ code: "SERVER_ERROR", message: "boom" });
    const starting = runSetup(t);
    t.turn.resolve({ ok: true });
    await starting;
    await settle();

    expect(t.ops()).toEqual(["space.start", "space.join", "space.end"]);
    expect(t.manager.constructSFUClient).not.toHaveBeenCalled();
  });

  it("ends a Space whose host hung up while it was being started", async () => {
    const t = setup();
    let answer!: () => void;
    t.invoke.mockImplementationOnce(
      () =>
        new Promise(res => {
          answer = () => res({ space: SPACE });
        }),
    );
    const starting = runSetup(t);
    t.turn.resolve({ ok: true });
    await settle();

    t.end();
    answer();
    await starting;
    await settle();

    expect(t.ops()).toEqual(["space.start", "space.end"]);
    expect(t.signaling.sendParticipantJoin).not.toHaveBeenCalled();
  });
});

// A Space whose start waited on the network.
describe("a Space start abandoned or refused for its own live Space", () => {
  const { logger } = jest.requireActual("@/infrastructure/logger");
  const runSetup = (t: ReturnType<typeof setup>) =>
    (t.handler as unknown as { runGroupSetup: (call: unknown) => Promise<void> }).runGroupSetup(
      t.call,
    );
  const emitted = (t: ReturnType<typeof setup>, name: string) =>
    t.manager.emit.mock.calls.filter(c => c[0] === name).map(c => c[1]);
  const lostAnswer = () =>
    new RpcError({
      code: "NOT_CONNECTED",
      message: "lost its answer",
      retryable: true,
      details: { answerLost: true },
    });
  const neverSent = () => new RequestNeverSentError("no connection after 20000ms", true, "offline");
  // The logger spies of these tests only: the file's console spies stay.
  const spies: jest.SpyInstance[] = [];
  const quiet = (method: "info" | "warn") => {
    const spy = jest.spyOn(logger, method).mockImplementation(() => {});
    spies.push(spy);
    return spy;
  };
  afterEach(() => spies.splice(0).forEach(spy => spy.mockRestore()));

  describe("no orphaned Space", () => {
    it("ends the Space an abandoned start made, when its queued ask answers after the call ended", async () => {
      const t = setup();
      let answer!: () => void;
      t.invoke.mockImplementationOnce(
        () =>
          new Promise(res => {
            answer = () => res({ space: SPACE });
          }),
      );
      const starting = runSetup(t);
      t.turn.resolve({ ok: true });
      await settle();

      t.end(); // the call ended while the start waited on the socket
      expect(t.ops()).toEqual(["space.start"]); // nothing to end yet: the answer is not known
      answer();
      await starting;
      await settle();

      // MUTATION: no end for a start that answered after the call was over —
      // the group keeps a LIVE Space nobody hosts.
      expect(t.ops()).toEqual(["space.start", "space.end"]);
      expect(t.invoke.mock.calls[1][1]).toEqual({ space_id: "g1" });
    });

    it("keeps the Space of a start that answered before the call ended", async () => {
      const t = setup();
      const starting = runSetup(t);
      t.turn.resolve({ ok: true });
      await settle();
      t.join.resolve();
      await starting;
      await settle();
      expect(t.ops()).toEqual(["space.start", "space.join"]);
      expect(t.ops()).not.toContain("space.end");
    });

    it("ends the Space of a start that failed with its outcome open (the first ask landed, the second never left)", async () => {
      const info = quiet("info");
      const t = setup();
      let ask = 0;
      t.invoke.mockImplementation(async (op: string) => {
        if (op === "space.start") throw ask++ === 0 ? lostAnswer() : neverSent();
        return { ended: true };
      });
      const starting = runSetup(t);
      t.turn.resolve({ ok: true });
      await starting;
      await settle();

      // MUTATION: only a start that ANSWERED is ended — this is the device
      // test: the Space stood, hostless, behind an error.
      expect(t.ops()).toEqual(["space.start", "space.start", "space.end"]);
      expect(t.invoke.mock.calls[2][1]).toEqual({ space_id: "g1" });
      const shown = emitted(t, "call:error")[0] as { error: SpaceCallError };
      expect(shown.error.friendly.code).toBe("SPACE-001");
      expect(t.manager.endCallInternal).toHaveBeenCalledTimes(1);
      expect(info).toHaveBeenCalledWith("space.end_abandoned", { spaceId: "g1" });
    });

    it("ends it when the call is over by the time the open start fails", async () => {
      const t = setup();
      let fail!: (e: Error) => void;
      t.invoke.mockImplementationOnce(
        () =>
          new Promise((_res, rej) => {
            fail = rej;
          }),
      );
      const starting = runSetup(t);
      t.turn.resolve({ ok: true });
      await settle();
      t.end();
      fail(new RpcError({ code: "TIMEOUT", message: "timed out", retryable: true }));
      await starting;
      await settle();
      expect(t.ops()).toEqual(["space.start", "space.end"]);
      expect(emitted(t, "call:error")).toEqual([]);
    });

    it("ends nothing for a start the server refused, or one that never left the device", async () => {
      for (const failure of [
        new RpcError({ code: "TIER_GATE", message: "paid tier" }),
        neverSent(),
      ]) {
        const t = setup();
        t.invoke.mockImplementation(async () => {
          throw failure;
        });
        const starting = runSetup(t);
        t.turn.resolve({ ok: true });
        await starting;
        await settle();
        // MUTATION: every start failure ends the Space — a refusal asks to
        // end a Space that was never made.
        expect(t.ops().filter(op => op === "space.end")).toEqual([]);
      }
    });

    it("does not report a Space the server never made as a failed end", async () => {
      const warn = quiet("warn");
      const info = quiet("info");
      const t = setup();
      t.invoke.mockImplementation(async (op: string) => {
        if (op === "space.end") throw new RpcError({ code: "NOT_FOUND", message: "no such Space" });
        throw new RpcError({ code: "TIMEOUT", message: "timed out", retryable: true });
      });
      const starting = runSetup(t);
      t.turn.resolve({ ok: true });
      await starting;
      await settle();
      expect(info).toHaveBeenCalledWith("space.end_abandoned_none_made", { spaceId: "g1" });
      expect(warn.mock.calls.filter(c => c[0] === "space.end_abandoned_failed")).toEqual([]);
    });

    it("says an end that failed", async () => {
      const warn = quiet("warn");
      const t = setup();
      t.invoke.mockImplementation(async (op: string) => {
        throw op === "space.end"
          ? neverSent()
          : new RpcError({ code: "TIMEOUT", message: "timed out", retryable: true });
      });
      const starting = runSetup(t);
      t.turn.resolve({ ok: true });
      await starting;
      await settle();
      expect(warn.mock.calls.filter(c => c[0] === "space.end_abandoned_failed")).toHaveLength(1);
    });
  });

  describe("a start refused for the account's own live Space", () => {
    const LIVE = "live-space-1";
    const own = (host: string) =>
      new RpcError({
        code: "SPACE_LIVE",
        message: "live",
        details: { space_id: LIVE, host_user_id: host },
      });

    it("joins it as its host: the seat, the room and the call are the live Space's", async () => {
      const t = setup();
      t.refusals["space.start"] = own("me");
      const starting = runSetup(t);
      t.turn.resolve({ ok: true });
      await settle();
      t.join.resolve();
      await starting;

      // MUTATION: the refusal shown — SPACE-004 for the host's own Space.
      expect(t.ops()).toEqual(["space.start", "space.join"]);
      expect(t.invoke.mock.calls[1][1]).toEqual({ space_id: LIVE, device_id: "dev-1" });
      expect(t.sfu.joinRoom).toHaveBeenCalledWith(LIVE);
      expect(t.call.callId).toBe(LIVE);
      expect(t.signaling.setGroupCall).toHaveBeenCalledWith(
        LIVE,
        expect.any(String),
        expect.any(String),
      );
      expect(emitted(t, "call:error")).toEqual([]);
      expect(t.manager.endCallInternal).not.toHaveBeenCalled();
    });

    it("keeps the other host's refusal: SPACE-004, and nothing to end", async () => {
      const t = setup();
      t.refusals["space.start"] = own("bob");
      const starting = runSetup(t);
      t.turn.resolve({ ok: true });
      await starting;
      await settle();

      const shown = emitted(t, "call:error")[0] as { error: SpaceCallError };
      expect(shown.error.friendly.code).toBe("SPACE-004");
      expect(t.manager.endCallInternal).toHaveBeenCalled();
      expect(t.ops()).toEqual(["space.start"]);
      expect(t.call.callId).toBe("g1");
    });

    it("ends nothing when the seat in it is refused: the Space may be in use on the account's other device", async () => {
      const t = setup();
      t.refusals["space.start"] = own("me");
      t.refusals["space.join"] = new RpcError({ code: "TOO_MANY_DEVICES", message: "too many" });
      const starting = runSetup(t);
      t.turn.resolve({ ok: true });
      await starting;
      await settle();
      // MUTATION: the adopted Space treated as started here — a failed join on
      // a second device ends the Space the first one is hosting.
      expect(t.ops()).toEqual(["space.start", "space.join"]);
      expect((emitted(t, "call:error")[0] as { error: SpaceCallError }).error.friendly.code).toBe(
        "SPACE-008",
      );
    });

    it("ends nothing, and joins nothing, when the call ended while the start waited", async () => {
      const t = setup();
      let refuse!: () => void;
      t.invoke.mockImplementationOnce(
        () =>
          new Promise((_res, rej) => {
            refuse = () => rej(own("me"));
          }),
      );
      const starting = runSetup(t);
      t.turn.resolve({ ok: true });
      await settle();
      t.end();
      refuse();
      await starting;
      await settle();
      expect(t.ops()).toEqual(["space.start"]);
    });
  });

  describe("the connect deadline starts with the SFU join", () => {
    it("is not started by the server calls, and is started once, as the room is joined", async () => {
      const t = setup();
      const starting = runSetup(t);
      t.turn.resolve({ ok: true });
      await settle();
      // The room is being joined; the start and the seat have answered.
      expect(t.sfu.joinRoom).toHaveBeenCalled();
      expect(t.manager.startConnectTimeout).toHaveBeenCalledTimes(1);
      // MUTATION: armed after joinRoom — an SFU that never welcomes the device
      // is never ended; before the seat — the deadline runs on the network wait.
      expect(t.manager.startConnectTimeout.mock.invocationCallOrder[0]).toBeLessThan(
        t.sfu.joinRoom.mock.invocationCallOrder[0],
      );
      expect(t.ops()).toEqual(["space.start", "space.join"]);
      t.join.resolve();
      await starting;
    });

    it("is not started while the start waits on the socket, nor by a seat refused", async () => {
      const t = setup();
      t.invoke.mockImplementation(() => new Promise(() => {})); // held: no answer yet
      void runSetup(t);
      t.turn.resolve({ ok: true });
      await settle();
      expect(t.manager.startConnectTimeout).not.toHaveBeenCalled();

      const refused = setup();
      refused.refusals["space.join"] = new RpcError({ code: "SPACE_FULL", message: "full" });
      const joining = refused.handler.joinGroupCall();
      refused.turn.resolve({ ok: true });
      await joining.catch(() => undefined);
      expect(refused.manager.startConnectTimeout).not.toHaveBeenCalled();
    });
  });
});

describe("the seat while in the room", () => {
  type Beat = { beat: (call: unknown) => Promise<void> };
  const joined = async (t: ReturnType<typeof setup>) => {
    const joining = t.handler.joinGroupCall();
    t.turn.resolve({ ok: true });
    await settle();
    t.join.resolve();
    await joining;
    t.invoke.mockClear();
  };
  const beat = (t: ReturnType<typeof setup>) =>
    (t.handler as unknown as Beat).beat(t.manager.getCurrentCall());

  it("asks for a lost seat again and keeps the call", async () => {
    const t = setup();
    await joined(t);
    t.invoke.mockImplementation(async (op: string) =>
      op === "space.heartbeat"
        ? { seated: false }
        : { space: SPACE, seat_key: "seat-2", seats: [], seats_ok: true, read_at: "x" },
    );
    await beat(t);
    expect(t.ops()).toEqual(["space.heartbeat", "space.join"]);
    expect(t.call.space).toEqual({ deviceId: "dev-1", seatKey: "seat-2" });
    expect(t.manager.endCallInternal).not.toHaveBeenCalled();
  });

  it("does not end the call when the server could not be asked — the next beat asks again", async () => {
    const t = setup();
    await joined(t);
    t.invoke.mockImplementation(async (op: string) => {
      if (op === "space.heartbeat") return { seated: false };
      throw new RpcError({ code: "TIMEOUT", message: "socket reconnecting" });
    });
    await beat(t);
    t.invoke.mockImplementation(async (op: string) => {
      if (op === "space.heartbeat") return { seated: false };
      throw new RpcError({ code: "RATE_LIMITED", message: "a moment" });
    });
    await beat(t);
    expect(t.manager.endCallInternal).not.toHaveBeenCalled();
    expect(t.manager.emit.mock.calls.some(c => c[0] === "call:error")).toBe(false);
  });

  it("ends the call on a refusal, and says why", async () => {
    const t = setup();
    await joined(t);
    t.invoke.mockImplementation(async (op: string) => {
      if (op === "space.heartbeat") return { seated: false };
      throw new RpcError({ code: "SPACE_FULL", message: "full" });
    });
    await beat(t);
    const errorEmit = t.manager.emit.mock.calls.find(c => c[0] === "call:error");
    expect((errorEmit?.[1] as { error: SpaceCallError }).error.friendly.code).toBe("SPACE-005");
    expect(t.manager.endCallInternal).toHaveBeenCalled();
  });

  it("gives back a seat it regained for a call that ended meanwhile", async () => {
    const t = setup();
    await joined(t);
    t.invoke.mockImplementation(async (op: string) => {
      if (op === "space.heartbeat") return { seated: false };
      if (op === "space.join") {
        t.end();
        return { space: SPACE, seat_key: "seat-2", seats: [], seats_ok: true, read_at: "x" };
      }
      return { left: true };
    });
    await beat(t);
    await settle();
    expect(t.ops()).toEqual(["space.heartbeat", "space.join", "space.leave"]);
    expect(t.invoke.mock.calls[2][1]).toEqual({ space_id: "g1", device_id: "dev-1" });
  });

  it("starts no heartbeat for a call that ended while it announced itself", async () => {
    const t = setup();
    t.signaling.sendParticipantJoin.mockImplementation(async () => {
      t.end();
    });
    const joining = t.handler.joinGroupCall();
    t.turn.resolve({ ok: true });
    await settle();
    t.join.resolve();
    await joining;
    expect((t.handler as unknown as { heartbeat: unknown }).heartbeat).toBeNull();
  });

  it("a stale call's heartbeat never stops a newer call's", async () => {
    const t = setup();
    await joined(t);
    const running = (t.handler as unknown as { heartbeat: { callId: string } }).heartbeat;
    expect(running.callId).toBe("g1");
    t.handler.stopHeartbeat("another-space");
    expect((t.handler as unknown as { heartbeat: unknown }).heartbeat).toBe(running);
  });
});

it("ends a Space whose host hung up while taking their seat, rather than leave it LIVE", async () => {
  const t = setup();
  const answer = t.invoke.getMockImplementation()!;
  t.invoke.mockImplementation(async (op: string, payload?: unknown) => {
    const answered = await answer(op, payload);
    // Hung up while the server seated them.
    if (op === "space.join") t.end();
    return answered;
  });
  const starting = (
    t.handler as unknown as { runGroupSetup: (call: unknown) => Promise<void> }
  ).runGroupSetup(t.call);
  t.turn.resolve({ ok: true });
  await starting;
  await settle();
  // The seat just taken is given back, and the Space this device started is
  // ended rather than left LIVE and empty.
  expect(t.ops()).toEqual(["space.start", "space.join", "space.leave", "space.end"]);
});

describe("who is in the room", () => {
  type Seat = { seatParticipant: (c: unknown, u: string, a?: boolean, v?: boolean) => void };
  const seat = (t: ReturnType<typeof setup>, userId: string, hasAudio?: boolean) =>
    (t.handler as unknown as Seat).seatParticipant(t.call, userId, hasAudio, false);

  it("never lists this device among its own participants", () => {
    const t = setup();
    (t.call as Record<string, unknown>).participants = new Map();
    seat(t, "me");
    expect((t.call.participants as Map<string, unknown>).size).toBe(0);
  });

  it("names someone the SFU announced by id alone, from this device's copy of them", async () => {
    const t = setup();
    (t.call as Record<string, unknown>).participants = new Map();
    seat(t, "bob");
    await settle();
    const bob = (t.call.participants as Map<string, { displayName?: string }>).get("bob");
    expect(bob?.displayName).toBe("name-of-bob");
  });

  it("keeps the host the host, and its name, when a reconnect announces it again", () => {
    const t = setup();
    (t.call as Record<string, unknown>).callerId = "host";
    (t.call as Record<string, unknown>).participants = new Map([
      ["host", { userId: "host", displayName: "Hostname", role: "HOST", isAudioMuted: false }],
    ]);
    seat(t, "host", undefined);
    const host = (t.call.participants as Map<string, { role: string; displayName?: string }>).get(
      "host",
    );
    expect(host?.role).toBe("HOST");
    expect(host?.displayName).toBe("Hostname");
  });
});

describe("the room at the SFU", () => {
  const joined = async (t: ReturnType<typeof setup>) => {
    const joining = t.handler.joinGroupCall();
    t.turn.resolve({ ok: true });
    await settle();
    t.join.resolve();
    await joining;
    t.invoke.mockClear();
  };

  it("joins a lost room again through the seat, which admits the person to it", async () => {
    const t = setup();
    await joined(t);
    t.invoke.mockImplementation(async () => ({
      space: SPACE,
      seat_key: "seat-2",
      seats: [],
      seats_ok: true,
      read_at: "x",
    }));
    await t.readmit();
    // MUTATION: no readmit — an SFU that lost the room, or an admission that
    // ended, takes nobody back.
    expect(t.ops()).toEqual(["space.join"]);
    expect(t.invoke.mock.calls[0][1]).toEqual({ space_id: "g1", device_id: "dev-1" });
    expect(t.call.space).toEqual({ deviceId: "dev-1", seatKey: "seat-2" });
  });

  it("tells a refusal to admit apart from a server it could not ask", async () => {
    const { SfuReadmitRefusedError } = jest.requireActual("@/calling/managers/sfuErrors");
    const t = setup();
    await joined(t);
    t.refusals["space.join"] = new RpcError({ code: "KICKED", message: "removed" });
    // MUTATION: a refusal tried again — a removed person's app reconnects
    // five times into a room that refuses it.
    await expect(t.readmit()).rejects.toBeInstanceOf(SfuReadmitRefusedError);
    t.refusals["space.join"] = new RpcError({ code: "TIMEOUT", message: "socket reconnecting" });
    // MUTATION: a timeout read as a refusal — a phone in a tunnel is put out
    // of the Space.
    await expect(t.readmit()).rejects.not.toBeInstanceOf(SfuReadmitRefusedError);
  });

  // The SFU's kick leads the application's own events
  // (`space.ended`, `space.kicked`), so a readmit can be answered first. The
  // ANSWER decides: SPACE_ENDED and KICKED are the same facts the events report
  // and end the call as they do, quietly; an event that got there first makes
  // the late answer a no-op; nothing waits on a timer.
  describe("a kick explained by the server's answer", () => {
    const { logger } = jest.requireActual("@/infrastructure/logger");
    afterEach(() => jest.useRealTimers());

    /** The readmit refused with `code`, and the SFU client telling the handler so. */
    const refusedWith = async (t: ReturnType<typeof setup>, code: string) => {
      const { SfuReadmitRefusedError } = jest.requireActual("@/calling/managers/sfuErrors");
      t.refusals["space.join"] = new RpcError({ code: code as never, message: code });
      const refusal = await t.readmit().catch((e: unknown) => e);
      expect(refusal).toBeInstanceOf(SfuReadmitRefusedError);
      t.sfuEmit("disconnected", { roomId: "g1", reason: "refused", error: refusal });
      await settle();
    };
    const emitted = (t: ReturnType<typeof setup>, name: string) =>
      t.manager.emit.mock.calls.filter(c => c[0] === name).map(c => c[1]);

    it("SPACE_ENDED ends the call quietly, as space.ended does", async () => {
      const info = jest.spyOn(logger, "info").mockImplementation(() => {});
      const t = setup();
      await joined(t);
      await refusedWith(t, "SPACE_ENDED");
      // MUTATION: the answer shown as an error — the host's own End Space
      // closes the other devices with an "ended" alert.
      expect(emitted(t, "call:error")).toEqual([]);
      expect(t.manager.endCallInternal).toHaveBeenCalledTimes(1);
      expect(t.manager.endCallInternal).toHaveBeenCalledWith("REMOTE_HANGUP", { fromServer: true });
      const explained = info.mock.calls.filter(c => c[0] === "space.kick_explained_by_end");
      expect(explained).toEqual([
        ["space.kick_explained_by_end", { spaceId: "g1", code: "SPACE_ENDED" }],
      ]);
    });

    it("KICKED ends the call with the removed notice, as space.kicked does", async () => {
      const t = setup();
      await joined(t);
      await refusedWith(t, "KICKED");
      // MUTATION: the answer shown as an error, or ended without the notice.
      expect(emitted(t, "call:error")).toEqual([]);
      expect(emitted(t, "call:space_notice")).toEqual([
        { kind: "removed", spaceId: "g1", byUserId: null },
      ]);
      expect(t.manager.endCallInternal).toHaveBeenCalledTimes(1);
      expect(t.manager.endCallInternal).toHaveBeenCalledWith("REMOVED_FROM_SPACE", {
        fromServer: true,
      });
    });

    it("the event first, then the answer: the call is ended once, by the event, and the answer says nothing", async () => {
      const t = setup();
      await joined(t);
      // `space.ended` lands while space.join is in flight: onSpaceIntent ends the call.
      t.invoke.mockImplementation(async () => {
        t.end();
        throw new RpcError({ code: "SPACE_ENDED", message: "ended" });
      });
      const { SfuReadmitRefusedError } = jest.requireActual("@/calling/managers/sfuErrors");
      const refusal = await t.readmit().catch((e: unknown) => e);
      t.sfuEmit("disconnected", { roomId: "g1", reason: "refused", error: refusal });
      await settle();
      // MUTATION: no liveness check — the late answer ends the next call, or
      // ends this one twice, and shows an alert for a Space that ended cleanly.
      expect(refusal).toBeInstanceOf(SfuReadmitRefusedError);
      expect(t.manager.endCallInternal).not.toHaveBeenCalled();
      expect(emitted(t, "call:error")).toEqual([]);
      expect(emitted(t, "call:space_notice")).toEqual([]);
      // …and an answer handed to the handler for a call that has ended since
      // (the call object outlives the current-call slot) does nothing either.
      for (const code of ["SPACE_ENDED", "KICKED", "SPACE_FULL"]) {
        await (
          t.handler as unknown as { seatRefused: (c: unknown, e: unknown) => Promise<void> }
        ).seatRefused(t.call, new RpcError({ code: code as never, message: code }));
      }
      expect(t.manager.endCallInternal).not.toHaveBeenCalled();
      expect(t.manager.emit).not.toHaveBeenCalledWith("call:error", expect.anything());
      expect(emitted(t, "call:space_notice")).toEqual([]);
    });

    it("the same two answers, to a heartbeat's re-join, end the call the same way", async () => {
      const t = setup();
      await joined(t);
      t.invoke.mockImplementation(async (op: string) => {
        if (op === "space.heartbeat") return { seated: false };
        throw new RpcError({ code: "SPACE_ENDED", message: "ended" });
      });
      await (t.handler as unknown as { beat: (c: unknown) => Promise<void> }).beat(
        t.manager.getCurrentCall(),
      );
      expect(emitted(t, "call:error")).toEqual([]);
      expect(t.manager.endCallInternal).toHaveBeenCalledTimes(1);
    });

    it("a seat lost to a silence is taken again at once — no timer stands in for the answer", async () => {
      const t = setup();
      await joined(t);
      t.invoke.mockImplementation(async () => ({
        space: SPACE,
        seat_key: "seat-2",
        seats: [],
        seats_ok: true,
        read_at: "x",
      }));
      jest.useFakeTimers();
      const asking = t.readmit();
      await jest.advanceTimersByTimeAsync(0);
      // MUTATION: a settle before the ask — a suspended phone waits seconds for a seat.
      expect(t.ops()).toEqual(["space.join"]);
      await asking;
      expect(t.call.space).toEqual({ deviceId: "dev-1", seatKey: "seat-2" });
      expect(t.manager.endCallInternal).not.toHaveBeenCalled();
    });

    it("any other refusal is still an error, said", async () => {
      const t = setup();
      await joined(t);
      await refusedWith(t, "SPACE_FULL");
      expect(emitted(t, "call:error")).toHaveLength(1);
      expect(emitted(t, "call:space_notice")).toEqual([]);
      expect(t.manager.endCallInternal).toHaveBeenCalledTimes(1);
    });
  });

  it("ends the call, saying why, when the SFU client was refused", async () => {
    const { SfuReadmitRefusedError } = jest.requireActual("@/calling/managers/sfuErrors");
    const t = setup();
    await joined(t);
    t.sfuEmit("disconnected", {
      roomId: "g1",
      reason: "refused",
      error: new SfuReadmitRefusedError(new RpcError({ code: "SPACE_FULL", message: "full" })),
    });
    await settle();
    const errorEmit = t.manager.emit.mock.calls.find(c => c[0] === "call:error");
    expect((errorEmit?.[1] as { error: SpaceCallError }).error.friendly.code).toBe("SPACE-005");
    expect(t.manager.endCallInternal).toHaveBeenCalled();
  });

  it("shows someone the SFU stopped forwarding as muted, whatever their app says", () => {
    const t = setup();
    (t.call as Record<string, unknown>).participants = new Map([
      ["bob", { userId: "bob", isAudioMuted: false }],
      ["carol", { userId: "carol", isAudioMuted: true }],
    ]);
    const handlers = t.handler as unknown as { setupSFUHandlers: (sfu: unknown) => void };
    handlers.setupSFUHandlers(t.sfu);
    t.sfuEmit("participant:state", { userId: "bob", kind: "audio", enabled: false, forced: true });
    // The SFU forwarding again is not the person speaking: their own
    // microphone decides (call.mute).
    t.sfuEmit("participant:state", { userId: "carol", kind: "audio", enabled: true, forced: true });
    const people = t.call.participants as Map<string, { isAudioMuted: boolean }>;
    // MUTATION: forced state ignored — a moderator's mute shows the person as
    // talking on every other screen.
    expect(people.get("bob")?.isAudioMuted).toBe(true);
    // MUTATION: forced "on" read as unmuted — a person brought up to the
    // stage shows as talking with their microphone closed.
    expect(people.get("carol")?.isAudioMuted).toBe(true);
  });
});
