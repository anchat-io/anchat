/**
 * Once a 1:1 call is set up only the caller offers; the callee asks.
 *
 * A callee offer (its camera coming on) can cross a caller offer (an ICE
 * restart after a drop), and the callee — the polite side — then rolls its own
 * back. On iOS that rollback left the phone sending no audio for the rest of
 * the call. So the callee asks (`call.renegotiate`),
 * the caller makes an offer the callee's new track can ride, and the callee
 * only ever answers.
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
jest.mock("@/calling/native/CallKeepService", () => ({ getCallKeepService: () => ({}) }));
jest.mock("@/calling/managers/CallSignaling", () => ({ sendBestEffort: () => undefined }));
jest.mock("@/calling/services/CallHistoryService", () => ({ deriveStatus: () => "COMPLETED" }));
jest.mock("@/infrastructure/turn", () => ({ TurnUnavailableError: class extends Error {} }));

import { WebRTCManager } from "@/calling/managers/WebRTCManager";
import { P2PCallHandler } from "@/calling/managers/handlers/P2PCallHandler";
import { CallDirection, CallState } from "@/calling/types/CallTypes";

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
});

type T = {
  direction: string;
  stopped: boolean;
  receiver: { track: { kind: string } };
  sender: { track: { kind: string } | null };
};
const transceiver = (kind: string, direction: string, sending = false): T => ({
  direction,
  stopped: false,
  receiver: { track: { kind } },
  sender: { track: sending ? { kind } : null },
});

function managerWith(transceivers: T[]) {
  const webrtc = new WebRTCManager({ iceServers: [] } as never, "c1");
  const added: Array<[string, unknown]> = [];
  const connection = {
    getTransceivers: () => transceivers,
    addTransceiver: (kind: string, init: unknown) => added.push([kind, init]),
  };
  (webrtc as unknown as { peers: Map<string, unknown> }).peers.set("peer", {
    peerId: "peer",
    connection,
  });
  return { webrtc, added };
}

describe("the caller, asked to offer", () => {
  it("adds a receiving transceiver for a kind it has none of — the callee's camera in a voice call", () => {
    const { webrtc, added } = managerWith([transceiver("audio", "sendrecv", true)]);
    expect(webrtc.ensureReceiving("peer", ["audio", "video"])).toBe(true);
    expect(added).toEqual([["video", { direction: "recvonly" }]]);
  });

  it("opens a send-only transceiver to receive rather than adding another", () => {
    const video = transceiver("video", "sendonly", true);
    const { webrtc, added } = managerWith([video]);
    webrtc.ensureReceiving("peer", ["video"]);
    expect(video.direction).toBe("sendrecv");
    expect(added).toEqual([]);
  });

  it("leaves a transceiver that already receives alone", () => {
    const video = transceiver("video", "sendrecv", true);
    const { webrtc, added } = managerWith([video]);
    expect(webrtc.ensureReceiving("peer", ["video"])).toBe(false);
    expect(video.direction).toBe("sendrecv");
    expect(added).toEqual([]);
  });

  it("names what this side sends", () => {
    const { webrtc } = managerWith([
      transceiver("audio", "sendrecv", true),
      transceiver("video", "recvonly", false),
    ]);
    expect(webrtc.sendingKinds("peer")).toEqual(["audio"]);
  });
});

describe("the callee, needing a renegotiation", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  function callee(direction: CallDirection) {
    const call = {
      callId: "c1",
      conversationId: "dm-1",
      direction,
      state: CallState.CONNECTED,
      isGroupCall: false,
    };
    const handlers: Record<string, (e: { peerId: string }) => void> = {};
    const renegotiate = jest.fn(async () => ({ type: "offer", sdp: "v=0" }));
    const webrtc = {
      on: (event: string, cb: (e: { peerId: string }) => void) => (handlers[event] = cb),
      getPeerConnection: () => ({ remoteDescription: {}, signalingState: "stable" }),
      renegotiate,
      sendingKinds: () => ["audio", "video"],
      startQualityMonitoring: () => undefined,
    };
    const signaling = {
      sendRenegotiateRequest: jest.fn(async () => undefined),
      sendOffer: jest.fn(async () => undefined),
    };
    const manager = {
      getCurrentCall: () => call,
      isLive: (c: unknown) => c === call,
      getSignaling: () => signaling,
      getWebRTCManager: () => webrtc,
      getUserId: () => "me",
    };
    const handler = new P2PCallHandler(manager as never);
    (handler as unknown as { setupWebRTCHandlers: (w: unknown) => void }).setupWebRTCHandlers(
      webrtc,
    );
    return { handler, handlers, renegotiate, signaling };
  }

  it("asks the caller for an offer instead of making one", async () => {
    const t = callee(CallDirection.INCOMING);
    t.handlers["negotiation:needed"]({ peerId: "peer" });
    await jest.advanceTimersByTimeAsync(0);

    expect(t.renegotiate).not.toHaveBeenCalled();
    expect(t.signaling.sendOffer).not.toHaveBeenCalled();
    expect(t.signaling.sendRenegotiateRequest).toHaveBeenCalledWith("c1", "dm-1", [
      "audio",
      "video",
    ]);
  });

  it("asks again until an offer arrives, then stops", async () => {
    const t = callee(CallDirection.INCOMING);
    t.handlers["negotiation:needed"]({ peerId: "peer" });
    await jest.advanceTimersByTimeAsync(6_500);
    expect(t.signaling.sendRenegotiateRequest).toHaveBeenCalledTimes(3);

    t.handler.offerArrived(t.handler.pendingOfferRequest());
    await jest.advanceTimersByTimeAsync(30_000);
    expect(t.signaling.sendRenegotiateRequest).toHaveBeenCalledTimes(3);
  });

  it("keeps asking when the connection asks again before the offer has settled", async () => {
    // The race the review found: the offer that answered the first request
    // did not cover the need, `negotiationneeded` fired again, and that event
    // arrived BEFORE the offer's own settling. The settling must not clear the
    // newer request.
    const t = callee(CallDirection.INCOMING);
    t.handlers["negotiation:needed"]({ peerId: "peer" });
    await jest.advanceTimersByTimeAsync(0);
    const asked = t.handler.pendingOfferRequest(); // noted as the offer comes in

    t.handlers["negotiation:needed"]({ peerId: "peer" }); // fires first
    await jest.advanceTimersByTimeAsync(0);
    t.handler.offerArrived(asked); // then the offer settles

    const before = t.signaling.sendRenegotiateRequest.mock.calls.length;
    await jest.advanceTimersByTimeAsync(3_500);
    expect(t.signaling.sendRenegotiateRequest.mock.calls.length).toBeGreaterThan(before);
  });

  it("is the caller's own renegotiation as before — it offers", async () => {
    const t = callee(CallDirection.OUTGOING);
    t.handlers["negotiation:needed"]({ peerId: "peer" });
    await jest.advanceTimersByTimeAsync(0);

    expect(t.renegotiate).toHaveBeenCalledTimes(1);
    expect(t.signaling.sendOffer).toHaveBeenCalledTimes(1);
    expect(t.signaling.sendRenegotiateRequest).not.toHaveBeenCalled();
  });
});
