/**
 * A video call answered while the app is not active starts audio-only
 * and gets its camera when the app is active AND the call is connected.
 *
 * The camera was marked deferred only after `initializeLocalMedia` finished,
 * while the WebRTC manager was already visible to CallManager: an AppState
 * edge in that window found "not deferred" and dropped the resume for good.
 * The resume also ran only on that edge, so a call that connected afterwards
 * never got its camera, and nothing stopped two triggers adding the track twice.
 *
 * Runs the REAL CallManager and P2PCallHandler; the WebRTC manager and native
 * bridges are fakes (same mocks as call-space-connect-deadline.test.ts).
 */

interface FakeWebRTC {
  videoDeferred: boolean;
  media: { resolve: () => void };
  addVideoTrack: jest.Mock<Promise<unknown>, []>;
  toggleVideo: jest.Mock;
  isVideoDeferred: () => boolean;
}

jest.mock("@/calling/managers/WebRTCManager", () => ({
  WebRTCManager: class {
    videoDeferred = false;
    local = false;
    media: { resolve: () => void; promise: Promise<void> };
    addVideoTrack = jest.fn(async (): Promise<unknown> => ({ id: "stream" }));
    constructor() {
      let resolve!: () => void;
      const promise = new Promise<void>(r => {
        resolve = r;
      });
      this.media = { resolve, promise };
    }
    on() {}
    startQualityMonitoring() {}
    markVideoDeferred() {
      this.videoDeferred = true;
    }
    isVideoDeferred() {
      return this.videoDeferred;
    }
    toggleVideo = jest.fn();
    clearVideoDeferral() {
      this.videoDeferred = false;
    }
    hasLiveVideoTrack() {
      return false;
    }
    hasLocalMedia() {
      return this.local;
    }
    async initializeLocalMedia() {
      await this.media.promise;
      this.local = true;
      return { id: "local" };
    }
    cleanup() {}
  },
  ensureMediaPermissions: async () => true,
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

import { AppState } from "react-native";
import { getCallManager, resetCallManager } from "@/calling/managers/CallManager";
import { CallState, CallType } from "@/calling/types/CallTypes";

function setup(appState: string) {
  (AppState as { currentState: string }).currentState = appState;
  const manager = getCallManager({
    userId: "me",
    turnService: () => ({ getWebRTCConfig: async () => ({}) }) as never,
    hasInfra: () => true,
  } as never);
  const sendMediaState = jest.fn(async () => undefined);
  (manager as unknown as { signaling: unknown }).signaling = new Proxy(
    { sendMediaState },
    { get: (target, key) => (target as never)[key] ?? (async () => false) },
  );
  const call = {
    callId: "c1",
    conversationId: "dm-1",
    callType: CallType.VIDEO,
    state: CallState.CONNECTING,
    isLocalVideoEnabled: true,
  };
  manager.setCurrentCall(call as never);
  const handler = (
    manager as unknown as { p2pHandler: { initializeWebRTC: (t: CallType) => Promise<void> } }
  ).p2pHandler;
  const fake = () => manager.getWebRTCManager() as unknown as FakeWebRTC;
  return { manager, call, handler, fake, sendMediaState };
}

const flush = () => new Promise(r => setImmediate(r));

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  (AppState as { currentState: string }).currentState = "active";
  resetCallManager();
});

it("holds the camera deferred from the moment the manager is visible, not after its media", async () => {
  const t = setup("background");
  const init = t.handler.initializeWebRTC(CallType.VIDEO);
  await flush();
  // MUTATION: markVideoDeferred after `await initializeLocalMedia` — this reads false.
  expect(t.fake().isVideoDeferred()).toBe(true);
  t.fake().media.resolve();
  await init;
});

it("does not lose an active edge that lands while the local media is still opening", async () => {
  const t = setup("background");
  const init = t.handler.initializeWebRTC(CallType.VIDEO);
  await flush();
  (AppState as { currentState: string }).currentState = "active";
  await t.manager.resumeDeferredVideo(); // the edge, before the media exists
  expect(t.fake().addVideoTrack).not.toHaveBeenCalled(); // nothing to add to yet
  t.fake().media.resolve();
  await init;

  t.manager.updateCallState(CallState.CONNECTED); // the second fact
  await flush();
  expect(t.fake().addVideoTrack).toHaveBeenCalledTimes(1);
});

it("resumes once on CONNECTED after the active edge found the call not yet connected", async () => {
  const t = setup("background");
  const init = t.handler.initializeWebRTC(CallType.VIDEO);
  await flush();
  t.fake().media.resolve();
  await init;

  // Still in the background at CONNECTED: a camera acquired there would be black.
  t.manager.updateCallState(CallState.CONNECTED);
  await flush();
  expect(t.fake().addVideoTrack).not.toHaveBeenCalled();

  (AppState as { currentState: string }).currentState = "active";
  await t.manager.resumeDeferredVideo();
  expect(t.fake().addVideoTrack).toHaveBeenCalledTimes(1);
  expect(t.call.isLocalVideoEnabled).toBe(true);
});

it("adds one track when both triggers fire together", async () => {
  const t = setup("background");
  const init = t.handler.initializeWebRTC(CallType.VIDEO);
  await flush();
  t.fake().media.resolve();
  await init;
  (AppState as { currentState: string }).currentState = "active";

  let release!: () => void;
  t.fake().addVideoTrack.mockImplementation(
    () => new Promise(r => (release = () => r({ id: "s" }))),
  );
  const edge = t.manager.resumeDeferredVideo();
  t.manager.updateCallState(CallState.CONNECTED); // second trigger while the first is in flight
  await flush();
  release();
  await edge;
  t.fake().videoDeferred = false; // what a real addVideoTrack clears
  await t.manager.resumeDeferredVideo();
  // MUTATION: no in-flight flag — the second trigger calls addVideoTrack too.
  expect(t.fake().addVideoTrack).toHaveBeenCalledTimes(1);
});

it("logs a failed acquire, keeps the call up, and says the video is off", async () => {
  const t = setup("background");
  const init = t.handler.initializeWebRTC(CallType.VIDEO);
  await flush();
  t.fake().media.resolve();
  await init;
  (AppState as { currentState: string }).currentState = "active";
  t.fake().addVideoTrack.mockRejectedValue(new Error("camera busy"));

  await t.manager.resumeDeferredVideo();

  expect(t.manager.getCurrentCall()).toBe(t.call);
  expect(t.call.isLocalVideoEnabled).toBe(false);
  // The deferral ends with the failure: no later edge acquires it behind the user's back.
  expect(t.fake().isVideoDeferred()).toBe(false);
  // The peer must not keep a black "camera on".
  expect(t.sendMediaState).toHaveBeenCalledWith(expect.objectContaining({ isVideoEnabled: false }));
});

async function deferredAndActive() {
  const t = setup("background");
  const init = t.handler.initializeWebRTC(CallType.VIDEO);
  await flush();
  t.fake().media.resolve();
  await init;
  (AppState as { currentState: string }).currentState = "active";
  return t;
}

function holdAcquire(t: Awaited<ReturnType<typeof deferredAndActive>>) {
  let release!: () => void;
  t.fake().addVideoTrack.mockImplementation(
    () => new Promise(r => (release = () => r({ id: "s" }))),
  );
  return () => release();
}

it("adds one track when the user's upgrade and the deferred resume run together", async () => {
  const t = await deferredAndActive();
  const release = holdAcquire(t);
  const resume = t.manager.resumeDeferredVideo();
  void t.manager.enableVideo(); // the user taps video during the acquire
  await flush();
  // MUTATION: separate guards for enableVideo and the resume — two calls.
  expect(t.fake().addVideoTrack).toHaveBeenCalledTimes(1);
  release();
  await resume;
});

it("the other way round: a resume during the user's upgrade adds nothing", async () => {
  const t = await deferredAndActive();
  const release = holdAcquire(t);
  const upgrade = t.manager.enableVideo();
  await flush();
  await t.manager.resumeDeferredVideo();
  expect(t.fake().addVideoTrack).toHaveBeenCalledTimes(1);
  release();
  await upgrade;
});

it("never turns the camera on against the user's explicit camera-off", async () => {
  const t = await deferredAndActive();
  t.manager.toggleVideo(); // video shown on while deferred: the tap turns it off
  expect(t.call.isLocalVideoEnabled).toBe(false);
  await t.manager.resumeDeferredVideo();
  // MUTATION: toggleVideo not clearing the deferral — the resume adds the track.
  expect(t.fake().addVideoTrack).not.toHaveBeenCalled();
});

it("keeps the camera off when the user turned it off while it was being acquired", async () => {
  const t = await deferredAndActive();
  const release = holdAcquire(t);
  const resume = t.manager.resumeDeferredVideo();
  await flush();
  t.manager.toggleVideo();
  release();
  await resume;
  expect(t.call.isLocalVideoEnabled).toBe(false);
  expect(t.fake().toggleVideo).toHaveBeenLastCalledWith(false);
});

it("leaves the iOS foreground restore to the deferred resume while the camera is deferred", async () => {
  const t = await deferredAndActive();
  (t.manager as unknown as { videoPausedForBackground: boolean }).videoPausedForBackground = true;
  (t.manager as unknown as { resumeVideoAfterBackground: () => void }).resumeVideoAfterBackground();
  expect(t.sendMediaState).not.toHaveBeenCalled();
  expect(t.fake().toggleVideo).not.toHaveBeenCalled();
});

it("holds the in-flight guard for its call only", async () => {
  const t = await deferredAndActive();
  const old = { callId: "old" };
  (t.manager as unknown as { cameraInFlight: unknown }).cameraInFlight = old;
  await t.manager.resumeDeferredVideo();
  expect(t.fake().addVideoTrack).toHaveBeenCalledTimes(1);
});

it("does not acquire again on a later edge after a failed acquire", async () => {
  const t = await deferredAndActive();
  t.fake().addVideoTrack.mockRejectedValue(new Error("camera busy"));
  await t.manager.resumeDeferredVideo();
  await t.manager.resumeDeferredVideo(); // the next foreground edge
  // MUTATION: the catch not clearing the deferral — a second acquire.
  expect(t.fake().addVideoTrack).toHaveBeenCalledTimes(1);
});

it("never acquires a camera the user does not want", async () => {
  const t = await deferredAndActive();
  t.call.isLocalVideoEnabled = false;
  await t.manager.resumeDeferredVideo();
  // MUTATION: no intent check before addCameraTrack.
  expect(t.fake().addVideoTrack).not.toHaveBeenCalled();
});

it("leaves a deferred camera alone when the app goes to the background on iOS", async () => {
  const t = await deferredAndActive();
  t.call.state = CallState.CONNECTED;
  (AppState as { currentState: string }).currentState = "background";
  (t.manager as unknown as { pauseVideoForBackground: () => void }).pauseVideoForBackground();
  expect(t.call.isLocalVideoEnabled).toBe(true); // the user's intent stands
  expect(t.sendMediaState).not.toHaveBeenCalled();
});

it("does not acquire the camera of an outgoing call that is still ringing", async () => {
  const t = await deferredAndActive();
  for (const state of [CallState.CALLING, CallState.RINGING]) {
    t.call.state = state;
    await t.manager.resumeDeferredVideo();
  }
  expect(t.fake().addVideoTrack).not.toHaveBeenCalled();
  t.call.state = CallState.RECONNECTING;
  await t.manager.resumeDeferredVideo();
  expect(t.fake().addVideoTrack).toHaveBeenCalledTimes(1);
});

it("follows the user's latest intent when off then on land during the acquire", async () => {
  const t = await deferredAndActive();
  const release = holdAcquire(t);
  const resume = t.manager.resumeDeferredVideo();
  await flush();
  t.manager.toggleVideo(); // off
  (t.manager as unknown as { lastVideoToggleTime: number }).lastVideoToggleTime = 0; // past the debounce
  t.manager.toggleVideo(); // on: finds the acquire in flight and leaves the intent
  release();
  await resume;
  expect(t.call.isLocalVideoEnabled).toBe(true);
  expect(t.fake().toggleVideo).not.toHaveBeenLastCalledWith(false);
  expect(t.sendMediaState).toHaveBeenCalledWith(expect.objectContaining({ isVideoEnabled: true }));
});

it("tells the store of a deferred camera that lands while the user has it off", async () => {
  const t = await deferredAndActive();
  const streams: unknown[] = [];
  const emit = jest.spyOn(t.manager, "emit");
  emit.mockImplementation((event: string | symbol, ...args: unknown[]) => {
    if (event === "call:local_stream") streams.push(args[0]);
    return true;
  });
  const release = holdAcquire(t);
  const resume = t.manager.resumeDeferredVideo();
  await flush();
  t.manager.toggleVideo(); // off while the camera is being acquired
  release();
  await resume;
  expect(t.call.isLocalVideoEnabled).toBe(false);
  // MUTATION: no emit on the off branch — the track never reaches the store, and
  // the own tile finds no camera when it is turned on again.
  expect(streams).toEqual([{ id: "s" }]);
});
