/**
 * Ending a call ends it here, now — whatever the network is doing.
 *
 * "During a reconnect the call sometimes sticks and only killing the app
 * clears it." Three causes, each pinned below:
 *
 *  1. Teardown AWAITED its end signals before telling the screen, CallKit and
 *     the audio session. They ride the signaling socket, and the moment a call
 *     is ended is most often the moment that socket is dead — so the hang-up
 *     waited out an RPC timeout, and the button did nothing.
 *  2. Work that outlived the hang-up (a camera acquire, an invite send) emitted
 *     for the ended call afterwards, and those emits seat a call on screen.
 *  3. Capture that finished after the end was adopted by a manager already
 *     cleaned up: the camera or microphone stayed on with nothing to free it.
 *
 * Runs the REAL CallManager and WebRTCManager; only native bridges and the
 * composition root are fakes, because this suite runs under Node.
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
const mockReportCallEnded = jest.fn();
jest.mock("@/calling/native/CallKeepService", () => {
  const noop = () => undefined;
  const keep = new Proxy(
    {},
    { get: (_t, name) => (name === "reportCallEnded" ? mockReportCallEnded : noop) },
  );
  return { getCallKeepService: () => keep };
});
jest.mock(
  "@/calling/native/SystemCall",
  () => require("../helpers/fakeSystemCall").systemCallModule,
);
jest.mock("expo-audio", () => ({
  getRecordingPermissionsAsync: async () => ({ status: "granted" }),
  requestRecordingPermissionsAsync: async () => ({ status: "granted" }),
}));
jest.mock("expo-image-picker", () => ({
  getCameraPermissionsAsync: async () => ({ status: "granted" }),
  requestCameraPermissionsAsync: async () => ({ status: "granted" }),
}));
// The SFU socket's user JWT (SFUClient.sfuJwt), scripted per test.
// A session naming the account in the call ("me"): the SFU takes the
// participant's identity from its account_id.
const mockMeJwt = `h.${Buffer.from(JSON.stringify({ custom: { account_id: "me" } })).toString("base64url")}.s`;
const mockTokenSource = jest.fn(async (): Promise<string | null> => mockMeJwt);
jest.mock("@/auth/getAuthToken", () => ({ getAuthToken: () => mockTokenSource() }));
jest.mock("react-native-webrtc", () => ({
  MediaStream: class {},
  RTCPeerConnection: class {},
  RTCSessionDescription: class {},
  RTCIceCandidate: class {},
  mediaDevices: { getUserMedia: jest.fn() },
}));

import { mediaDevices } from "react-native-webrtc";
import { fakeSystemCall as system } from "../helpers/fakeSystemCall";
import { CallManager } from "@/calling/managers/CallManager";
import { WebRTCManager } from "@/calling/managers/WebRTCManager";
import { SFUClient } from "@/calling/managers/SFUClient";
import { CallMediaAfterEndError } from "@/calling/media/releaseLocalStream";
import {
  CallDirection,
  CallEndReason,
  CallState,
  CallType,
  type Call,
} from "@/calling/types/CallTypes";

const getUserMedia = mediaDevices.getUserMedia as unknown as jest.Mock;

/** A stream whose release is observable. */
function fakeStream(kinds: string[] = ["video"]) {
  const tracks = kinds.map(kind => ({ kind, readyState: "live", stop: jest.fn() }));
  return {
    released: jest.fn(),
    getTracks: () => tracks,
    getVideoTracks: () => tracks.filter(t => t.kind === "video"),
    getAudioTracks: () => tracks.filter(t => t.kind === "audio"),
    release(this: { released: jest.Mock }) {
      this.released();
    },
    tracks,
  };
}

/** A promise settled from outside — a send that is still on the wire. */
function pending<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeSignaling(sendEnd: () => Promise<void>) {
  return {
    hasCallContext: () => true,
    sendEnd: jest.fn(sendEnd),
    sendGroupCallEnded: jest.fn(async () => undefined),
    sendParticipantLeave: jest.fn(async () => undefined),
    clearPeer: jest.fn(),
  };
}

function setup(sendEnd: () => Promise<void> = async () => undefined) {
  const manager = new CallManager({
    userId: "me",
    turnService: () => ({}) as never,
    rpc: () => ({ invoke: async () => ({}) }) as never,
    hasInfra: () => false,
  } as never);
  const signaling = fakeSignaling(sendEnd);
  (manager as unknown as { signaling: unknown }).signaling = signaling;
  const call: Call = manager.createCallObject({
    callId: "c1",
    conversationId: "dm-1",
    callType: CallType.VIDEO,
    direction: CallDirection.OUTGOING,
    callerId: "me",
    calleeId: "bob",
    isGroupCall: false,
  });
  call.state = CallState.CONNECTED;
  call.connectedAt = Date.now();
  manager.setCurrentCall(call);
  const ended = jest.fn();
  manager.on("call:ended", ended);
  return { manager, signaling, call, ended };
}

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  jest.useRealTimers();
  getUserMedia.mockReset();
});

