/**
 * An account teardown ends the live call.
 *
 * The CallManager is a process singleton that outlives the infra. Nothing
 * reset it on logout, so the call kept its SFU client, its signaling and its
 * CallKit call: after the infra went, the SFU reconnect loop threw
 * "infra not initialized", `call:ended` never fired and CallKit kept the
 * microphone. `endCallsForAccountTeardown` ends the call while the rpc still
 * runs, then drops the manager.
 *
 * Runs the REAL CallManager, GroupCallHandler and SFUClient; only native
 * bridges and the composition root are fakes, because this suite runs under
 * Node (same fakes as call-teardown.test.ts).
 *
 * RULE FOR THIS FILE: every assertion traces to a shipped bug
 * or to an invariant stated in a code comment.
 */

jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => ({}) }));
jest.mock("@/state/stores/authStore", () => ({ authStore: { getState: () => ({}) } }));
jest.mock("@/calling/managers/CallSignaling", () => ({
  CallSignaling: class {},
  sendBestEffort: (_s: string, p?: Promise<void>) => p?.catch(() => undefined),
}));
jest.mock("@/calling/audio/CallAudioController", () => ({ CallAudioController: class {} }));
jest.mock("@/calling/services/CallHistoryService", () => ({ deriveStatus: () => "COMPLETED" }));
jest.mock("@/infrastructure/turn", () => ({ TurnUnavailableError: class extends Error {} }));
jest.mock("@/calling/native/CallKeepService", () => {
  const noop = () => undefined;
  const keep = new Proxy({}, { get: () => noop });
  return { getCallKeepService: () => keep };
});
jest.mock("expo-audio", () => ({
  getRecordingPermissionsAsync: async () => ({ status: "granted" }),
  requestRecordingPermissionsAsync: async () => ({ status: "granted" }),
}));
jest.mock("expo-image-picker", () => ({
  getCameraPermissionsAsync: async () => ({ status: "granted" }),
  requestCameraPermissionsAsync: async () => ({ status: "granted" }),
}));
jest.mock("@/auth/getAuthToken", () => ({ getAuthToken: async () => null }));
jest.mock("react-native-webrtc", () => ({
  MediaStream: class {},
  RTCPeerConnection: class {},
  RTCSessionDescription: class {},
  RTCIceCandidate: class {},
  mediaDevices: { getUserMedia: jest.fn() },
}));

import { logger } from "@/infrastructure/logger";
import {
  endCallsForAccountTeardown,
  endLiveCallKeepManager,
  getCallManager,
  peekCallManager,
  resetCallManager,
  type CallManager,
} from "@/calling/managers/CallManager";
import { SFUClient } from "@/calling/managers/SFUClient";
import {
  CallDirection,
  CallEndReason,
  CallState,
  CallType,
  type Call,
} from "@/calling/types/CallTypes";

/** CallManager.END_SIGNALS_WAIT_MS — the longest a teardown waits for the end work. */
const END_SIGNALS_WAIT_MS = 5_000;

/** A promise settled from outside — work still on the wire. */
function pending<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

function fakeSignaling(hasCallContext = true) {
  return {
    hasCallContext: () => hasCallContext,
    sendEnd: jest.fn(async () => undefined),
    sendGroupCallEnded: jest.fn(async () => undefined),
    sendParticipantLeave: jest.fn(async () => undefined),
    clearPeer: jest.fn(),
    cleanup: jest.fn(),
  };
}

interface SetupOpts {
  state?: CallState;
  direction?: CallDirection;
  group?: boolean;
  /** What `space.leave` does; default answers at once. */
  spaceLeave?: () => Promise<unknown>;
  /** What the direct `call.end` does; default answers at once. */
  callEnd?: () => Promise<unknown>;
  /** The call has no signaling context (it ended before it connected). */
  noCallContext?: boolean;
  /** The infra is gone: the Space dependencies cannot be resolved. */
  infraGone?: boolean;
}

