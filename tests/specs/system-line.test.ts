/**
 * Android: an AnChat call answered, placed or joined while a phone call is live connects only
 * once the system has put the phone call on hold — never with the phone call still holding the
 * microphone. Refused, it says so by name and nothing happens: an answered ring keeps ringing
 * (nothing is sent, the ring window runs on), a placed call is never made, a Space is not
 * started or joined. With no other call live nothing waits: the answer and the "Calling…" paint
 * happen in the same turn as before.
 *
 * Runs the REAL P2PCallHandler (on a fake manager, as the answer's liveness spec does), the
 * REAL CallManager and MeshCalls for a group ring, and the REAL GroupCallHandler; the system's
 * call is a recording fake whose word the spec settles.
 */
jest.mock(
  "@/calling/native/SystemCall",
  () => require("../helpers/fakeSystemCall").systemCallModule,
);
jest.mock("@/calling/managers/WebRTCManager", () => ({
  WebRTCManager: class {},
  ensureMediaPermissions: async () => true,
  ensureMicrophonePermission: async () => true,
  ensureCameraPermission: async () => true,
}));
jest.mock("@/calling/native/CallKeepService", () => {
  const keep = new Proxy({}, { get: () => () => undefined });
  return { getCallKeepService: () => keep };
});
jest.mock("@/calling/managers/CallSignaling", () => ({
  CallSignaling: class {},
  sendBestEffort: (_s: string, p?: Promise<void>) => p?.catch(() => undefined),
  logFrameFailure: () => undefined,
  ownMediaOf: () => undefined,
}));
jest.mock("@/calling/services/CallHistoryService", () => ({ deriveStatus: () => "COMPLETED" }));
jest.mock("@/infrastructure/turn", () => ({ TurnUnavailableError: class extends Error {} }));
jest.mock("@/shared/alert", () => ({ showAlert: jest.fn() }));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => ({}),
  tryGetLocalFirstInfra: () => null,
  subscribeInfraChange: () => () => undefined,
}));
jest.mock("@/state/stores/authStore", () => ({ authStore: { getState: () => ({}) } }));
jest.mock("@/calling/audio/CallAudioController", () => ({ CallAudioController: class {} }));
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
const mockStartSpace = jest.fn(async () => undefined);
const mockJoinSpace = jest.fn(async () => undefined);
jest.mock("@/core/use-cases/spaces", () => {
  const actual = jest.requireActual("@/core/use-cases/spaces");
  return {
    ...actual,
    startSpace: () => mockStartSpace(),
    joinSpace: () => mockJoinSpace(),
  };
});

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fakeSystemCall as system } from "../helpers/fakeSystemCall";
import { P2PCallHandler } from "@/calling/managers/handlers/P2PCallHandler";
import { GroupCallHandler } from "@/calling/managers/handlers/GroupCallHandler";
import { CallManager } from "@/calling/managers/CallManager";
import { OtherCallInTheWayError } from "@/calling/systemLine";
import { alertIfOtherCallInTheWay } from "@/calling/otherCallAlert";
import { showAlert } from "@/shared/alert";
import {
  CallDirection,
  CallEndReason,
  CallState,
  CallType,
  type Call,
} from "@/calling/types/CallTypes";

const ROOT = join(__dirname, "..", "..");
const tick = () => new Promise(r => setImmediate(r));

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});
beforeEach(() => {
  system.reset();
  jest.clearAllMocks();
});

/** A fake manager around the real P2PCallHandler, as call-answer-liveness.test.ts uses. */
function answering() {
  const call = {
    callId: "c1",
    conversationId: "dm-1",
    callerId: "peer",
    callType: CallType.AUDIO,
    state: CallState.RINGING,
  };
  let current: typeof call | null = call;
  const order: string[] = [];
  const manager = {
    getCurrentCall: () => current,
    clearRingTimeout: jest.fn(() => order.push("clearRingTimeout")),
    startRingTimeout: () => undefined,
    getTurnService: () => ({ ensureFresh: async () => ({ ok: true }) }),
    updateCallState: (s: CallState) => {
      order.push(`state:${s}`);
      call.state = s;
    },
    proveSignalingAlive: async () => true,
    claimAnswer: jest.fn(async () => false),
    getSignaling: () => ({ setPeer: () => undefined, sendReject: jest.fn(async () => undefined) }),
    getWebRTCManager: () => ({
      createPeerConnection: async () => undefined,
      setRemoteDescription: async () => undefined,
    }),
    emit: () => true,
    endCallInternal: jest.fn(async () => {
      current = null;
    }),
    getUserId: () => "me",
  };
  const handler = new P2PCallHandler(manager as never);
  return { handler, manager, call, order, end: () => (current = null) };
}

