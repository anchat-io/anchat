/**
 * Starting a 1:1 call, as seen on phones:
 *
 *  - Single flight (the Seeker: one tap sequence, `IDLE -> CALLING` twice 0.3 s
 *    apart). Each start awaited its block checks and profile reads before either
 *    painted the call, so both passed "not in a call". `CallManager.initiateCall`
 *    now holds the start being placed: the same person's second start is that
 *    start, anyone else's is refused `CALL_START_IN_PROGRESS`; while a call is
 *    live, the same person's start is that call, anyone else's is refused
 *    `CALL_ALREADY_ACTIVE`. MUTATION: no single flight (call the handler
 *    straight) — the second tap places a second call.
 *  - A ring every device refused for the ring budget ends `RING_LIMITED`, not
 *    ERROR (`endReasonOfSetupFailure`), and is said with its wait
 *    (`alertRingLimited`, CALL-006). MUTATION: ERROR — the limit reads as a failure.
 *  - Every not-started alert says it was raised, and when seen (its OK), so a
 *    refusal the phone never showed (the XR) is a fact in the next log.
 */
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
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => {
    throw new Error("not read here");
  },
}));
jest.mock("@/state/stores/authStore", () => ({ authStore: { getState: () => ({}) } }));
jest.mock("@/calling/audio/CallAudioController", () => ({ CallAudioController: class {} }));
jest.mock("@/calling/services/CallHistoryService", () => ({ deriveStatus: () => "COMPLETED" }));
jest.mock("@/infrastructure/turn", () => ({ TurnUnavailableError: class extends Error {} }));

import { showAlert } from "@/shared/alert";
import { addInBackground } from "@/calling/mesh/addPicker";
import { CallManager } from "@/calling/managers/CallManager";
import { endReasonOfSetupFailure } from "@/calling/managers/handlers/P2PCallHandler";
import { alertCallNotStarted, alertRingLimited } from "@/calling/callNotStartedAlert";
import {
  CallDirection,
  CallEndReason,
  CallState,
  CallType,
  type Call,
} from "@/calling/types/CallTypes";
import { logger } from "@/infrastructure/logger";

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
});

function manager() {
  const m = new CallManager({
    userId: "alice",
    turnService: () => ({}) as never,
    rpc: () => ({}) as never,
    hasInfra: () => true,
  } as never);
  const started: string[] = [];
  let release: (call: Call) => void = () => undefined;
  // The handler's start, held open the way its block checks and profile reads hold it.
  (m as unknown as { p2pHandler: { initiateCall: unknown } }).p2pHandler.initiateCall = (
    _conversationId: string,
    calleeId: string,
  ) => {
    started.push(calleeId);
    return new Promise<Call>(resolve => {
      release = resolve;
    });
  };
  return { m, started, release: (call: Call) => release(call) };
}

const callWith = (calleeId: string, state = CallState.CALLING): Call =>
  ({
    callId: `call-${calleeId}`,
    calleeId,
    callerId: "alice",
    direction: CallDirection.OUTGOING,
    isGroupCall: false,
    state,
  }) as unknown as Call;

const refusal = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: { code?: string }) => e.code,
  );

