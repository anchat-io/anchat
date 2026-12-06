/**
 * Restarts poor quality asks for do not spend the budget a real drop needs.
 *
 * The drop budget is for one outage and is given back when the connection
 * comes back. A quality restart happens while the connection is up, so it was
 * never given back: three of them spent the budget for good, and the first
 * real drop after found none left and ended the call. Quality restarts have a
 * limit of their own instead — few per call, well apart, because loss is
 * measured over the whole call and reads "poor" for minutes after an outage.
 *
 * Runs the REAL WebRTCManager with a fake peer connection.
 */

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

import { WebRTCManager } from "@/calling/managers/WebRTCManager";

function withPeer() {
  const webrtc = new WebRTCManager({ iceServers: [] } as never, "c1");
  (webrtc as unknown as { peers: Map<string, unknown> }).peers.set("peer", { peerId: "peer" });
  // What a restart does to the connection is not under test; that it was
  // allowed to happen, and what it spent, is.
  const renegotiate = jest.fn(async () => ({ type: "offer", sdp: "v=0" }));
  (webrtc as unknown as { renegotiate: unknown }).renegotiate = renegotiate;
  return { webrtc, renegotiate };
}

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  jest.useRealTimers();
});

it("leaves the drop budget whole however many quality restarts ran", async () => {
  jest.useFakeTimers();
  const { webrtc } = withPeer();

  for (let i = 0; i < 3; i++) {
    await webrtc.attemptIceRestart("peer", "quality");
    jest.advanceTimersByTime(60_000);
  }

  // The connection drops now: all three drop restarts are still there.
  expect(webrtc.canAttemptIceRestart("peer")).toBe(true);
  for (let i = 0; i < 3; i++) expect(await webrtc.attemptIceRestart("peer")).not.toBeNull();
  expect(await webrtc.attemptIceRestart("peer")).toBeNull();
});

it("spaces quality restarts a minute apart", async () => {
  jest.useFakeTimers();
  const { webrtc, renegotiate } = withPeer();

  expect(await webrtc.attemptIceRestart("peer", "quality")).not.toBeNull();
  jest.advanceTimersByTime(59_999);
  expect(webrtc.canAttemptIceRestart("peer", "quality")).toBe(false);
  expect(await webrtc.attemptIceRestart("peer", "quality")).toBeNull();

  jest.advanceTimersByTime(1);
  expect(await webrtc.attemptIceRestart("peer", "quality")).not.toBeNull();
  expect(renegotiate).toHaveBeenCalledTimes(2);
});

it("allows only a few quality restarts in a call", async () => {
  jest.useFakeTimers();
  const { webrtc } = withPeer();

  for (let i = 0; i < 3; i++) {
    expect(await webrtc.attemptIceRestart("peer", "quality")).not.toBeNull();
    jest.advanceTimersByTime(60_000);
  }
  expect(await webrtc.attemptIceRestart("peer", "quality")).toBeNull();
});
