/**
 * A Space is joined with nothing captured; the camera is opened when the
 * person turns it on and let go when they turn it off.
 *
 * The join used to ask for the camera's permission, capture the camera, light
 * its indicator and start the Android camera foreground service, and only then
 * switch the track off: a phone that had never allowed the camera could not
 * even listen. Held here, against the REAL SFUClient and CallManager (the
 * native bridges, the permission gate and the peer connection are fakes,
 * because this suite runs under Node):
 *
 *  - the join captures nothing (it is joined muted: the microphone is captured
 *    on the first unmute), and the foreground service starts without the
 *    camera type;
 *  - turning the camera on asks for the permission, captures video only, puts
 *    the track on the SFU connection and offers it; turning it off detaches and
 *    releases it, and turning it on again reuses the sender (no new m-line);
 *  - a refused permission leaves the person in the Space with audio, and says
 *    so with the error the overlay answers with its "Camera access needed" sheet.
 */

const mockStartMediaService = jest.fn();
jest.mock("@/calling/native/CallKeepService", () => {
  const noop = () => undefined;
  const keep = new Proxy(
    {},
    { get: (_t, name) => (name === "startCallMediaService" ? mockStartMediaService : noop) },
  );
  return { getCallKeepService: () => keep };
});
const mockCameraPermission = jest.fn(async (): Promise<void> => undefined);
jest.mock("@/calling/managers/WebRTCManager", () => ({
  WebRTCManager: class {},
  ensureCameraPermission: () => mockCameraPermission(),
}));
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => ({}) }));
jest.mock("@/state/stores/authStore", () => ({ authStore: { getState: () => ({}) } }));
jest.mock("@/calling/managers/CallSignaling", () => ({
  CallSignaling: class {},
  sendBestEffort: (_s: string, p?: Promise<void>) => p?.catch(() => undefined),
}));
jest.mock("@/calling/audio/CallAudioController", () => ({ CallAudioController: class {} }));
jest.mock("@/calling/services/CallHistoryService", () => ({ deriveStatus: () => "COMPLETED" }));
jest.mock("@/infrastructure/turn", () => ({ TurnUnavailableError: class extends Error {} }));
jest.mock("@/auth/getAuthToken", () => ({ getAuthToken: async () => null }));
jest.mock("react-native-webrtc", () => ({
  MediaStream: class {},
  RTCPeerConnection: class {},
  RTCRtpSender: class {},
  RTCSessionDescription: class {},
  RTCIceCandidate: class {},
  mediaDevices: { getUserMedia: jest.fn() },
}));

import { mediaDevices } from "react-native-webrtc";
import { CallManager } from "@/calling/managers/CallManager";
import { SFUClient } from "@/calling/managers/SFUClient";
import { CallDirection, CallState, CallType, type Call } from "@/calling/types/CallTypes";

const getUserMedia = mediaDevices.getUserMedia as unknown as jest.Mock;

/** The last argument getUserMedia was asked with. */
function lastConstraints(): { audio: unknown; video: unknown } {
  return getUserMedia.mock.calls[getUserMedia.mock.calls.length - 1][0];
}

function track(kind: "audio" | "video", id: string) {
  return { kind, id, enabled: true, readyState: "live", stop: jest.fn(), release: jest.fn() };
}

/** A local stream whose tracks can be added and removed, as the native one's can. */
function stream(initial: ReturnType<typeof track>[] = []) {
  const tracks = [...initial];
  return {
    tracks,
    // As MediaStream.release: the tracks go with it unless told not to.
    release: jest.fn((releaseTracks = true) => {
      if (releaseTracks) tracks.forEach(t => t.release());
    }),
    getTracks: () => [...tracks],
    getAudioTracks: () => tracks.filter(t => t.kind === "audio"),
    getVideoTracks: () => tracks.filter(t => t.kind === "video"),
    addTrack: (t: ReturnType<typeof track>) => {
      if (!tracks.includes(t)) tracks.push(t);
    },
    removeTrack: (t: ReturnType<typeof track>) => {
      const i = tracks.indexOf(t);
      if (i !== -1) tracks.splice(i, 1);
    },
  };
}

/** A peer connection that records what is put on it and offered. */
function peerConnection() {
  const sender = {
    track: null as ReturnType<typeof track> | null,
    replaceTrack: jest.fn(async function (this: unknown, t: ReturnType<typeof track> | null) {
      sender.track = t;
    }),
  };
  const pc = {
    signalingState: "stable",
    addTrack: jest.fn((t: ReturnType<typeof track>) => {
      sender.track = t;
      return sender;
    }),
    removeTrack: jest.fn(),
    createOffer: jest.fn(async () => ({ type: "offer", sdp: "v=0" })),
    setLocalDescription: jest.fn(async () => undefined),
    close: jest.fn(),
  };
  return { pc, sender };
}