describe("one call per tap sequence (single flight)", () => {
  it("a second start for the same person while the first is placed is the first", async () => {
    const { m, started, release } = manager();
    const first = m.initiateCall("dm", "bob", CallType.AUDIO);
    const second = m.initiateCall("dm", "bob", CallType.AUDIO);
    const call = callWith("bob");
    release(call);
    expect(await first).toBe(call);
    expect(await second).toBe(call);
    expect(started).toEqual(["bob"]);
  });

  it("a start for someone else while one is placed is refused by name", async () => {
    const { m, started, release } = manager();
    const first = m.initiateCall("dm", "bob", CallType.AUDIO);
    expect(await refusal(m.initiateCall("dm2", "carol", CallType.AUDIO))).toBe(
      "CALL_START_IN_PROGRESS",
    );
    release(callWith("bob"));
    await first;
    expect(started).toEqual(["bob"]);
  });

  it("while a call is live: the same person's start is that call, anyone else's is refused", async () => {
    const { m, started } = manager();
    const live = callWith("bob", CallState.CONNECTED);
    m.setCurrentCall(live);
    expect(await m.initiateCall("dm", "bob", CallType.VIDEO)).toBe(live);
    expect(await refusal(m.initiateCall("dm2", "carol", CallType.AUDIO))).toBe(
      "CALL_ALREADY_ACTIVE",
    );
    expect(started).toEqual([]);
  });

  it("a start that was refused leaves no hold: the next start is placed", async () => {
    const m = new CallManager({
      userId: "alice",
      turnService: () => ({}) as never,
      rpc: () => ({}) as never,
      hasInfra: () => true,
    } as never);
    let n = 0;
    (m as unknown as { p2pHandler: { initiateCall: unknown } }).p2pHandler.initiateCall =
      async () => {
        n += 1;
        if (n === 1) throw Object.assign(new Error("blocked"), { code: "CALLS_BLOCKED_BY_CALLER" });
        return callWith("bob");
      };
    expect(await refusal(m.initiateCall("dm", "bob", CallType.AUDIO))).toBe(
      "CALLS_BLOCKED_BY_CALLER",
    );
    expect((await m.initiateCall("dm", "bob", CallType.AUDIO)).callId).toBe("call-bob");
  });
});

describe("one add at a time (single flight)", () => {
  /** A live call whose add (the veto round, the seats, the rings) is held open. */
  function adding() {
    const { m } = manager();
    m.setCurrentCall(callWith("bob", CallState.CONNECTED));
    let release: () => void = () => undefined;
    const add = jest.fn(
      (_call: Call, invitees: readonly string[]) =>
        new Promise<{ callId: string; rung: string[] }>(resolve => {
          release = () => resolve({ callId: "g1", rung: [...invitees] });
        }),
    );
    (m as unknown as { mesh: unknown }).mesh = { addBlocked: () => null, add };
    // Each person's local profile, as this phone's rows hold it.
    (m as unknown as { resolveUserProfile: unknown }).resolveUserProfile = async (u: string) => ({
      displayName: u.toUpperCase(),
    });
    // The add's progress as it changes: running, or not (a profile read says running again).
    const progress: boolean[] = [];
    m.on("call:add_progress", ({ running }: { running: boolean }) => {
      if (progress[progress.length - 1] !== running) progress.push(running);
    });
    return { m, add, progress, release: () => release() };
  }

  it("a second Add while one runs makes no second create", async () => {
    const t = adding();
    const first = t.m.addToCall(["carol"]);
    const second = t.m.addToCall(["carol"]);
    // MUTATION: no single flight — the second Add escalates the call again.
    expect(t.add).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
    expect(t.m.isAdding()).toBe(true);
    t.release();
    expect(await first).toEqual({ callId: "g1", rung: ["carol"] });
    expect(t.m.isAdding()).toBe(false);
    expect(t.progress).toEqual([true, false]);
  });

  it("a failed add says it is over: in progress, then not", async () => {
    const t = adding();
    (t.m as unknown as { mesh: { add: unknown } }).mesh.add = jest.fn(async () => {
      throw new Error("veto refused");
    });
    await expect(t.m.addToCall(["carol"])).rejects.toThrow("veto refused");
    // MUTATION: the progress left on after a failure — Add stays off, the line stays up.
    expect(t.progress).toEqual([true, false]);
    expect(t.m.isAdding()).toBe(false);
  });

  it("the running add carries its people's profiles as they are read", async () => {
    const t = adding();
    const first = t.m.addToCall(["carol"]);
    expect(t.m.pendingAdd()).toEqual([{ userId: "carol" }]);
    await Promise.resolve();
    await Promise.resolve();
    expect(t.m.pendingAdd()).toEqual([{ userId: "carol", displayName: "CAROL" }]);
    t.release();
    await first;
    expect(t.m.pendingAdd()).toBeNull();
  });

  it("the call ending mid-add clears the pending add and raises no add alert", async () => {
    const t = adding();
    let fail: (err: Error) => void = () => undefined;
    t.add.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    );
    const notify = jest.fn();
    const failed = jest.fn();
    const running = addInBackground({
      invitees: ["carol"],
      add: ids => t.m.addToCall(ids),
      nameOf: id => id,
      close: () => undefined,
      notify,
      failed,
    });
    expect(t.m.pendingAdd()).not.toBeNull();
    // The call ends (a hang-up here or there): the add is over with it, at once.
    await t.m.endCallInternal(CallEndReason.REMOTE_HANGUP, { fromServer: true });
    // MUTATION: left running — an "Adding…" tile outlives the call.
    expect(t.m.pendingAdd()).toBeNull();
    expect(t.progress).toEqual([true, false]);
    // The add's own steps then fail on the call that is gone.
    fail(new Error("[MeshCalls] the call ended during the add"));
    await running;
    // MUTATION: the failure said as the add's — "Couldn't add" after the call is over.
    expect(notify).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
  });

  it("an Add of other people while one runs is refused; after it, the next goes", async () => {
    const t = adding();
    const first = t.m.addToCall(["carol"]);
    expect(await refusal(t.m.addToCall(["dave"]))).toBe("GROUP_CALL_CANNOT_TAKE");
    t.release();
    await first;
    void t.m.addToCall(["dave"]);
    expect(t.add).toHaveBeenCalledTimes(2);
  });
});

