/**
 * A muted party answering a newcomer's offer: the newcomer heard nothing from it once it unmuted, and the pair
 * renegotiated in a loop ("Renegotiation answer created" then "Negotiation
 * needed", dozens of times, until ICE dropped and the restarts began).
 *
 * The cause: a muted call has no microphone track, so WebRTCManager added an
 * audio transceiver of its own before the offer came. A remote offer's audio
 * section is matched only to a transceiver made by addTrack (JSEP), so that one
 * stayed unmatched: the answer refused to send audio, the unmute put the
 * microphone on the unmatched transceiver, and every stable state fired
 * negotiationneeded for it again.
 *
 * The REAL WebRTCManager over a fake RTCPeerConnection that associates as JSEP
 * does: an offer's section takes an unmatched addTrack transceiver of its kind,
 * or a new one that only receives.
 *
 * MUTATIONS (each fails the named case, on a Jest-mapped copy):
 *   - the placeholder added for an answering pair too           → "a muted answerer leaves no transceiver the offer cannot match"
 *   - openOfferedAudio not called before the answer             → "a muted answerer's answer sends audio, on the offer's own section"
 *   - meshPairs opens an answerer without answersFirstOffer     → "a mesh pair this phone answers is opened as an answering connection"
 */
jest.mock("expo-audio", () => ({
  getRecordingPermissionsAsync: async () => ({ status: "granted" }),
  requestRecordingPermissionsAsync: async () => ({ status: "granted" }),
}));
jest.mock("expo-image-picker", () => ({
  getCameraPermissionsAsync: async () => ({ status: "granted" }),
  requestCameraPermissionsAsync: async () => ({ status: "granted" }),
}));

type Kind = "audio" | "video";
interface FakeTransceiver {
  mid: string | null;
  madeByAddTrack: boolean;
  direction: string;
  stopped: boolean;
  receiver: { track: { kind: Kind } };
  sender: { track: { kind: Kind } | null };
}

/** An RTCPeerConnection reduced to what association needs. The SDP is the list of sections. */
class MockPeerConnection {
  transceivers: FakeTransceiver[] = [];
  signalingState = "stable";
  localDescription: { type: string; sdp: string } | null = null;
  addTrack(track: { kind: Kind }) {
    this.transceivers.push({
      mid: null,
      madeByAddTrack: true,
      direction: "sendrecv",
      stopped: false,
      receiver: { track: { kind: track.kind } },
      sender: { track },
    });
  }
  addTransceiver(kind: Kind, init: { direction: string }) {
    this.transceivers.push({
      mid: null,
      madeByAddTrack: false,
      direction: init.direction,
      stopped: false,
      receiver: { track: { kind } },
      sender: { track: null },
    });
  }
  getTransceivers() {
    return this.transceivers;
  }
  async setRemoteDescription(desc: { type: string; sdp: string }) {
    const kinds = JSON.parse(desc.sdp) as Kind[];
    kinds.forEach((kind, i) => {
      let t = this.transceivers.find(
        x => x.mid === null && x.madeByAddTrack && x.receiver.track.kind === kind,
      );
      if (!t) {
        t = {
          mid: null,
          madeByAddTrack: false,
          direction: "recvonly",
          stopped: false,
          receiver: { track: { kind } },
          sender: { track: null },
        };
        this.transceivers.push(t);
      }
      t.mid = String(i);
    });
    this.signalingState = "have-remote-offer";
  }
  async createAnswer() {
    const sections = this.transceivers
      .filter(t => t.mid !== null)
      .map(t => `${t.receiver.track.kind}:${t.direction}`);
    return { type: "answer", sdp: JSON.stringify(sections) };
  }
  async setLocalDescription(desc: { type: string; sdp: string }) {
    this.localDescription = desc;
    this.signalingState = "stable";
  }
  /** What JSEP's negotiation-needed check would say of an unmatched transceiver. */
  needsNegotiation() {
    return this.transceivers.some(t => !t.stopped && t.mid === null);
  }
}

jest.mock("react-native-webrtc", () => ({
  MediaStream: class {},
  RTCPeerConnection: jest.fn(() => new MockPeerConnection()),
  RTCSessionDescription: class {
    constructor(d: object) {
      Object.assign(this, d);
    }
  },
  RTCIceCandidate: class {},
  mediaDevices: {},
}));