/** An SFU client in a room with its microphone, as a join leaves it. */
function sfuInRoom() {
  const sfu = new SFUClient("me", {} as never, "https://sfu.test");
  const local = stream([track("audio", "mic")]);
  const { pc, sender } = peerConnection();
  const internals = sfu as unknown as Record<string, unknown>;
  internals.localStream = local;
  internals.peerConnection = pc;
  internals.roomId = "room-1";
  const sent = jest.fn();
  internals.sendMessage = sent;
  return { sfu, local, pc, sender, sent };
}

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

beforeEach(() => {
  getUserMedia.mockReset();
  mockStartMediaService.mockClear();
  mockCameraPermission.mockReset();
  mockCameraPermission.mockResolvedValue(undefined);
});

describe("joining a Space captures nothing: it is joined muted", () => {
  it("opens no microphone, puts no track on the sender, and starts the foreground service without the camera", async () => {
    const sfu = new SFUClient("me", {} as never, "https://sfu.test");
    const internals = sfu as unknown as Record<string, unknown>;
    const pc = { addTrack: jest.fn(), addTransceiver: jest.fn() };
    internals.peerConnection = pc;

    (internals.initializeLocalMedia as () => void).call(sfu);
    // The join starts the quality monitor's interval; the test ends it.
    (internals.stopQualityMonitoring as () => void).call(sfu);

    // MUTATION: capture the microphone at the join — the screen says muted
    // while a live track sits on the sender until the join's mute runs.
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(pc.addTrack).not.toHaveBeenCalled();
    // The audio sender the first unmute puts the microphone on, with no track,
    // in the stream the room knows this peer by.
    expect(pc.addTransceiver).toHaveBeenCalledTimes(1);
    const [kind, init] = pc.addTransceiver.mock.calls[0];
    expect(kind).toBe("audio");
    // MUTATION: a sending encoding — a sender with no track is never muted by
    // one, and what the device module records went out on it.
    expect(init).toEqual({
      direction: "sendrecv",
      streams: [internals.localStream],
      sendEncodings: [{ active: false }],
    });
    // MUTATION: the gate starting unmuted — it believed the microphone open.
    expect((internals.mic as { isMuted(): boolean }).isMuted()).toBe(true);
    expect(mockStartMediaService).toHaveBeenCalledWith({ isVideo: false });
    expect(mockStartMediaService).not.toHaveBeenCalledWith({ isVideo: true });
    expect(mockCameraPermission).not.toHaveBeenCalled();
  });
});

describe("turning the camera on and off in the room", () => {
  it("captures video only, puts it on the connection, offers it, and reuses the sender afterwards", async () => {
    const { sfu, local, pc, sender, sent } = sfuInRoom();
    const first = track("video", "cam-1");
    getUserMedia.mockResolvedValueOnce(stream([first]));

    await sfu.addVideoTrack();

    expect(lastConstraints().audio).toBe(false);
    expect(lastConstraints().video).toBeTruthy();
    expect(mockStartMediaService).toHaveBeenCalledWith({ isVideo: true });
    expect(local.getVideoTracks()).toEqual([first]);
    expect(pc.addTrack).toHaveBeenCalledWith(first, local);
    // The client offers when it publishes.
    expect(sent).toHaveBeenCalledWith({ type: "offer", data: { sdp: "v=0" } });

    await sfu.releaseVideoTrack();

    // Off: nothing is sent, the capture is released (indicator out), the
    // service drops the camera type, and the sender stays.
    expect(sender.replaceTrack).toHaveBeenLastCalledWith(null);
    expect(first.stop).toHaveBeenCalled();
    expect(first.release).toHaveBeenCalled();
    expect(local.getVideoTracks()).toEqual([]);
    expect(mockStartMediaService).toHaveBeenLastCalledWith({ isVideo: false });

    const second = track("video", "cam-2");
    getUserMedia.mockResolvedValueOnce(stream([second]));
    await sfu.addVideoTrack();

    // On again: the new track rides the same sender; no second m-line, no offer.
    expect(sender.replaceTrack).toHaveBeenLastCalledWith(second);
    expect(pc.addTrack).toHaveBeenCalledTimes(1);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(local.getVideoTracks()).toEqual([second]);
  });

  it("releases a camera whose offer could not go out, and leaves the room as it was", async () => {
    const { sfu, local, pc } = sfuInRoom();
    pc.signalingState = "have-local-offer";
    const cam = track("video", "cam-1");
    getUserMedia.mockResolvedValueOnce(stream([cam]));

    await expect(sfu.addVideoTrack()).rejects.toThrow(/cannot offer the camera/);

    // No camera indicator for a camera that never published.
    expect(cam.stop).toHaveBeenCalled();
    expect(cam.release).toHaveBeenCalled();
    expect(local.getVideoTracks()).toEqual([]);
    expect(pc.removeTrack).toHaveBeenCalledTimes(1);
    expect(mockStartMediaService).toHaveBeenLastCalledWith({ isVideo: false });
  });

  it("closing a camera that is not open does nothing", async () => {
    const { sfu, sender } = sfuInRoom();
    await sfu.releaseVideoTrack();
    expect(sender.replaceTrack).not.toHaveBeenCalled();
  });
});