function setup(opts: SetupOpts = {}) {
  const group = opts.group ?? false;
  const order: string[] = [];
  const invoke = jest.fn(async (op: string): Promise<unknown> => {
    if (op === "space.leave") return opts.spaceLeave ? opts.spaceLeave() : {};
    if (op === "call.end") return opts.callEnd ? opts.callEnd() : {};
    return {};
  });
  const manager = getCallManager({
    userId: "me",
    turnService: () => ({}) as never,
    rpc: () => ({ invoke }) as never,
    spaces: () => {
      order.push("seat.release");
      if (opts.infraGone) throw new Error("[CompositionRoot] infra not initialized");
      return { rpc: { invoke } };
    },
    hasInfra: () => true,
  } as never);
  const signaling = fakeSignaling(!opts.noCallContext);
  (manager as unknown as { signaling: unknown }).signaling = signaling;

  const incoming = opts.direction === CallDirection.INCOMING;
  const call: Call = manager.createCallObject({
    callId: "c1",
    conversationId: "conv-1",
    callType: group ? CallType.AUDIO : CallType.VIDEO,
    direction: opts.direction ?? CallDirection.OUTGOING,
    callerId: incoming ? "bob" : "me",
    calleeId: incoming ? "me" : "bob",
    isGroupCall: group,
  });
  call.state = opts.state ?? CallState.CONNECTED;
  if (call.state === CallState.CONNECTED) call.connectedAt = Date.now();
  if (group) call.space = { deviceId: "dev-1", seatKey: "seat-1" } as Call["space"];
  manager.setCurrentCall(call);

  const sfu = new SFUClient("me", {} as never, "https://sfu.test");
  const sfuInternals = sfu as unknown as Record<string, unknown>;
  sfuInternals.roomId = "c1";
  sfuInternals.isConnected = true;
  const realLeaveRoom = sfu.leaveRoom.bind(sfu);
  const leaveRoom = jest.spyOn(sfu, "leaveRoom").mockImplementation(async () => {
    order.push("sfu.leave");
    return realLeaveRoom();
  });
  if (group) (manager as unknown as { sfuClient: unknown }).sfuClient = sfu;
  const webrtc = { cleanup: jest.fn(() => void order.push("webrtc.cleanup")) };
  manager.setWebRTCManager(webrtc as never);

  const ended = jest.fn();
  manager.on("call:ended", ended);
  return { manager, invoke, signaling, call, sfu, sfuInternals, leaveRoom, ended, order, webrtc };
}

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  jest.useRealTimers();
  resetCallManager();
});

describe("a connected Space when its account is torn down", () => {
  it("frees the seat, leaves the SFU room, emits call:ended and drops the manager", async () => {
    const t = setup({ group: true });

    await endCallsForAccountTeardown("me");

    // MUTATION: no call end in the teardown — the seat stayed taken, the room
    // stayed joined and `call:ended` never reached CallKit.
    expect(t.invoke).toHaveBeenCalledWith(
      "space.leave",
      { space_id: "c1", device_id: "dev-1" },
      expect.anything(),
    );
    expect(t.leaveRoom).toHaveBeenCalledTimes(1);
    expect(t.ended).toHaveBeenCalledWith({ call: t.call, reason: CallEndReason.LOCAL_HANGUP });
    expect(peekCallManager()).toBeNull();
  });

  it("does not reconnect the SFU once the account is gone", async () => {
    const t = setup({ group: true });

    await endCallsForAccountTeardown("me");

    // The room is "lost" again after the teardown, as the dying socket reports
    // it: the reconnect loop is what threw "infra not initialized".
    // MUTATION: leaving the SFU client untouched — `left` stays false and the
    // loop starts.
    const reconnect = jest.fn(async () => undefined);
    t.sfuInternals.reconnect = reconnect;
    t.sfuInternals.roomId = "c1";
    t.sfuInternals.isConnected = true;
    (t.sfuInternals.connectionLost as (why: string) => void).call(t.sfu, "socket_closed");

    expect(reconnect).not.toHaveBeenCalled();
  });
});

