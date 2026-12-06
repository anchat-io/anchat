/**
 * A moderator's camera-off, on the call that holds it.
 *
 * The decision is the server's and the SFU holds it (space.mute, kind camera);
 * what the app owes on top of that is the person's own side: the camera closes
 * when it is turned off, a "free" opens nothing, the host's request for the
 * camera cannot open one a moderator holds off, and the host's own request goes
 * out as a request (a consent frame), never as an order. Runs the REAL
 * CallManager; only the native bridges, the signaling transport and the SFU are
 * fakes, because this suite runs under Node.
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
jest.mock("@/calling/managers/WebRTCManager", () => ({
  WebRTCManager: class {},
  ensureCameraPermission: async () => undefined,
}));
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

import { CallManager } from "@/calling/managers/CallManager";
import { CallDirection, CallState, CallType, type Call } from "@/calling/types/CallTypes";

const SPACE = "sp1";

function setup(opts: { held: boolean; host?: boolean; videoOn?: boolean; group?: boolean }) {
  const isVideoMuted = jest.fn(async () => opts.held);
  const manager = new CallManager({
    userId: "me",
    turnService: () => ({}) as never,
    rpc: () => ({ invoke: async () => ({}) }) as never,
    spaces: () => ({ spaceRepo: { isVideoMuted } }) as never,
    hasInfra: () => false,
  } as never);
  const signaling = {
    hasCallContext: () => true,
    sendMediaState: jest.fn(async () => undefined),
    sendVideoConsentRequest: jest.fn(async () => undefined),
    sendVideoConsentResponse: jest.fn(async () => undefined),
  };
  // A Space joins with the microphone only: the camera is opened (addVideoTrack)
  // and let go (releaseVideoTrack) when the person turns it on and off.
  const stream = { getVideoTracks: () => [] };
  const sfu = {
    addVideoTrack: jest.fn(async () => stream),
    releaseVideoTrack: jest.fn(async () => undefined),
    getLocalStream: () => stream,
  };
  const internals = manager as unknown as { signaling: unknown; sfuClient: unknown };
  internals.signaling = signaling;
  internals.sfuClient = sfu;
  const call: Call = manager.createCallObject({
    callId: SPACE,
    conversationId: "g1",
    callType: CallType.GROUP_VIDEO,
    direction: CallDirection.OUTGOING,
    callerId: opts.host ? "me" : "alice",
    isGroupCall: opts.group ?? true,
  });
  call.state = CallState.CONNECTED;
  call.isLocalVideoEnabled = opts.videoOn ?? false;
  manager.setCurrentCall(call);
  const notices: Array<{ kind: string; spaceId: string; byUserId: string }> = [];
  manager.on("call:space_notice", n => notices.push(n));
  return { manager, call, signaling, sfu, isVideoMuted, notices };
}

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

describe("the camera a moderator turned off", () => {
  it("closes the open camera, says who did it, and is announced to the other members as an ordinary media state", async () => {
    const { manager, call, sfu, signaling, notices } = setup({ held: true, videoOn: true });

    await manager.onSpaceIntent({ kind: "camera_off", spaceId: SPACE, byUserId: "alice" });

    // MUTATION: no close — the app goes on showing (and publishing) a camera
    // the SFU no longer forwards.
    expect(sfu.releaseVideoTrack).toHaveBeenCalledTimes(1);
    expect(call.isLocalVideoEnabled).toBe(false);
    expect(signaling.sendMediaState).toHaveBeenCalledWith(
      expect.objectContaining({ isVideoEnabled: false }),
    );
    expect(notices).toEqual([{ kind: "camera_off", spaceId: SPACE, byUserId: "alice" }]);
  });

  it("with the camera already closed, closes nothing twice and still says who", async () => {
    const { manager, sfu, notices } = setup({ held: true, videoOn: false });

    await manager.onSpaceIntent({ kind: "camera_off", spaceId: SPACE, byUserId: "alice" });

    // MUTATION: an unconditional toggle — a closed camera is opened by the
    // very notice that says it was turned off.
    expect(sfu.addVideoTrack).not.toHaveBeenCalled();
    expect(sfu.releaseVideoTrack).not.toHaveBeenCalled();
    expect(notices).toHaveLength(1);
  });

  it("freeing it says so and opens nothing: the camera is the person's to open", async () => {
    const { manager, call, sfu, notices } = setup({ held: false, videoOn: false });

    await manager.onSpaceIntent({ kind: "camera_freed", spaceId: SPACE, byUserId: "alice" });

    // MUTATION: the camera opened on "freed" — a person is put on camera
    // without having asked.
    expect(sfu.addVideoTrack).not.toHaveBeenCalled();
    expect(call.isLocalVideoEnabled).toBe(false);
    expect(notices).toEqual([{ kind: "camera_freed", spaceId: SPACE, byUserId: "alice" }]);
  });

  it("about another Space is not this call's business", async () => {
    const { manager, sfu, notices } = setup({ held: true, videoOn: true });

    await manager.onSpaceIntent({ kind: "camera_off", spaceId: "another", byUserId: "alice" });

    expect(sfu.releaseVideoTrack).not.toHaveBeenCalled();
    expect(notices).toEqual([]);
  });
});

describe("the host's request for the camera against a hold", () => {
  it("an acceptance does not open a camera a moderator holds off, and the host is told HELD, not declined", async () => {
    const { manager, call, sfu, signaling, isVideoMuted } = setup({ held: true });
    const responded = jest.fn();
    manager.on("call:video_consent_responded", responded);

    const result = await manager.respondToVideoConsent(true);

    expect(isVideoMuted).toHaveBeenCalledWith(SPACE, "me");
    // MUTATION: the hold not asked — a request sent before the decision opens
    // the camera into a room that forwards nothing of it.
    expect(result).toBe("held");
    expect(sfu.addVideoTrack).not.toHaveBeenCalled();
    expect(call.isLocalVideoEnabled).toBe(false);
    // MUTATION: the hold answered as a decline — the host reads a refusal.
    expect(signaling.sendVideoConsentResponse).toHaveBeenCalledWith(
      expect.objectContaining({ answer: "held" }),
    );
    expect(responded).toHaveBeenCalledWith({ result: "held" });
  });

  it("with no hold, an acceptance opens the camera as it always did", async () => {
    const { manager, call, sfu, signaling } = setup({ held: false });

    const result = await manager.respondToVideoConsent(true);

    expect(result).toBe("opened");
    expect(sfu.addVideoTrack).toHaveBeenCalledTimes(1);
    expect(call.isLocalVideoEnabled).toBe(true);
    expect(signaling.sendVideoConsentResponse).toHaveBeenCalledWith(
      expect.objectContaining({ answer: "accepted" }),
    );
  });

  it("a refusal is DECLINED: no read of the hold, and the host is told declined", async () => {
    const { manager, isVideoMuted, signaling } = setup({ held: true });

    const result = await manager.respondToVideoConsent(false);

    expect(result).toBe("declined");
    expect(isVideoMuted).not.toHaveBeenCalled();
    expect(signaling.sendVideoConsentResponse).toHaveBeenCalledWith(
      expect.objectContaining({ answer: "declined" }),
    );
  });

  it("no call to answer is GONE: nothing is sent, nothing opened, and it is not the hold", async () => {
    const { manager, signaling, sfu } = setup({ held: true });
    (manager as unknown as { currentCall: unknown }).currentCall = null;
    const responded = jest.fn();
    manager.on("call:video_consent_responded", responded);

    // MUTATION: one `false` for both — the person is told a moderator turned
    // their camera off, when the call is simply over.
    expect(await manager.respondToVideoConsent(true)).toBe("gone");
    expect(signaling.sendVideoConsentResponse).not.toHaveBeenCalled();
    expect(sfu.addVideoTrack).not.toHaveBeenCalled();
    expect(responded).not.toHaveBeenCalled();
  });

  it("a call that ended while the hold was read is GONE too, and answers nobody", async () => {
    const { manager, signaling, sfu, isVideoMuted } = setup({ held: false });
    isVideoMuted.mockImplementation(async () => {
      (manager as unknown as { currentCall: unknown }).currentCall = null;
      return false;
    });

    expect(await manager.respondToVideoConsent(true)).toBe("gone");
    expect(signaling.sendVideoConsentResponse).not.toHaveBeenCalled();
    expect(sfu.addVideoTrack).not.toHaveBeenCalled();
  });

  it("a call that ended while the answer was on the wire opens nothing", async () => {
    const { manager, signaling, sfu } = setup({ held: false });
    signaling.sendVideoConsentResponse.mockImplementation(async () => {
      (manager as unknown as { currentCall: unknown }).currentCall = null;
    });

    // MUTATION: the camera opened on whatever call is current after the await.
    expect(await manager.respondToVideoConsent(true)).toBe("gone");
    expect(sfu.addVideoTrack).not.toHaveBeenCalled();
  });

  it("the host asks for the camera as a request, never as an order", async () => {
    const { manager, signaling } = setup({ held: false, host: true });

    await manager.askToTurnCameraOn("carol");

    expect(signaling.sendVideoConsentRequest).toHaveBeenCalledWith(
      expect.objectContaining({ callId: SPACE, hostId: "me", targetUserId: "carol" }),
    );
  });

  it("only the host asks; and only a Space is asked in", async () => {
    const notHost = setup({ held: false, host: false });
    await notHost.manager.askToTurnCameraOn("carol");
    expect(notHost.signaling.sendVideoConsentRequest).not.toHaveBeenCalled();

    const oneToOne = setup({ held: false, host: true, group: false });
    await expect(oneToOne.manager.askToTurnCameraOn("carol")).rejects.toThrow(/only a Space/);
    expect(oneToOne.signaling.sendVideoConsentRequest).not.toHaveBeenCalled();
  });
});