describe("hanging up with the signaling socket dead", () => {
  it("ends the call at once, not after the end signal gets out", async () => {
    const wire = pending();
    const { manager, signaling, call, ended } = setup(() => wire.promise);

    await manager.endCallInternal(CallEndReason.LOCAL_HANGUP);

    // The end frame is still on the wire, and the call is over anyway.
    expect(signaling.sendEnd).toHaveBeenCalledTimes(1);
    expect(ended).toHaveBeenCalledWith({ call, reason: CallEndReason.LOCAL_HANGUP });
    expect(manager.getCurrentCall()).toBeNull();
    expect(call.state).toBe(CallState.ENDED);
    wire.resolve();
  });

  it("ends the call told to the system at once too, not after the end signal", async () => {
    // Android: a phone call held under the call is not kept waiting on a dead socket.
    system.reset();
    const wire = pending();
    const { manager } = setup(() => wire.promise);
    system.begin("c1", "dialing", { video: true, speaker: true });

    await manager.endCallInternal(CallEndReason.LOCAL_HANGUP);

    // MUTATION: the system's end after the end signals — the phone call stays held meanwhile.
    expect(system.ends.map(e => e.key)).toEqual(["c1"]);
    wire.resolve();
  });

  it("keeps the call's sessions until the end frame is out, then drops them", async () => {
    const wire = pending();
    const { manager, signaling } = setup(() => wire.promise);

    await manager.endCallInternal(CallEndReason.LOCAL_HANGUP);
    // Dropped now, the frame being sealed would lose the session it rides on.
    expect(signaling.clearPeer).not.toHaveBeenCalled();

    wire.resolve();
    await new Promise(r => setImmediate(r));
    expect(signaling.clearPeer).toHaveBeenCalledWith("c1");
  });

  it("leaves the sessions alone if the same call is live again by then", async () => {
    // A group call rejoined under the same id has set its state afresh.
    const wire = pending();
    const { manager, signaling, call } = setup(() => wire.promise);

    await manager.endCallInternal(CallEndReason.LOCAL_HANGUP);
    const rejoined = { ...call, state: CallState.CONNECTING } as Call;
    manager.setCurrentCall(rejoined);
    wire.resolve();
    await new Promise(r => setImmediate(r));

    expect(signaling.clearPeer).not.toHaveBeenCalled();
  });

  it("drops the sessions after the wait even if the frame never gets out", async () => {
    jest.useFakeTimers();
    const { manager, signaling } = setup(() => new Promise<void>(() => undefined));

    await manager.endCallInternal(CallEndReason.LOCAL_HANGUP);
    await jest.advanceTimersByTimeAsync(4_999);
    expect(signaling.clearPeer).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1);
    expect(signaling.clearPeer).toHaveBeenCalledWith("c1");
  });
});

describe("an ended call is never put back on screen", () => {
  it("drops a state emit for a call that has ended", async () => {
    const { manager, call } = setup();
    const seated = jest.fn();
    manager.on("call:state_changed", seated);
    manager.on("call:started", seated);

    manager.emit("call:state_changed", { call, previousState: CallState.CONNECTING });
    expect(seated).toHaveBeenCalledTimes(1);

    await manager.endCallInternal(CallEndReason.LOCAL_HANGUP);
    manager.emit("call:state_changed", { call, previousState: CallState.CONNECTED });
    manager.emit("call:started", call);
    expect(seated).toHaveBeenCalledTimes(1);
  });

  it("does not turn the camera on for a call that ended while it was acquired", async () => {
    const { manager, call } = setup();
    // A voice call being upgraded: the camera is what is being turned on.
    call.isLocalVideoEnabled = false;
    const camera = pending<unknown>();
    const webrtc = {
      addVideoTrack: jest.fn(() => camera.promise),
      cleanup: jest.fn(),
    };
    manager.setWebRTCManager(webrtc as never);
    const seated = jest.fn();
    manager.on("call:state_changed", seated);
    manager.on("call:local_stream", seated);
    const errors = jest.fn();
    manager.on("call:error", errors);

    const enabling = manager.enableVideo();
    await manager.endCallInternal(CallEndReason.LOCAL_HANGUP);
    camera.reject(new CallMediaAfterEndError());
    await enabling;

    expect(seated).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
    expect(call.isLocalVideoEnabled).toBe(false);
  });
});