import { WebRTCManager } from "@/calling/managers/WebRTCManager";
import { MeshPairs, type PairWebRTC } from "@/calling/mesh/meshPairs";

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
});

/** A manager whose call is muted: the camera's track only, the microphone freed. */
function mutedManager() {
  const webrtc = new WebRTCManager({ iceServers: [] } as never, "g1");
  const internals = webrtc as unknown as Record<string, unknown>;
  const video = { kind: "video", enabled: true };
  internals.localStream = {
    getTracks: () => [video],
    getAudioTracks: () => [],
    getVideoTracks: () => [video],
  };
  internals.mic = { isMuted: () => true };
  return webrtc;
}

const pcOf = (webrtc: WebRTCManager, peer: string) =>
  webrtc.getPeerConnection(peer) as unknown as MockPeerConnection;

const offer: RTCSessionDescriptionInit = { type: "offer", sdp: JSON.stringify(["audio", "video"]) };

it("a muted answerer leaves no transceiver the offer cannot match", async () => {
  const webrtc = mutedManager();
  await webrtc.createPeerConnection("d", { polite: true, answersFirstOffer: true });
  await webrtc.handleRemoteOffer("d", offer);
  const pc = pcOf(webrtc, "d");
  expect(pc.transceivers.map(t => t.mid)).toEqual(["1", "0"]);
  // Nothing left for negotiationneeded to fire on in every stable state: the loop.
  expect(pc.needsNegotiation()).toBe(false);
});

it("a muted answerer's answer sends audio, on the offer's own section", async () => {
  const webrtc = mutedManager();
  await webrtc.createPeerConnection("d", { polite: true, answersFirstOffer: true });
  const answer = await webrtc.handleRemoteOffer("d", offer);
  expect(JSON.parse(answer!.sdp!)).toEqual(["video:sendrecv", "audio:sendrecv"]);
  // The unmute puts the microphone on this sender (MicrophoneGate over audioSenders).
  const audio = pcOf(webrtc, "d").transceivers.find(t => t.receiver.track.kind === "audio")!;
  expect(audio.mid).not.toBeNull();
  expect(audio.direction).toBe("sendrecv");
});

it("a muted offerer still makes its own audio sender: its offer is the section", async () => {
  const webrtc = mutedManager();
  await webrtc.createPeerConnection("c", { polite: false });
  const pc = pcOf(webrtc, "c");
  expect(pc.transceivers.map(t => [t.receiver.track.kind, t.direction])).toEqual([
    ["video", "sendrecv"],
    ["audio", "sendrecv"],
  ]);
});

it("an answerer with a live microphone is left as addTrack matched it", async () => {
  const webrtc = new WebRTCManager({ iceServers: [] } as never, "g1");
  const internals = webrtc as unknown as Record<string, unknown>;
  const tracks = [
    { kind: "audio", enabled: true },
    { kind: "video", enabled: true },
  ];
  internals.localStream = {
    getTracks: () => tracks,
    getAudioTracks: () => [tracks[0]],
    getVideoTracks: () => [tracks[1]],
  };
  await webrtc.createPeerConnection("d", { polite: true, answersFirstOffer: true });
  const answer = await webrtc.handleRemoteOffer("d", offer);
  expect(JSON.parse(answer!.sdp!)).toEqual(["audio:sendrecv", "video:sendrecv"]);
  expect(pcOf(webrtc, "d").transceivers).toHaveLength(2);
});

it("a mesh pair this phone answers is opened as an answering connection", async () => {
  const created: Array<[string, unknown]> = [];
  const webrtc = {
    createPeerConnection: async (peer: string, opts: unknown) => {
      created.push([peer, opts]);
    },
    closePeerConnection: () => undefined,
    resetIceRestartAttempts: () => undefined,
  } as unknown as PairWebRTC;
  const pairs = new MeshPairs(() => webrtc, {
    changed: () => undefined,
    lost: () => undefined,
    restartDue: () => undefined,
    firstConnected: () => undefined,
  });
  await pairs.open("d", "answerer", 1);
  await pairs.open("c", "offerer", 1);
  expect(created).toEqual([
    ["d", { polite: true, answersFirstOffer: true }],
    ["c", { polite: false, answersFirstOffer: false }],
  ]);
  pairs.closeAll();
});