describe("the ring budget, said and named", () => {
  it("ends RING_LIMITED; the callee's no stays DECLINED; anything else ERROR", () => {
    expect(endReasonOfSetupFailure("RING_BUDGET_SPENT")).toBe(CallEndReason.RING_LIMITED);
    expect(endReasonOfSetupFailure("CALL_DECLINED_BY_RECIPIENT")).toBe(CallEndReason.DECLINED);
    expect(endReasonOfSetupFailure("NO_DEVICE_RUNG")).toBe(CallEndReason.ERROR);
  });

  it("is told with the wait the server named, and only for that refusal", () => {
    const alert = showAlert as jest.Mock;
    alert.mockClear();
    expect(alertRingLimited({ code: "RING_BUDGET_SPENT", retryAfterSeconds: 610 })).toBe(true);
    expect(alert.mock.calls[0][0]).toBe("Can't call right now");
    expect(alert.mock.calls[0][1]).toBe(
      "Too many calls to this person. Try again in 11 minutes. (CALL-006)",
    );
    expect(alertRingLimited({ code: "RING_BUDGET_SPENT", retryAfterSeconds: null })).toBe(true);
    expect(alert.mock.calls[1][1]).toMatch(/Try again in a few minutes/);
    expect(alertRingLimited({ code: "NO_DEVICE_RUNG" })).toBe(false);
    expect(alert).toHaveBeenCalledTimes(2);
  });
});

describe("what a refused start says", () => {
  const said = (e: unknown) => {
    const alert = showAlert as jest.Mock;
    alert.mockClear();
    alertCallNotStarted(e);
    const [title, body] = alert.mock.calls[0];
    return `${title}: ${body}`;
  };

  it("names the single flight's refusals and a call back with no conversation", () => {
    expect(said({ code: "CALL_ALREADY_ACTIVE" })).toMatch(/already in a call/);
    expect(said({ code: "CALL_START_IN_PROGRESS" })).toMatch(/Another call is being placed/);
    expect(said({ code: "NO_DIRECT_CONVERSATION" })).toMatch(/only people you have a chat with/);
  });

  it("says it was raised, and that it was seen when its button is pressed", () => {
    const info = jest.spyOn(logger, "info");
    const alert = showAlert as jest.Mock;
    alert.mockClear();
    alertCallNotStarted({ code: "CALLS_BLOCKED_BY_CALLER" });
    expect(info).toHaveBeenCalledWith("call.not_started_alert", {
      code: "CALLS_BLOCKED_BY_CALLER",
    });
    expect(info).not.toHaveBeenCalledWith("call.not_started_alert_seen", expect.anything());
    const buttons = alert.mock.calls[0][2] as Array<{ onPress: () => void }>;
    buttons[0].onPress();
    expect(info).toHaveBeenCalledWith("call.not_started_alert_seen", {
      code: "CALLS_BLOCKED_BY_CALLER",
    });
    info.mockRestore();
  });
});