describe("a camera that arrives after the end", () => {
  it("is not reported as turned on", async () => {
    // The manager released it (see below); the call must not claim it.
    const { manager, call } = setup();
    call.isLocalVideoEnabled = false;
    const camera = pending<unknown>();
    manager.setWebRTCManager({ addVideoTrack: () => camera.promise, cleanup: jest.fn() } as never);
    const seated = jest.fn();
    manager.on("call:local_stream", seated);

    const enabling = manager.enableVideo();
    await manager.endCallInternal(CallEndReason.LOCAL_HANGUP);
    camera.resolve(fakeStream());
    await enabling;

    expect(seated).not.toHaveBeenCalled();
    expect(call.isLocalVideoEnabled).toBe(false);
  });
});

describe("capture that outlives the call", () => {
  it("releases a camera that arrives after cleanup, instead of keeping it", async () => {
    const webrtc = new WebRTCManager({ iceServers: [] } as never, "c1");
    const camera = pending<ReturnType<typeof fakeStream>>();
    getUserMedia.mockReturnValue(camera.promise);

    const adding = webrtc.addVideoTrack();
    await new Promise(r => setImmediate(r));
    webrtc.cleanup();
    const late = fakeStream(["video"]);
    camera.resolve(late);

    await expect(adding).rejects.toBeInstanceOf(CallMediaAfterEndError);
    expect(late.released).toHaveBeenCalled();
    expect(late.tracks[0].stop).toHaveBeenCalled();
  });

  it("reports no error for a group join the leave itself interrupted", async () => {
    // Leaving closes the SFU socket the join waits on; its "closed before
    // welcome" is the leave, not a failure, and an "error" here surfaced as
    // "Couldn't connect" on whichever call was current by then.
    const sfu = new SFUClient("me", {} as never, "https://sfu.test");
    const welcome = pending<void>();
    const internals = sfu as unknown as Record<string, unknown>;
    internals.initializePeerConnection = async () => undefined;
    internals.initializeLocalMedia = async () => undefined;
    internals.connectWebSocket = () => welcome.promise;
    const errors = jest.fn();
    sfu.on("error", errors);

    const joining = sfu.joinRoom("room-1");
    await new Promise(r => setImmediate(r));
    await sfu.leaveRoom();
    welcome.reject(new Error("SFU socket closed before welcome"));

    await expect(joining).rejects.toBeInstanceOf(CallMediaAfterEndError);
    expect(errors).not.toHaveBeenCalled();
  });

  it("opens no SFU socket for a join left while its token was fetched", async () => {
    // A token refresh can take the SDK's whole timeout offline. A socket
    // opened after the leave joined the room, and nothing closed it.
    const token = pending<string | null>();
    mockTokenSource.mockReturnValue(token.promise);
    const sockets = jest.fn();
    (global as unknown as { WebSocket: unknown }).WebSocket = class {
      constructor(url: string) {
        sockets(url);
      }
    };
    const sfu = new SFUClient("me", {} as never, "https://sfu.test");

    const connecting = (
      sfu as unknown as { connectWebSocket: (room: string) => Promise<void> }
    ).connectWebSocket("room-1");
    await new Promise(r => setImmediate(r));
    await sfu.leaveRoom();
    token.resolve(mockMeJwt);

    await expect(connecting).rejects.toBeInstanceOf(CallMediaAfterEndError);
    expect(sockets).not.toHaveBeenCalled();
  });

  it("keeps the call's own microphone and camera across an SFU reconnect", async () => {
    // A reconnect captured afresh: new tracks start ENABLED, so after an SFU
    // restart the user was heard and seen while the screen showed both off.
    const sfu = new SFUClient("me", {} as never, "https://sfu.test");
    const mic = { kind: "audio", enabled: false };
    const camera = { kind: "video", enabled: false };
    const stream = {
      getTracks: () => [mic, camera],
      getAudioTracks: () => [mic],
      getVideoTracks: () => [camera],
    };
    const addTrack = jest.fn();
    const internals = sfu as unknown as Record<string, unknown>;
    internals.localStream = stream;
    internals.initializePeerConnection = async () => {
      internals.peerConnection = { addTrack, close: () => undefined };
    };
    internals.connectWebSocket = async () => undefined;
    getUserMedia.mockClear();

    // A reconnect's connection (SFUClient.reconnect → connect), the call's
    // capture already held.
    internals.roomId = "room-1";
    await (internals.connect as () => Promise<void>)();

    expect(getUserMedia).not.toHaveBeenCalled();
    expect(addTrack.mock.calls.map(c => c[0])).toEqual([mic, camera]);
    expect(mic.enabled).toBe(false);
    expect(camera.enabled).toBe(false);
  });

  it("releases a microphone that arrives after cleanup", async () => {
    const webrtc = new WebRTCManager({ iceServers: [] } as never, "c1");
    const mic = pending<ReturnType<typeof fakeStream>>();
    getUserMedia.mockReturnValue(mic.promise);

    const starting = webrtc.initializeLocalMedia({ audio: true, video: false } as never);
    await new Promise(r => setImmediate(r));
    webrtc.cleanup();
    const late = fakeStream(["audio"]);
    mic.resolve(late);

    await expect(starting).rejects.toBeInstanceOf(CallMediaAfterEndError);
    expect(late.released).toHaveBeenCalled();
  });
});

