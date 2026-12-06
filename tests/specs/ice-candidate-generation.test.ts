/**
 * Every candidate the SFU sends is judged against the remote
 * description it would be added to. A candidate of an earlier ICE generation is
 * dropped by name (info); one of the current generation that the native side
 * refuses is the defect (warn, with the fields that name it). The queue is
 * judged at flush time, against the description just set.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("@/calling/native/CallKeepService", () => ({
  getCallKeepService: () => ({ startCallMediaService: () => undefined }),
}));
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
import {
  candidateUfrag,
  judgeCandidate,
  remoteUfragFor,
} from "@/calling/managers/iceCandidateGeneration";

const sdpWith = (audioUfrag: string, videoUfrag: string | null, sessionUfrag?: string) =>
  [
    "v=0",
    "o=- 1 2 IN IP4 127.0.0.1",
    "s=-",
    ...(sessionUfrag ? [`a=ice-ufrag:${sessionUfrag}`] : []),
    "m=audio 9 UDP/TLS/RTP/SAVPF 111",
    "a=mid:0",
    `a=ice-ufrag:${audioUfrag}`,
    "m=video 9 UDP/TLS/RTP/SAVPF 96",
    "a=mid:1",
    ...(videoUfrag ? [`a=ice-ufrag:${videoUfrag}`] : []),
    "",
  ].join("\r\n");

const line = (ufrag?: string) =>
  `candidate:1 1 udp 2130706431 10.0.0.1 5000 typ host${ufrag ? ` generation 0 ufrag ${ufrag}` : ""}`;

class FakePeerConnection {
  signalingState = "stable";
  remoteDescription: { type: string; sdp: string } | null = null;
  added: string[] = [];
  addedAt: Array<{ sdpMid: unknown; sdpMLineIndex: unknown }> = [];
  refuse = false;
  async createAnswer() {
    return { type: "answer", sdp: "local-answer" };
  }
  async setLocalDescription() {
    this.signalingState = "stable";
  }
  async setRemoteDescription(d: { type: string; sdp: string }) {
    this.remoteDescription = d;
    this.signalingState = d.type === "answer" ? "stable" : "have-remote-offer";
  }
  async addIceCandidate(c: { candidate: string; sdpMid?: unknown; sdpMLineIndex?: unknown }) {
    if (this.refuse) throw new Error("Error processing ICE candidate");
    this.added.push(c.candidate);
    this.addedAt.push({ sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex });
  }
  close() {}
}

function setup() {
  const sfu = new SFUClient("me", {} as never, "https://sfu.test");
  const internals = sfu as unknown as Record<string, any>;
  const pc = new FakePeerConnection();
  internals.peerConnection = pc;
  internals.roomId = "room";
  internals.sendMessage = () => undefined;
  internals.startVADMonitoring = () => undefined;
  const deliver = (type: string, data: unknown) => internals.handleMessage({ type, data });
  const settle = () => internals.negotiation as Promise<void>;
  return { pc, deliver, settle };
}

const said = (level: "info" | "warn", event: string) =>
  (logger[level] as jest.Mock).mock.calls.filter(c => c[0] === event);

beforeEach(() => jest.clearAllMocks());

describe("reading the generation", () => {
  it("reads the ufrag from the init field or the line, and says null when there is none", () => {
    expect(candidateUfrag({ candidate: line("abcd"), usernameFragment: "zzzz" })).toBe("zzzz");
    expect(candidateUfrag({ candidate: line("abcd") })).toBe("abcd");
    expect(candidateUfrag({ candidate: line() })).toBeNull();
  });

  it("reads the remote ufrag of the m-line by mid, then index, then the session", () => {
    const sdp = sdpWith("AAAA", "BBBB");
    expect(remoteUfragFor(sdp, "1", null)).toBe("BBBB");
    expect(remoteUfragFor(sdp, null, 0)).toBe("AAAA");
    expect(remoteUfragFor(sdp, "nope", 0)).toBeNull(); // a mid that is named is looked up by mid only
    expect(remoteUfragFor(sdpWith("AAAA", null, "SESS"), "1", 1)).toBe("SESS");
    expect(remoteUfragFor(sdpWith("AAAA", null), "1", 1)).toBeNull();
  });

  it("judges a candidate without a ufrag by mid only", () => {
    expect(judgeCandidate({ candidate: line(), sdpMid: "0" }, sdpWith("AAAA", "BBBB"))).toEqual({
      verdict: "current",
      ufrag: null,
      currentUfrag: "AAAA",
      remoteMids: ["0", "1"],
    });
  });
});

describe("candidates against the remote description", () => {
  it("drops a candidate of an earlier generation by name, and adds the current one", async () => {
    const { pc, deliver, settle } = setup();
    deliver("offer", { sdp: sdpWith("NEW1", "NEW1") });
    deliver("ice-candidate", { candidate: line("OLD1"), sdpMid: "0", sdpMLineIndex: 0 });
    deliver("ice-candidate", { candidate: line("NEW1"), sdpMid: "0", sdpMLineIndex: 0 });
    await settle();
    expect(pc.added).toEqual([line("NEW1")]);
    expect(said("info", "sfu.candidate_stale")).toEqual([
      [
        "sfu.candidate_stale",
        { ufrag: "OLD1", current_ufrag: "NEW1", mid: "0", signalingState: "stable" },
      ],
    ]);
    expect(said("warn", "sfu.candidate_refused")).toEqual([]);
  });

  it("judges a queued candidate against the description set at flush, not at queueing", async () => {
    const { pc, deliver, settle } = setup();
    // Queued before any description: it was current for the first generation only.
    deliver("ice-candidate", { candidate: line("GEN1"), sdpMid: "0", sdpMLineIndex: 0 });
    deliver("offer", { sdp: sdpWith("GEN2", "GEN2") });
    await settle();
    expect(pc.added).toEqual([]);
    expect(said("info", "sfu.candidate_stale")[0][1]).toEqual({
      ufrag: "GEN1",
      current_ufrag: "GEN2",
      mid: "0",
      signalingState: "have-remote-offer",
    });
  });

  it("names a refused candidate of the current generation, with the fields", async () => {
    const { pc, deliver, settle } = setup();
    deliver("ice-candidate", { candidate: line("GEN1"), sdpMid: "1", sdpMLineIndex: 1 });
    pc.refuse = true;
    deliver("offer", { sdp: sdpWith("GEN1", "GEN1") });
    await settle();
    expect(said("info", "sfu.candidate_stale")).toEqual([]);
    expect(said("warn", "sfu.candidate_refused")).toEqual([
      [
        "sfu.candidate_refused",
        {
          error: "Error: Error processing ICE candidate",
          queued: true,
          ufrag: "GEN1",
          current_ufrag: "GEN1",
          mid: "1",
          mLineIndex: 1,
          remote_mids: ["0", "1"],
          signalingState: "have-remote-offer",
        },
      ],
    ]);
  });

  it("a candidate with no ufrag is judged by mid only and logs ufrag null", async () => {
    const { pc, deliver, settle } = setup();
    deliver("offer", { sdp: sdpWith("GEN1", "GEN1") });
    pc.refuse = true;
    deliver("ice-candidate", { candidate: line(), sdpMid: "0", sdpMLineIndex: 0 });
    await settle();
    const [, fields] = said("warn", "sfu.candidate_refused")[0];
    expect(fields).toMatchObject({ ufrag: null, current_ufrag: "GEN1", mid: "0", queued: false });
    expect(said("info", "sfu.candidate_stale")).toEqual([]);
  });
});

describe("a candidate named for an m-line this description lacks", () => {
  /** Our offer's answer: our mids 0/1, one BUNDLE transport. */
  const ours = (ufrag: string, bundle = true) =>
    [
      "v=0",
      "o=- 1 2 IN IP4 127.0.0.1",
      "s=-",
      ...(bundle ? ["a=group:BUNDLE 0 1"] : []),
      "m=audio 9 UDP/TLS/RTP/SAVPF 111",
      "a=mid:0",
      `a=ice-ufrag:${ufrag}`,
      "m=video 9 UDP/TLS/RTP/SAVPF 96",
      "a=mid:1",
      `a=ice-ufrag:${ufrag}`,
      "",
    ].join("\r\n");
  /** The SFU's offer, which glare set aside: ITS mids sfu0/sfu1. */
  const theirs = (ufrag: string) =>
    ours(ufrag)
      .replace(/a=mid:0/, "a=mid:sfu0")
      .replace(/a=mid:1/, "a=mid:sfu1")
      .replace("BUNDLE 0 1", "BUNDLE sfu0 sfu1");

  /** Glare, then our offer's answer; the SFU's candidates meet it queued. */
  async function glare(answerUfrag: string, setAsideUfrag: string, bundle = true) {
    const t = setup();
    t.pc.signalingState = "have-local-offer";
    t.deliver("offer", { sdp: theirs(setAsideUfrag) });
    t.deliver("ice-candidate", {
      candidate: line(setAsideUfrag),
      sdpMid: "sfu1",
      sdpMLineIndex: null,
    });
    t.deliver("answer", { sdp: ours(answerUfrag, bundle) });
    await t.settle();
    return t;
  }

  it("the same transport (same ufrag) is added to the first bundled m-line, said", async () => {
    const { pc } = await glare("SAME", "SAME");
    expect(pc.added).toEqual([line("SAME")]);
    expect(pc.addedAt).toEqual([{ sdpMid: "0", sdpMLineIndex: 0 }]);
    expect(said("info", "sfu.candidate_remapped")).toEqual([
      ["sfu.candidate_remapped", { from_mid: "sfu1", to_mid: "0" }],
    ]);
    expect(said("warn", "sfu.candidate_refused")).toEqual([]);
  });

  it("another ufrag is a candidate for the offer we set aside: dropped, named for it", async () => {
    const { pc } = await glare("OURS", "THEIRS");
    expect(pc.added).toEqual([]);
    expect(said("info", "sfu.candidate_set_aside")).toEqual([
      [
        "sfu.candidate_set_aside",
        {
          mid: "sfu1",
          ufrag: "THEIRS",
          remote_mids: ["0", "1"],
          bundle_ufrag: "OURS",
          signalingState: "stable",
        },
      ],
    ]);
  });

  it("another ufrag with no set-aside offer on record is an unknown mid", async () => {
    const t = setup();
    t.pc.signalingState = "have-local-offer";
    t.deliver("answer", { sdp: ours("OURS") });
    await t.settle();
    t.deliver("ice-candidate", { candidate: line("OTHER"), sdpMid: "sfu1", sdpMLineIndex: 1 });
    await t.settle();
    expect(t.pc.added).toEqual([]);
    expect(said("info", "sfu.candidate_unknown_mid")[0][1]).toMatchObject({
      mid: "sfu1",
      ufrag: "OTHER",
      remote_mids: ["0", "1"],
      bundle_ufrag: "OURS",
    });
  });

  it("with no BUNDLE group even the same ufrag is not remapped", async () => {
    const { pc } = await glare("SAME", "SAME", false);
    expect(pc.added).toEqual([]);
    expect(said("info", "sfu.candidate_remapped")).toEqual([]);
    expect(said("info", "sfu.candidate_set_aside")[0][1]).toMatchObject({ bundle_ufrag: null });
  });

  it("a candidate with no ufrag cannot be shown to be ours: dropped, ufrag null", async () => {
    const t = setup();
    t.pc.signalingState = "have-local-offer";
    t.deliver("answer", { sdp: ours("OURS") });
    await t.settle();
    t.deliver("ice-candidate", { candidate: line(), sdpMid: "sfu1", sdpMLineIndex: null });
    await t.settle();
    expect(t.pc.added).toEqual([]);
    expect(said("info", "sfu.candidate_unknown_mid")[0][1]).toMatchObject({ ufrag: null });
  });

  it("a refusal names the remote description's mids", async () => {
    const t = setup();
    t.pc.signalingState = "have-local-offer";
    t.deliver("answer", { sdp: ours("OURS") });
    await t.settle();
    t.pc.refuse = true;
    t.deliver("ice-candidate", { candidate: line("OURS"), sdpMid: "1", sdpMLineIndex: 1 });
    await t.settle();
    expect(said("warn", "sfu.candidate_refused")[0][1]).toMatchObject({ remote_mids: ["0", "1"] });
  });
});