describe("answering a 1:1 ring", () => {
  it("with no other call live, reaches CONNECTING while the system's word is still on its way", async () => {
    const t = answering();
    await t.handler.acceptCall("c1");
    // MUTATION: the word awaited for every answer — the answer waits on the system.
    expect(t.call.state).toBe(CallState.CONNECTING);
    expect(system.told("c1")?.settled()).toBeNull();
    expect(system.named("begin").map(c => c.args[0])).toEqual(["answering"]);
  });

  it("with a phone call live, waits for the hold; held, it goes on", async () => {
    system.otherCallLive = true;
    const t = answering();
    const accepting = t.handler.acceptCall("c1");
    await tick();
    // MUTATION: not awaited — the call connects while the phone call keeps the microphone.
    expect(t.order).not.toContain(`state:${CallState.CONNECTING}`);
    system.told("c1")!.settle("owned");
    await accepting;
    expect(t.call.state).toBe(CallState.CONNECTING);
  });

  it("with a phone call live and not held, refuses by name and keeps ringing", async () => {
    system.otherCallLive = true;
    const t = answering();
    const accepting = t.handler.acceptCall("c1");
    await tick();
    system.told("c1")!.settle("blocked", "cannot_hold");
    await expect(accepting).rejects.toBeInstanceOf(OtherCallInTheWayError);
    await expect(accepting).rejects.toMatchObject({ code: "OTHER_CALL_IN_THE_WAY" });
    expect(t.call.state).toBe(CallState.RINGING);
    // Nothing sent, nothing ended, the ring window still armed.
    expect(t.manager.endCallInternal).not.toHaveBeenCalled();
    expect(t.manager.claimAnswer).not.toHaveBeenCalled();
    expect(t.manager.clearRingTimeout).not.toHaveBeenCalled();
    expect(system.ends.map(e => e.key)).toEqual(["c1"]);
  });

  it("a call ended while the hold was asked for stops quietly, never reaching CONNECTING", async () => {
    system.otherCallLive = true;
    const t = answering();
    const accepting = t.handler.acceptCall("c1");
    await tick();
    // The real order: the ring ends, and its end ends the system call, refusing the word.
    t.end();
    system.end("c1");
    // MUTATION: the refusal thrown on — "End your other call to answer." for a ring that is gone.
    await expect(accepting).resolves.toBeUndefined();
    expect(t.order).not.toContain(`state:${CallState.CONNECTING}`);
  });

  it("a call ended just as the hold was done never reaches CONNECTING", async () => {
    system.otherCallLive = true;
    const t = answering();
    const accepting = t.handler.acceptCall("c1");
    await tick();
    t.end();
    system.told("c1")!.settle("owned");
    await accepting;
    expect(t.order).not.toContain(`state:${CallState.CONNECTING}`);
  });

  it("a failure between the begin and CONNECTING ends the system's call too", async () => {
    const t = answering();
    t.manager.getTurnService = () => ({
      ensureFresh: async () => {
        throw new Error("turn down");
      },
    });
    await expect(t.handler.acceptCall("c1")).rejects.toThrow("turn down");
    // MUTATION: no catch around the stretch — the phone call stays held under a ringing call.
    expect(system.ends.map(e => e.key)).toEqual(["c1"]);
  });
});