describe("how long the teardown waits for the end work", () => {
  it("waits for the work while it is under way", async () => {
    const seat = pending();
    const t = setup({ group: true, spaceLeave: () => seat.promise });

    let done = false;
    const tearing = endCallsForAccountTeardown("me").then(() => {
      done = true;
    });
    await new Promise(r => setImmediate(r));

    // MUTATION: not awaiting the end work — the rpc is stopped under the seat
    // release.
    expect(t.invoke).toHaveBeenCalledWith("space.leave", expect.anything(), expect.anything());
    expect(done).toBe(false);
    expect(peekCallManager()).not.toBeNull();

    seat.resolve();
    await tearing;
    expect(done).toBe(true);
    expect(peekCallManager()).toBeNull();
  });

  it("gives up at END_SIGNALS_WAIT_MS when the work never finishes", async () => {
    jest.useFakeTimers();
    setup({ group: true, spaceLeave: () => new Promise(() => undefined) });

    let done = false;
    const tearing = endCallsForAccountTeardown("me").then(() => {
      done = true;
    });
    await jest.advanceTimersByTimeAsync(END_SIGNALS_WAIT_MS - 1);
    expect(done).toBe(false);

    // MUTATION: no bound — a dead network held the sign-out forever.
    await jest.advanceTimersByTimeAsync(1);
    await tearing;
    expect(done).toBe(true);
    expect(peekCallManager()).toBeNull();
  });
});

describe("media is released before anything that can fail", () => {
  it("releases the SFU and WebRTC, emits call:ended and resets when the infra is gone", async () => {
    const t = setup({ group: true, infraGone: true });
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);

    await endCallsForAccountTeardown("me");

    // The seat release cannot resolve its dependencies: a logged failure of
    // that leave, never a throw that stops the media release behind it.
    // MUTATION: resolving the Space deps outside the promise chain, or
    // releasing the seat before the media.
    expect(warn).toHaveBeenCalledWith("space.leave_failed", expect.anything());
    expect(t.leaveRoom).toHaveBeenCalledTimes(1);
    expect(t.webrtc.cleanup).toHaveBeenCalledTimes(1);
    expect(t.ended).toHaveBeenCalledTimes(1);
    expect(peekCallManager()).toBeNull();
  });

  it("leaves the SFU and cleans WebRTC before it asks for the seat back", async () => {
    const t = setup({ group: true });

    await endCallsForAccountTeardown("me");

    expect(t.order).toEqual(["sfu.leave", "webrtc.cleanup", "seat.release"]);
  });
});

describe("a call hung up just before the teardown", () => {
  it("waits for that call's end work before the reset", async () => {
    const seat = pending();
    const t = setup({ group: true, spaceLeave: () => seat.promise });

    // The user hangs up; the seat release is still on the wire. Then the
    // account is torn down at once: there is no live call left to end.
    await t.manager.endCallInternal(CallEndReason.LOCAL_HANGUP);
    expect(t.manager.getCurrentCall()).toBeNull();
    let done = false;
    const tearing = endCallsForAccountTeardown("me").then(() => {
      done = true;
    });
    await new Promise(r => setImmediate(r));

    // MUTATION: waiting only for the live call — the reset (and the rpc stop
    // behind it) cut the earlier call's end work off.
    expect(done).toBe(false);
    expect(peekCallManager()).not.toBeNull();

    seat.resolve();
    await tearing;
    expect(peekCallManager()).toBeNull();
  });

  it("stops waiting for it at END_SIGNALS_WAIT_MS", async () => {
    jest.useFakeTimers();
    const t = setup({ group: true, spaceLeave: () => new Promise(() => undefined) });
    await t.manager.endCallInternal(CallEndReason.LOCAL_HANGUP);

    const tearing = endCallsForAccountTeardown("me");
    await jest.advanceTimersByTimeAsync(END_SIGNALS_WAIT_MS);
    await tearing;

    expect(peekCallManager()).toBeNull();
  });
});

describe("media is already released when the seat is asked back", () => {
  it("has left the SFU and cleaned WebRTC by the time releaseSeat runs", async () => {
    const t = setup({ group: true });
    let seen: string[] | undefined;
    const handler = (
      t.manager as unknown as { groupHandler: { releaseSeat: (c: Call) => Promise<void> } }
    ).groupHandler;
    const real = handler.releaseSeat.bind(handler);
    jest.spyOn(handler, "releaseSeat").mockImplementation(call => {
      // A synchronous look: nothing deferred, nothing resolved lazily.
      seen ??= [...t.order];
      return real(call);
    });

    await endCallsForAccountTeardown("me");

    // MUTATION: the seat released before the media — a synchronous failure
    // there would have left the microphone held.
    expect(seen).toEqual(["sfu.leave", "webrtc.cleanup"]);
  });

  it("releases the media and still resets the manager when releaseSeat throws synchronously", async () => {
    const t = setup({ group: true });
    const handler = (t.manager as unknown as { groupHandler: { releaseSeat: () => never } })
      .groupHandler;
    jest.spyOn(handler, "releaseSeat").mockImplementation(() => {
      throw new Error("release failed");
    });

    // The media is out before the throw: that is what matters. The throw reaches
    // the caller, which reports it and goes on.
    await endCallsForAccountTeardown("me").catch(() => undefined);

    expect(t.leaveRoom).toHaveBeenCalledTimes(1);
    expect(t.webrtc.cleanup).toHaveBeenCalledTimes(1);
    expect(peekCallManager()).toBeNull();
  });
});