describe("answering", () => {
  it("answers a call once, however many ways it is answered at once", async () => {
    // The notification's Answer and the in-app incoming screen.
    const { manager, call } = setup();
    call.state = CallState.RINGING;
    call.direction = CallDirection.INCOMING;
    const answer = pending();
    const p2p = { acceptCall: jest.fn(() => answer.promise) };
    (manager as unknown as { p2pHandler: unknown }).p2pHandler = p2p;

    const first = manager.acceptCall("c1");
    const second = manager.acceptCall("c1");
    answer.resolve();
    await Promise.all([first, second]);

    expect(p2p.acceptCall).toHaveBeenCalledTimes(1);
  });

  it("can answer again once an answer has finished", async () => {
    // A failed answer must not wedge the call: the next tap runs a new one.
    const { manager, call } = setup();
    call.state = CallState.RINGING;
    const p2p = { acceptCall: jest.fn().mockRejectedValueOnce(new Error("no mic")) };
    p2p.acceptCall.mockResolvedValueOnce(undefined);
    (manager as unknown as { p2pHandler: unknown }).p2pHandler = p2p;

    await expect(manager.acceptCall("c1")).rejects.toThrow("no mic");
    await manager.acceptCall("c1");

    expect(p2p.acceptCall).toHaveBeenCalledTimes(2);
  });
});

describe("an invite refused because this device is in a call", () => {
  it("stops that invite ringing on the native surface", async () => {
    const { manager } = setup();

    const result = await manager.processIncomingInvite({
      callId: "c9",
      conversationId: "dm-2",
      callerId: "carol",
      callerName: "carol",
      callType: CallType.AUDIO,
      isGroupCall: false,
      timestamp: Date.now(),
    });

    expect(result.busy).toBe(true);
    expect(mockReportCallEnded).toHaveBeenCalledWith("c9", CallEndReason.BUSY);
  });
});

// The length a call records is the length it showed: a call
// that ends while reconnecting lasted until the media was lost — the screen
// said "Reconnecting…" from then on — and one that reconnected counts the gap
// on the screen and in the record alike.
describe("a call's recorded length", () => {
  it("ends at the loss of media when the call never reconnected", async () => {
    const { manager, call } = setup();
    const t0 = Date.now();
    call.connectedAt = t0 - 601_400; // 10:01.4 of talk
    jest.spyOn(Date, "now").mockReturnValue(t0);
    manager.updateCallState(CallState.RECONNECTING);
    // 30 s of "Reconnecting…", then the reconnect deadline.
    jest.spyOn(Date, "now").mockReturnValue(t0 + 30_000);

    await manager.endCallInternal(CallEndReason.CONNECTION_FAILED);

    // MUTATION: measured to the end — 10:31 recorded and billed for 10:01.
    expect(call.duration).toBe(601);
  });

  it("counts the gap of a reconnect that came back", async () => {
    const { manager, call } = setup();
    const t0 = Date.now();
    call.connectedAt = t0 - 300_000;
    jest.spyOn(Date, "now").mockReturnValue(t0);
    manager.updateCallState(CallState.RECONNECTING);
    jest.spyOn(Date, "now").mockReturnValue(t0 + 5_000);
    manager.updateCallState(CallState.CONNECTED);
    jest.spyOn(Date, "now").mockReturnValue(t0 + 65_000);

    await manager.endCallInternal(CallEndReason.LOCAL_HANGUP);

    // MUTATION: the loss kept after the reconnect — the call recorded as ending
    // at the blip, its last minute lost.
    expect(call.duration).toBe(365);
  });
});