/** A fake manager around the real P2PCallHandler's start. */
function placing() {
  const order: string[] = [];
  const manager = {
    isInCall: () => false,
    blocksUser: async () => false,
    blocksCallsOf: async () => false,
    unblockInFlight: async () => null,
    getUserId: () => "me",
    getDisplayName: () => "Me",
    getAvatarUrl: () => undefined,
    resolveUserProfile: async () => ({}),
    createCallObject: (o: Record<string, unknown>) => {
      order.push("create");
      return { ...o, state: CallState.IDLE } as unknown as Call;
    },
    setCurrentCall: jest.fn(() => order.push("setCurrentCall")),
    updateCallState: (s: CallState) => order.push(`state:${s}`),
    getCurrentCall: () => null,
    // The background setup stops at its first step.
    getTurnService: () => ({ ensureFresh: () => new Promise(() => undefined) }),
    getSignaling: () => null,
    emit: () => true,
  };
  return { handler: new P2PCallHandler(manager as never), manager, order };
}

describe("placing a 1:1 call", () => {
  it("with no other call live, paints Calling… without waiting for the system", async () => {
    const t = placing();
    const call = await t.handler.initiateCall("dm-1", "bob", CallType.AUDIO);
    expect(t.order).toEqual(["create", "setCurrentCall", `state:${CallState.CALLING}`]);
    expect(system.told(call.callId)?.settled()).toBeNull();
    expect(system.named("begin").map(c => c.args[0])).toEqual(["dialing"]);
  });

  it("with a phone call live and not held, refuses before any call exists", async () => {
    system.otherCallLive = true;
    const t = placing();
    const placed = t.handler.initiateCall("dm-1", "bob", CallType.AUDIO);
    await tick();
    expect(t.order).toEqual([]);
    const key = system.named("begin")[0].key!;
    system.told(key)!.settle("blocked", "not_permitted");
    // MUTATION: the call goes on — "Calling…" with the phone call holding the microphone.
    await expect(placed).rejects.toMatchObject({ code: "OTHER_CALL_IN_THE_WAY" });
    expect(t.order).toEqual([]);
    expect(t.manager.setCurrentCall).not.toHaveBeenCalled();
  });

  it("a ring seated while the hold was asked for keeps the screen: the start gives way, unsaid", async () => {
    system.otherCallLive = true;
    const t = placing();
    let ringing = false;
    t.manager.isInCall = () => ringing;
    const placed = t.handler.initiateCall("dm-1", "bob", CallType.AUDIO);
    await tick();
    // A ring arrives and is seated meanwhile.
    ringing = true;
    const key = system.named("begin")[0].key!;
    system.told(key)!.settle("owned");
    // MUTATION: not asked again — the placed call overwrites the ringing one.
    await expect(placed).rejects.toMatchObject({ code: "CALL_START_OVERTAKEN" });
    expect(t.manager.setCurrentCall).not.toHaveBeenCalled();
    expect(system.ends.map(e => e.key)).toEqual([key]);
  });

  it("with a phone call live and held, paints once the hold is done", async () => {
    system.otherCallLive = true;
    const t = placing();
    const placed = t.handler.initiateCall("dm-1", "bob", CallType.VIDEO);
    await tick();
    expect(t.order).toEqual([]);
    system.told(system.named("begin")[0].key!)!.settle("owned");
    await placed;
    expect(t.order).toEqual(["create", "setCurrentCall", `state:${CallState.CALLING}`]);
    expect(system.named("begin")[0].args[1]).toEqual({ video: true, speaker: true });
  });
});