describe("the history write is end work", () => {
  it("waits for the work a call:ended listener registered, within the bound", async () => {
    jest.useFakeTimers();
    const history = pending();
    const t = setup();
    // What GlobalCallOverlay does on call:ended.
    t.manager.on("call:ended", () => t.manager.trackEndWork(history.promise));

    let done = false;
    const tearing = endCallsForAccountTeardown("me").then(() => {
      done = true;
    });
    await jest.advanceTimersByTimeAsync(END_SIGNALS_WAIT_MS - 1);

    // MUTATION: trackEndWork not joining the Set the teardown waits on — the
    // infra shut down under the outbox `call.end` row still being queued.
    expect(done).toBe(false);

    history.resolve();
    await tearing;
    expect(done).toBe(true);
  });

  it("gives up on it at END_SIGNALS_WAIT_MS, and a failed one is logged, not thrown", async () => {
    jest.useFakeTimers();
    const t = setup();
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    t.manager.trackEndWork(Promise.reject(new Error("history failed")));
    await jest.advanceTimersByTimeAsync(0);
    expect(warn).toHaveBeenCalledWith("call.end.work_failed", expect.anything());

    t.manager.trackEndWork(new Promise(() => undefined));
    const tearing = endCallsForAccountTeardown("me");
    await jest.advanceTimersByTimeAsync(END_SIGNALS_WAIT_MS);
    await tearing;

    expect(peekCallManager()).toBeNull();
  });
});

describe("a call seated while the teardown waits", () => {
  it("ends it with the teardown semantics instead of leaving it to cleanup()", async () => {
    const seat = pending();
    const t = setup({ group: true, spaceLeave: () => seat.promise });

    const tearing = endCallsForAccountTeardown("me");
    await new Promise(r => setImmediate(r));
    // An invite rings in during the wait.
    const ringing: Call = t.manager.createCallObject({
      callId: "c2",
      conversationId: "dm-2",
      callType: CallType.AUDIO,
      direction: CallDirection.INCOMING,
      callerId: "bob",
      calleeId: "me",
      isGroupCall: false,
    });
    ringing.state = CallState.RINGING;
    t.manager.setCurrentCall(ringing);
    seat.resolve();
    await tearing;

    // Ended like any ringing call at a teardown: this device says nothing, and
    // cleanup() never has to end it with ERROR (which would send call.end).
    // MUTATION: a single pass — the ring is left to cleanup().
    expect(t.ended).toHaveBeenCalledTimes(2);
    expect(t.ended).toHaveBeenLastCalledWith({ call: ringing, reason: CallEndReason.LOCAL_HANGUP });
    expect(t.invoke).not.toHaveBeenCalledWith("call.end", expect.anything(), expect.anything());
    expect(t.signaling.sendEnd).not.toHaveBeenCalled();
    expect(peekCallManager()).toBeNull();
  });

  it("also ends an IDLE call seated meanwhile", async () => {
    const seat = pending();
    const t = setup({ group: true, spaceLeave: () => seat.promise });

    const tearing = endCallsForAccountTeardown("me");
    await new Promise(r => setImmediate(r));
    const idle: Call = t.manager.createCallObject({
      callId: "c3",
      conversationId: "dm-3",
      callType: CallType.AUDIO,
      direction: CallDirection.OUTGOING,
      callerId: "me",
      calleeId: "bob",
      isGroupCall: false,
    });
    idle.state = CallState.IDLE;
    t.manager.setCurrentCall(idle);
    seat.resolve();
    await tearing;

    expect(t.ended).toHaveBeenLastCalledWith({ call: idle, reason: CallEndReason.LOCAL_HANGUP });
  });
});

