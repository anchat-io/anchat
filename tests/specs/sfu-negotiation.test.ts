/**
 * A Space's connection to the SFU: the order its SDP steps run in, who gives
 * way when two offers cross, and who a peer's departure takes with it.
 *
 *  - Steps run one after another, in the order the socket delivered them: a
 *    candidate waits for the description in front of it.
 *  - When the SFU's offer crosses ours (it offers the room's tracks right
 *    after the welcome, the moment this device offers its own), this device
 *    never rolls back — on iOS that left a phone sending no audio — and the
 *    crossing is said, as is the SFU refusing our offer.
 *  - A device that reconnects is a new peer; its old peer's late departure
 *    does not take the person, their stream or their seat with it.
 *
 * The real SFUClient over a scripted RTCPeerConnection: native WebRTC does not
 * run under Node.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("@/calling/native/CallKeepService", () => ({
  getCallKeepService: () => ({ startCallMediaService: () => undefined }),
}));
// A session naming the account in the call: the SFU takes the participant's
// identity from its account_id.
const mockMeJwt = `h.${Buffer.from(JSON.stringify({ custom: { account_id: "me" } })).toString("base64url")}.s`;
jest.mock("@/auth/getAuthToken", () => ({ getAuthToken: async () => mockMeJwt }));
jest.mock("react-native-webrtc", () => ({
  MediaStream: class {},
  RTCPeerConnection: class {},
  RTCSessionDescription: class {
    constructor(init: object) {
      Object.assign(this, init);
    }
  },
  RTCIceCandidate: class {
    constructor(init: object) {
      Object.assign(this, init);
    }
  },
  mediaDevices: { getUserMedia: jest.fn() },
}));

import { logger } from "@/infrastructure/logger";
import { SFUClient } from "@/calling/managers/SFUClient";

type Description = { type: string; sdp: string };

/** Signaling states as JSEP moves them, every step asynchronous. */
class FakePeerConnection {
  signalingState = "stable";
  remoteDescription: Description | null = null;
  log: string[] = [];
  /** Hold setRemoteDescription until released, to let later steps queue up. */
  hold: Promise<void> | null = null;

  async createOffer() {
    this.log.push("createOffer");
    return { type: "offer", sdp: "local-offer" };
  }
  async createAnswer() {
    this.log.push("createAnswer");
    return { type: "answer", sdp: "local-answer" };
  }
  async setLocalDescription(d: Description) {
    this.log.push(`setLocal:${d.type}`);
    if (d.type === "offer") this.signalingState = "have-local-offer";
    else this.signalingState = "stable";
  }
  async setRemoteDescription(d: Description) {
    if (this.hold) await this.hold;
    if (d.type === "offer" && this.signalingState !== "stable") {
      throw new Error(`Called in wrong state: ${this.signalingState}`);
    }
    if (d.type === "answer" && this.signalingState !== "have-local-offer") {
      throw new Error(`Called in wrong state: ${this.signalingState}`);
    }
    this.log.push(`setRemote:${d.type}`);
    this.remoteDescription = d;
    this.signalingState = d.type === "offer" ? "have-remote-offer" : "stable";
  }
  async addIceCandidate(c: { candidate: string }) {
    this.log.push(`candidate:${c.candidate}`);
  }
  close() {}
}

function setup() {
  const sfu = new SFUClient("me", {} as never, "https://sfu.test");
  const internals = sfu as unknown as Record<string, any>;
  const pc = new FakePeerConnection();
  const sent: Array<{ type: string }> = [];
  internals.peerConnection = pc;
  internals.roomId = "room";
  internals.sendMessage = (m: { type: string }) => sent.push(m);
  internals.startVADMonitoring = () => undefined;
  const deliver = (type: string, data: unknown) => internals.handleMessage({ type, data });
  const settle = () => internals.negotiation as Promise<void>;
  return { sfu, internals, pc, sent, deliver, settle };
}

const said = (level: "info" | "warn" | "error", event: string) =>
  (logger[level] as jest.Mock).mock.calls.filter(c => c[0] === event);

beforeEach(() => jest.clearAllMocks());