describe("answering a group ring", () => {
  function ringing() {
    const manager = new CallManager({
      userId: "me",
      turnService: () => ({}) as never,
      rpc: () => ({ invoke: async () => ({}) }) as never,
      hasInfra: () => false,
    } as never);
    (manager as unknown as { signaling: unknown }).signaling = {
      hasCallContext: () => true,
      clearPeer: () => undefined,
    };
    const call = manager.createCallObject({
      callId: "g1",
      conversationId: "grp-1",
      callType: CallType.AUDIO,
      direction: CallDirection.INCOMING,
      callerId: "bob",
      calleeId: "me",
      isGroupCall: false,
    });
    call.mesh = { ringId: "seat-1", originCallId: "o1" } as never;
    call.state = CallState.RINGING;
    manager.setCurrentCall(call);
    const ended = jest.fn();
    manager.on("call:ended", ended);
    return { manager, call, ended };
  }

  it("ended while the hold was asked for: over quietly, not said", async () => {
    system.otherCallLive = true;
    const t = ringing();
    const accepting = t.manager.acceptCall("g1");
    await tick();
    // The caller's end: the real end path ends the system call, which refuses the word.
    await t.manager.endCallInternal(CallEndReason.REMOTE_HANGUP);
    // MUTATION: acceptMesh rethrowing before it reads the call is over — said for a gone ring.
    await expect(accepting).resolves.toBeUndefined();
    expect(t.ended).toHaveBeenCalledTimes(1);
  });

  it("refused for another call: still ringing, not ended, said by name", async () => {
    system.otherCallLive = true;
    const t = ringing();
    const accepting = t.manager.acceptCall("g1");
    await tick();
    // The group ring is told under its native id: the 1:1's it grew from.
    expect(system.named("begin")[0].key).toBe("o1");
    system.told("o1")!.settle("blocked", "cannot_hold");
    // MUTATION: acceptMesh's generic branch — the ring ended as an error, the caller told.
    await expect(accepting).rejects.toMatchObject({ code: "OTHER_CALL_IN_THE_WAY" });
    expect(t.call.state).toBe(CallState.RINGING);
    expect(t.ended).not.toHaveBeenCalled();
    expect(t.manager.getCurrentCall()).toBe(t.call);
  });
});

describe("a 1:1 ring answered through the real CallManager", () => {
  function seated() {
    const manager = new CallManager({
      userId: "me",
      // The media setup after CONNECTING waits here: what follows it is not this spec's.
      turnService: () =>
        ({
          ensureFresh: async () => ({ ok: true }),
          getWebRTCConfig: () => new Promise(() => undefined),
        }) as never,
      rpc: () => ({ invoke: async () => ({}) }) as never,
      hasInfra: () => false,
    } as never);
    (manager as unknown as { signaling: unknown }).signaling = {
      hasCallContext: () => true,
      clearPeer: () => undefined,
      setPeer: () => undefined,
      sendEnd: async () => undefined,
      sendReject: jest.fn(async () => undefined),
    };
    const call = manager.createCallObject({
      callId: "p1",
      conversationId: "dm-1",
      callType: CallType.AUDIO,
      direction: CallDirection.INCOMING,
      callerId: "bob",
      calleeId: "me",
      isGroupCall: false,
    });
    call.state = CallState.RINGING;
    manager.setCurrentCall(call);
    const states: CallState[] = [];
    manager.on("call:state_changed", ({ call: c }: { call: Call }) => states.push(c.state));
    const ended = jest.fn();
    manager.on("call:ended", ended);
    return { manager, call, states, ended };
  }

  it("refused, then answered again once the other call is gone", async () => {
    system.otherCallLive = true;
    const t = seated();
    const first = t.manager.acceptCall("p1");
    await tick();
    system.told("p1")!.settle("blocked", "cannot_hold");
    const refusal = await first.catch((e: unknown) => e);
    expect(refusal).toMatchObject({ code: "OTHER_CALL_IN_THE_WAY" });
    expect(t.call.state).toBe(CallState.RINGING);
    expect(t.ended).not.toHaveBeenCalled();

    // The phone call ended; Accept again.
    system.otherCallLive = false;
    const second = t.manager.acceptCall("p1");
    await tick();
    // MUTATION: the refused telling handed back — the second Accept waits on a dead word.
    expect(system.named("begin")).toHaveLength(2);
    void second.catch(() => undefined);
    await tick();
    expect(t.states).toContain(CallState.CONNECTING);
    // Its timers go with it.
    await t.manager.endCallInternal(CallEndReason.LOCAL_HANGUP);
  });
});