describe("the passes of a teardown", () => {
  function reseatOnEveryEnd(t: ReturnType<typeof setup>) {
    let seated = 0;
    t.manager.on("call:ended", () => {
      // A runaway guard: the test must end even if the loop does not.
      if (seated >= 10) return;
      seated += 1;
      const next: Call = t.manager.createCallObject({
        callId: `again-${seated}`,
        conversationId: "dm-x",
        callType: CallType.AUDIO,
        direction: CallDirection.OUTGOING,
        callerId: "me",
        calleeId: "bob",
        isGroupCall: false,
      });
      next.state = CallState.CALLING;
      t.manager.setCurrentCall(next);
    });
  }

  it("stops ending re-seated calls after three passes", async () => {
    const t = setup({ state: CallState.CALLING });
    reseatOnEveryEnd(t);
    const cancelled = jest.fn();
    t.manager.on("call:ended", ({ reason }: { reason: CallEndReason }) => {
      if (reason === CallEndReason.CANCELLED) cancelled();
    });

    await endCallsForAccountTeardown("me");

    // The original call and two re-seated ones are ended by the passes; the
    // third re-seated call is left to cleanup(), which ends it with ERROR.
    // MUTATION: no pass limit — the loop ends every call that is re-seated.
    expect(cancelled).toHaveBeenCalledTimes(3);
    expect(peekCallManager()).toBeNull();
  });

  it("still waits for end work registered by a call seated and ended inside a wait", async () => {
    const seat = pending();
    const late = pending();
    const t = setup({ group: true, spaceLeave: () => seat.promise });

    let done = false;
    const tearing = endCallsForAccountTeardown("me").then(() => {
      done = true;
    });
    await new Promise(r => setImmediate(r));
    // A call seated and ended entirely inside the wait leaves its end work.
    t.manager.trackEndWork(late.promise);
    seat.resolve();
    await new Promise(r => setImmediate(r));

    // MUTATION: leaving the loop when no call is seated — the late work was
    // never waited for.
    expect(done).toBe(false);

    late.resolve();
    await tearing;
    expect(done).toBe(true);
  });
});

describe("end work that timed out once", () => {
  it("is not waited for a second time by the next teardown step", async () => {
    jest.useFakeTimers();
    const t = setup({ group: true, spaceLeave: () => new Promise(() => undefined) });

    const first = endLiveCallKeepManager("me");
    await jest.advanceTimersByTimeAsync(END_SIGNALS_WAIT_MS);
    await first;

    // The vanish then the erase: the second does not wait the same 5 s again.
    let done = false;
    const second = endCallsForAccountTeardown("me").then(() => {
      done = true;
    });
    await jest.advanceTimersByTimeAsync(0);

    // MUTATION: forgetting what timed out — a double 5 s behind the cover.
    expect(done).toBe(true);
    await second;
    expect(t.ended).toHaveBeenCalledTimes(1);
  });
});

describe("a stale teardown after a re-init", () => {
  it("does not reset the manager that replaced the one it ended", async () => {
    const seat = pending();
    const t = setup({ group: true, spaceLeave: () => seat.promise });

    const tearing = endCallsForAccountTeardown("me");
    await new Promise(r => setImmediate(r));
    // A re-init seats a NEW manager while the old one's end work is out.
    resetCallManager();
    const replacement = getCallManager({
      userId: "me",
      turnService: () => ({}) as never,
      rpc: () => ({ invoke: async () => ({}) }) as never,
      spaces: () => ({ rpc: { invoke: async () => ({}) } }) as never,
      hasInfra: () => true,
    } as never);
    const cleaned = jest.spyOn(replacement, "cleanup");
    const old = jest.spyOn(t.manager, "cleanup");
    seat.resolve();
    await tearing;

    // MUTATION: resetCallManager() unconditionally — the stale teardown
    // cleaned and dropped the new account's manager. Or a cleanup() of the old
    // one: the replacement already cleaned it, and a second run re-does the
    // process-level CallKeep cleanup under the replacement's live call.
    expect(peekCallManager()).toBe(replacement);
    expect(cleaned).not.toHaveBeenCalled();
    expect(old).not.toHaveBeenCalled();
  });
});