describe("the camera button in a Space", () => {
  function inSpace() {
    const manager = new CallManager({
      userId: "me",
      turnService: () => ({}) as never,
      rpc: () => ({ invoke: async () => ({}) }) as never,
      hasInfra: () => false,
    } as never);
    const signaling = {
      hasCallContext: () => true,
      sendMediaState: jest.fn(async () => undefined),
    };
    const local = stream([track("audio", "mic")]);
    const sfu = {
      addVideoTrack: jest.fn(async () => {
        local.addTrack(track("video", "cam"));
        return local;
      }),
      releaseVideoTrack: jest.fn(async () => {
        for (const t of local.getVideoTracks()) local.removeTrack(t);
      }),
      getLocalStream: () => local,
    };
    const internals = manager as unknown as { signaling: unknown; sfuClient: unknown };
    internals.signaling = signaling;
    internals.sfuClient = sfu;
    const call: Call = manager.createCallObject({
      callId: "sp1",
      conversationId: "g1",
      callType: CallType.GROUP_VIDEO,
      direction: CallDirection.INCOMING,
      callerId: "host",
      isGroupCall: true,
    });
    call.state = CallState.CONNECTED;
    manager.setCurrentCall(call);
    const errors: Array<{ error: Error & { reason?: string; media?: string } }> = [];
    manager.on("call:error", e => errors.push(e));
    return { manager, call, sfu, signaling, errors };
  }

  const settle = () => new Promise(r => setImmediate(r));

  it("turning it on asks for the camera, opens it and tells the room", async () => {
    const { manager, call, sfu, signaling, errors } = inSpace();

    // Non-optimistic, like the 1:1 upgrade: the button flips when the camera does.
    expect(manager.toggleVideo()).toBe(false);
    await settle();

    expect(mockCameraPermission).toHaveBeenCalledTimes(1);
    expect(sfu.addVideoTrack).toHaveBeenCalledTimes(1);
    expect(call.isLocalVideoEnabled).toBe(true);
    expect(signaling.sendMediaState).toHaveBeenCalledWith(
      expect.objectContaining({ isVideoEnabled: true }),
    );
    expect(errors).toEqual([]);
  });

  it("a refused camera permission leaves the person in the Space, audio and all, and says why", async () => {
    const { manager, call, sfu, errors } = inSpace();
    const denied = Object.assign(new Error("Camera permission denied"), {
      reason: "media_permission_denied",
      media: "camera",
    });
    mockCameraPermission.mockRejectedValueOnce(denied);

    manager.toggleVideo();
    await settle();

    // MUTATION: nothing said, or the call ended — the overlay's "Camera access
    // needed" sheet is the answer to this error on a connected call.
    expect(errors).toHaveLength(1);
    expect(errors[0].error).toMatchObject({ reason: "media_permission_denied", media: "camera" });
    expect(sfu.addVideoTrack).not.toHaveBeenCalled();
    expect(call.isLocalVideoEnabled).toBe(false);
    expect(manager.getCurrentCall()).toBe(call);
    expect(call.state).toBe(CallState.CONNECTED);
  });

  it("turning it off lets the capture go and tells the room", async () => {
    const { manager, call, sfu, signaling } = inSpace();
    manager.toggleVideo();
    await settle();
    // Past the toggle debounce.
    (manager as unknown as { lastVideoToggleTime: number }).lastVideoToggleTime = 0;
    signaling.sendMediaState.mockClear();

    expect(manager.toggleVideo()).toBe(false);
    await settle();

    expect(sfu.releaseVideoTrack).toHaveBeenCalledTimes(1);
    expect(call.isLocalVideoEnabled).toBe(false);
    expect(signaling.sendMediaState).toHaveBeenCalledWith(
      expect.objectContaining({ isVideoEnabled: false }),
    );
  });

  it("a second tap while the permission dialog is up does not start a second capture", async () => {
    const { manager, sfu } = inSpace();
    let answer!: () => void;
    mockCameraPermission.mockReturnValueOnce(new Promise<void>(r => (answer = r)));

    manager.toggleVideo();
    (manager as unknown as { lastVideoToggleTime: number }).lastVideoToggleTime = 0;
    manager.toggleVideo();
    answer();
    await settle();

    expect(mockCameraPermission).toHaveBeenCalledTimes(1);
    expect(sfu.addVideoTrack).toHaveBeenCalledTimes(1);
  });
});