describe("a Space", () => {
  function spaceManager() {
    let current: Call | null = null;
    const errors: unknown[] = [];
    const manager = {
      isInCall: () => false,
      getSignaling: () => ({ selfDeviceId: async () => "d1", setGroupCall: () => undefined }),
      getUserId: () => "me",
      getDisplayName: () => "Me",
      getAvatarUrl: () => undefined,
      resolveUserProfile: async () => ({}),
      createCallObject: (o: Record<string, unknown>) => ({ ...o, state: CallState.IDLE }) as never,
      setCurrentCall: (c: Call | null) => (current = c),
      getCurrentCall: () => current,
      updateCallState: (s: CallState) => {
        if (current) current.state = s;
      },
      isLive: (c: Call) => current === c && c.state !== CallState.ENDED,
      getTurnService: () => ({ ensureFresh: async () => ({ ok: true }) }),
      getSpaceDeps: () => ({}),
      emit: (event: string, p: { error: unknown }) => {
        if (event === "call:error") errors.push(p.error);
        return true;
      },
      endCallInternal: jest.fn(async () => {
        if (current) current.state = CallState.ENDED;
        current = null;
      }),
    };
    return { handler: new GroupCallHandler(manager as never), manager, errors };
  }

  it("started with a phone call live and not held: said by name, ended, never started", async () => {
    system.otherCallLive = true;
    const t = spaceManager();
    const call = await t.handler.initiateGroupCall("grp-1");
    expect(system.named("begin")[0].args[0]).toBe("joining");
    await tick();
    system.told(call.callId)!.settle("blocked", "cannot_hold");
    await tick();
    await tick();
    // MUTATION: not awaited — the Space starts with the phone call holding the microphone.
    expect(mockStartSpace).not.toHaveBeenCalled();
    expect(t.errors).toHaveLength(1);
    expect(t.errors[0]).toMatchObject({ code: "OTHER_CALL_IN_THE_WAY" });
    expect(t.manager.endCallInternal).toHaveBeenCalled();
  });

  it("joined with a phone call live and not held: the seat is never taken", async () => {
    system.otherCallLive = true;
    const t = spaceManager();
    const joining = t.handler.joinGroupCallById("sp-1", "grp-1", "host");
    await tick();
    await tick();
    system.told("sp-1")!.settle("blocked", "cannot_hold");
    await joining;
    expect(mockJoinSpace).not.toHaveBeenCalled();
    expect(t.errors[0]).toMatchObject({ code: "OTHER_CALL_IN_THE_WAY" });
  });

  it("with no other call live, nothing waits before the server is asked", async () => {
    const t = spaceManager();
    await t.handler.initiateGroupCall("grp-1");
    await tick();
    await tick();
    expect(mockStartSpace).toHaveBeenCalled();
  });
});

describe("the refusal said to the user", () => {
  it("once per refusal, though the banner's Answer and the in-app Accept both hear it", () => {
    const refusal = new OtherCallInTheWayError("answering", "cannot_hold");
    expect(alertIfOtherCallInTheWay(refusal)).toBe(true);
    expect(alertIfOtherCallInTheWay(refusal)).toBe(true);
    // MUTATION: said at each catch site — the alert twice, one behind the other.
    expect(showAlert).toHaveBeenCalledTimes(1);
    expect(showAlert).toHaveBeenCalledWith("End your other call to answer.");
    // A later Accept refused again is a new refusal, said again.
    alertIfOtherCallInTheWay(new OtherCallInTheWayError("answering", "cannot_hold"));
    expect(showAlert).toHaveBeenCalledTimes(2);
    expect(alertIfOtherCallInTheWay(new Error("other"))).toBe(false);
    expect(showAlert).toHaveBeenCalledTimes(2);
  });

  it("both accept catch sites of the overlay go through it", () => {
    const overlay = readFileSync(
      join(ROOT, "src/calling/components/GlobalCallOverlay.tsx"),
      "utf8",
    );
    expect(overlay).toMatch(/if \(alertIfOtherCallInTheWay\(error\)\) return;/);
    expect(overlay.match(/alertIfCallingUnavailable\(error\);/g)).toHaveLength(2);
  });
});

describe("the one caller of begin", () => {
  it("is systemLine.ts", () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.tsx?$/.test(name)) files.push(p);
      }
    };
    walk(join(ROOT, "src"));
    // The implementations themselves (SystemCall.android/.ios) are not callers.
    const callers = files
      .filter(f => !/\/native\/SystemCall\.[a-z.]*ts$/.test(f))
      .filter(f => {
        const src = readFileSync(f, "utf8");
        return /getSystemCall/.test(src) && /\.begin\(/.test(src);
      });
    const rel = callers.map(f => f.slice(ROOT.length + 1)).sort();
    // MUTATION: a call site telling the system itself — the wait and the refusal by name skipped.
    expect(rel).toEqual(["src/calling/systemLine.ts"]);
  });
});