describe("what this device tells the other side", () => {
  it("sends no end frame for an incoming call that is still ringing", async () => {
    const t = setup({ state: CallState.RINGING, direction: CallDirection.INCOMING });

    await endCallsForAccountTeardown("me");

    // The account's other devices keep ringing: this device only leaves.
    // MUTATION: ending a ringing call like a connected one.
    expect(t.signaling.sendEnd).not.toHaveBeenCalled();
    expect(t.signaling.sendParticipantLeave).not.toHaveBeenCalled();
    expect(t.invoke).not.toHaveBeenCalledWith("call.end", expect.anything(), expect.anything());
    expect(t.ended).toHaveBeenCalledWith({ call: t.call, reason: CallEndReason.LOCAL_HANGUP });
  });

  it("cancels an outgoing call that is still calling, and says so", async () => {
    const t = setup({ state: CallState.CALLING });

    await endCallsForAccountTeardown("me");

    expect(t.ended).toHaveBeenCalledWith({ call: t.call, reason: CallEndReason.CANCELLED });
    expect(t.signaling.sendEnd).toHaveBeenCalledTimes(1);
  });

  it("hangs a connected 1:1 call up with an end frame", async () => {
    const t = setup();

    await endCallsForAccountTeardown("me");

    expect(t.ended).toHaveBeenCalledWith({ call: t.call, reason: CallEndReason.LOCAL_HANGUP });
    expect(t.signaling.sendEnd).toHaveBeenCalledTimes(1);
  });
});

describe("ending the call but keeping the manager", () => {
  it("ends the live call, waits for its end work and leaves the manager standing", async () => {
    const seat = pending();
    const t = setup({ group: true, spaceLeave: () => seat.promise });

    let done = false;
    const ending = endLiveCallKeepManager("me").then(() => {
      done = true;
    });
    await new Promise(r => setImmediate(r));
    expect(done).toBe(false);

    seat.resolve();
    await ending;

    // MUTATION: resetting the manager here — a vanish that is then refused
    // leaves the app unable to take a call.
    expect(t.ended).toHaveBeenCalledTimes(1);
    expect(t.leaveRoom).toHaveBeenCalledTimes(1);
    expect(t.manager.getCurrentCall()).toBeNull();
    expect(peekCallManager()).toBe(t.manager);
  });
});

describe("the manager itself", () => {
  it("does nothing when there is no manager", async () => {
    await expect(endCallsForAccountTeardown("me")).resolves.toBeUndefined();
    expect(peekCallManager()).toBeNull();
  });

  it("drops an idle manager without any call to end", async () => {
    const t = setup();
    (t.manager as CallManager).setCurrentCall(null as never);

    await endCallsForAccountTeardown("me");

    expect(t.ended).not.toHaveBeenCalled();
    expect(peekCallManager()).toBeNull();
  });

  it("resets the manager even when ending the call throws", async () => {
    const t = setup({ group: true });
    jest.spyOn(t.manager, "endForTeardown").mockRejectedValue(new Error("end failed"));

    await expect(endCallsForAccountTeardown("me")).rejects.toThrow("end failed");

    // MUTATION: the reset outside a finally — a throw left the manager (and its
    // listeners) standing for the next account.
    expect(peekCallManager()).toBeNull();
  });

  it("takes no account id: null only skips the mismatch log", async () => {
    const t = setup({ group: true });
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);

    await endCallsForAccountTeardown(null);

    expect(warn).not.toHaveBeenCalledWith("teardown.call_manager_user_mismatch", expect.anything());
    expect(t.ended).toHaveBeenCalledTimes(1);
    expect(peekCallManager()).toBeNull();
  });

  it("names a manager that belongs to another account, and still ends its call", async () => {
    const t = setup({ group: true });
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);

    await endCallsForAccountTeardown("someone-else");

    // MUTATION: skipping the call end on a mismatch — the call of whoever the
    // manager really belongs to outlived the teardown.
    expect(warn).toHaveBeenCalledWith(
      "teardown.call_manager_user_mismatch",
      expect.objectContaining({ tearingDown: "someone-else", manager: "me" }),
    );
    expect(t.ended).toHaveBeenCalledTimes(1);
    expect(peekCallManager()).toBeNull();
  });
});