describe("negotiation", () => {
  it("runs each step after the one before it, in the order they arrived", async () => {
    const { pc, deliver, settle, sent } = setup();
    let release!: () => void;
    pc.hold = new Promise(r => (release = r));

    deliver("offer", { sdp: "sfu-offer" });
    deliver("ice-candidate", { candidate: "c1", sdpMid: "0", sdpMLineIndex: 0 });
    await new Promise(r => setImmediate(r));
    // The description is still being set: the candidate has not jumped it.
    expect(pc.log).toEqual([]);

    release();
    await settle();
    expect(pc.log).toEqual(["setRemote:offer", "createAnswer", "setLocal:answer", "candidate:c1"]);
    expect(sent.map(m => m.type)).toEqual(["answer"]);
  });

  it("offers once after the welcome and takes the answer to it", async () => {
    const { pc, deliver, settle, sent } = setup();
    deliver("welcome", { peerId: "p-me", roomId: "room", participants: [] });
    deliver("answer", { sdp: "sfu-answer" });
    await settle();

    expect(sent.map(m => m.type)).toEqual(["offer"]);
    expect(pc.signalingState).toBe("stable");
    expect(pc.log).toEqual(["createOffer", "setLocal:offer", "setRemote:answer"]);
  });

  it("never rolls back when the SFU's offer crosses ours, and says so", async () => {
    const { pc, deliver, settle, sent } = setup();
    deliver("welcome", { peerId: "p-me", roomId: "room", participants: [] });
    deliver("offer", { sdp: "sfu-offer-existing-tracks" });
    await settle();

    expect(pc.log).not.toContain("setLocal:rollback");
    expect(pc.log).not.toContain("setRemote:offer");
    expect(pc.signalingState).toBe("have-local-offer");
    expect(sent.map(m => m.type)).toEqual(["offer"]);
    expect(said("warn", "sfu.offer_glare")).toHaveLength(1);

    // The SFU, having rolled its own back, answers ours and offers again.
    deliver("answer", { sdp: "sfu-answer" });
    deliver("offer", { sdp: "sfu-offer-again" });
    await settle();
    expect(pc.signalingState).toBe("stable");
    expect(sent.map(m => m.type)).toEqual(["offer", "answer"]);
  });

  it("names the SFU refusing our offer apart from every other error", async () => {
    const { deliver, settle } = setup();
    deliver("welcome", { peerId: "p-me", roomId: "room", participants: [] });
    await settle();
    deliver("error", { code: "offer_failed", message: "invalid state" });

    expect(said("error", "sfu.offer_refused")).toEqual([
      ["sfu.offer_refused", { signalingState: "have-local-offer", message: "invalid state" }],
    ]);
  });

  it("does not apply an answer to an offer this connection never made", async () => {
    const { pc, deliver, settle, sfu } = setup();
    const errors = jest.fn();
    sfu.on("error", errors);
    deliver("answer", { sdp: "stray" });
    await settle();

    expect(pc.log).toEqual([]);
    expect(said("warn", "sfu.answer_unexpected")).toHaveLength(1);
    expect(errors).not.toHaveBeenCalled();
  });

  it("drops what was queued for a connection a reconnect replaced", async () => {
    const { pc, internals, deliver, settle } = setup();
    let release!: () => void;
    pc.hold = new Promise(r => (release = r));
    deliver("offer", { sdp: "first" });
    deliver("ice-candidate", { candidate: "old", sdpMid: "0", sdpMLineIndex: 0 });
    await new Promise(r => setImmediate(r));

    const fresh = new FakePeerConnection();
    internals.peerConnection = fresh;
    release();
    await settle();

    expect(fresh.log).toEqual([]);
    expect(pc.log).not.toContain("candidate:old");
    expect(said("info", "sfu.negotiation_stale").length).toBeGreaterThan(0);
  });

  it("a step hung on a closed connection does not hold the next connection back", async () => {
    const { pc, internals, deliver, settle } = setup();
    internals.turnService = { getIceServers: async () => [] };
    pc.hold = new Promise(() => undefined); // never settles: its connection was closed under it
    deliver("offer", { sdp: "first" });
    deliver("ice-candidate", { candidate: "old", sdpMid: "0", sdpMLineIndex: 0 });
    internals.pendingCandidates.push({ candidate: "old-queued" });

    await internals.initializePeerConnection();
    const fresh = new FakePeerConnection();
    internals.peerConnection = fresh;
    expect(internals.pendingCandidates).toEqual([]);

    deliver("welcome", { peerId: "p-me", roomId: "room", participants: [] });
    await settle();
    expect(fresh.log).toEqual(["createOffer", "setLocal:offer"]);
  });

  it("reports a step that fails, and the steps after it still run", async () => {
    const { pc, deliver, settle, sfu } = setup();
    const errors = jest.fn();
    sfu.on("error", errors);
    pc.createAnswer = async () => {
      throw new Error("native refused");
    };
    deliver("offer", { sdp: "sfu-offer" });
    deliver("ice-candidate", { candidate: "c1", sdpMid: "0", sdpMLineIndex: 0 });
    await settle();

    expect(errors).toHaveBeenCalledWith(expect.objectContaining({ context: "handleOffer" }));
    expect(pc.log).toContain("candidate:c1");
  });

  // The SFU's offer arrived as the Space ended, the leave
  // closed the connection under it, and it was reported as a call error after
  // the call was already over.
  it("a step the leave cut short is the end of the call, not a call error", async () => {
    const { pc, deliver, settle, sfu, internals } = setup();
    const errors = jest.fn();
    sfu.on("error", errors);
    pc.createAnswer = async () => {
      internals.left = true; // leaveRoom ran while the offer was being answered
      throw new Error(
        "PeerConnection cannot create an answer in a state other than have-remote-offer",
      );
    };
    deliver("offer", { sdp: "sfu-offer" });
    await settle();

    // MUTATION: without the leave check the step is emitted as an error.
    expect(errors).not.toHaveBeenCalled();
    expect(said("info", "sfu.negotiation_cut_by_leave")).toHaveLength(1);
    expect(said("error", "sfu.negotiation_failed")).toHaveLength(0);
  });

  it("a step still queued when the call ended is dropped, said", async () => {
    const { pc, deliver, settle, internals } = setup();
    internals.left = true;
    deliver("offer", { sdp: "sfu-offer" });
    await settle();

    // MUTATION: without the check the queued offer is applied to a closed call.
    expect(pc.log).toEqual([]);
    expect(said("info", "sfu.negotiation_after_leave")).toHaveLength(1);
  });
});

describe("peers", () => {
  const stream = (id: string) => ({ id, getAudioTracks: () => [], getVideoTracks: () => [] });
  const track = (kind: string) => ({ kind, id: `${kind}-x` });

  function inRoom() {
    const t = setup();
    const left = jest.fn();
    const streams = jest.fn();
    t.sfu.on("participant:left", left);
    t.sfu.on("remote:stream", streams);
    t.deliver("welcome", {
      peerId: "p-me",
      roomId: "room",
      participants: [{ peerId: "p-bob-1", userId: "bob" }],
    });
    const receive = (peerId: string, kind = "audio") =>
      t.internals.receiveTrack(peerId, stream(peerId), track(kind));
    return { ...t, left, streams, receive };
  }

  it("shows a peer's media as the person the SFU says it is", () => {
    const { receive, streams, sfu } = inRoom();
    receive("p-bob-1");
    expect(streams).toHaveBeenLastCalledWith({
      participantId: "bob",
      stream: expect.objectContaining({ id: "p-bob-1" }),
    });
    expect(sfu.getRemoteStreams().get("bob")?.id).toBe("p-bob-1");
  });

  it("a reconnected device's old peer leaving late takes nothing with it", () => {
    const { deliver, receive, left, sfu } = inRoom();
    receive("p-bob-1");
    // Bob's phone dropped and came back: a new peer, then the old one's goodbye.
    deliver("participant-joined", { participant: { peerId: "p-bob-2", userId: "bob" } });
    receive("p-bob-2");
    deliver("participant-left", { peerId: "p-bob-1" });

    expect(left).not.toHaveBeenCalled();
    expect(sfu.getRemoteStreams().get("bob")?.id).toBe("p-bob-2");
  });

  it("the person leaves with their last peer", () => {
    const { deliver, receive, left, sfu } = inRoom();
    receive("p-bob-1");
    deliver("participant-left", { peerId: "p-bob-1" });

    expect(left).toHaveBeenCalledWith({ participantId: "bob" });
    expect(sfu.getRemoteStreams().has("bob")).toBe(false);
  });

  it("a person on two devices stays shown by the other one", () => {
    const { deliver, receive, left, streams, sfu } = inRoom();
    deliver("participant-joined", { participant: { peerId: "p-bob-2", userId: "bob" } });
    receive("p-bob-2");
    receive("p-bob-1");
    deliver("participant-left", { peerId: "p-bob-1" });

    expect(left).not.toHaveBeenCalled();
    expect(sfu.getRemoteStreams().get("bob")?.id).toBe("p-bob-2");
    expect(streams).toHaveBeenLastCalledWith({
      participantId: "bob",
      stream: expect.objectContaining({ id: "p-bob-2" }),
    });
  });

  it("a person whose shown device left, with no other stream yet, is not left on a dead stream", () => {
    const { deliver, receive, left, sfu } = inRoom();
    const removed = jest.fn();
    sfu.on("remote:stream_removed", removed);
    receive("p-bob-1");
    deliver("participant-joined", { participant: { peerId: "p-bob-2", userId: "bob" } });
    deliver("participant-left", { peerId: "p-bob-1" });

    expect(left).not.toHaveBeenCalled();
    expect(removed).toHaveBeenCalledWith({ participantId: "bob" });
    expect(sfu.getRemoteStreams().has("bob")).toBe(false);
  });

  it("guesses at no one for a track from a peer the SFU never named", () => {
    const { receive, streams } = inRoom();
    receive("p-stranger");
    expect(streams).not.toHaveBeenCalled();
    expect(said("error", "sfu.track_from_unknown_peer")).toHaveLength(1);
  });

  it("after a reconnect, someone who left meanwhile is gone, and old streams are dropped", () => {
    const { deliver, receive, left, sfu } = inRoom();
    const removed = jest.fn();
    sfu.on("remote:stream_removed", removed);
    deliver("participant-joined", { participant: { peerId: "p-ann-1", userId: "ann" } });
    receive("p-bob-1");
    receive("p-ann-1");

    // This device reconnects; Ann left while it was away.
    deliver("welcome", {
      peerId: "p-me-2",
      roomId: "room",
      participants: [{ peerId: "p-bob-1", userId: "bob" }],
    });

    expect(left).toHaveBeenCalledWith({ participantId: "ann" });
    expect(left).not.toHaveBeenCalledWith({ participantId: "bob" });
    expect(sfu.getRemoteStreams().size).toBe(0);
    // The streams of the closed connection are taken off screen, not left.
    expect(removed.mock.calls.map(c => c[0].participantId).sort()).toEqual(["ann", "bob"]);
  });
});
