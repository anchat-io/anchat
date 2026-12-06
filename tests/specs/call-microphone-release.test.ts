/**
 * A mute releases the microphone; an unmute captures it again. Muting used to
 * set `track.enabled = false` and leave the capture open,
 * so the OS privacy indicator (Android's green dot, iOS's orange one) stayed lit
 * while the person believed nothing listened.
 *
 * Held here, on the one gate both call kinds use (MicrophoneGate) and on the two
 * places that wire it (SFUClient, CallManager):
 *  - a mute takes the track off the sender (replaceTrack(null)) and frees the
 *    capture (stop + release); the stream keeps no audio track;
 *  - an unmute captures with the call's constraints and puts the new track on
 *    the same sender, logging the time it took;
 *  - mute -> unmute -> mute fast: one capture at most, the late one is released
 *    and never attached;
 *  - a capture that finishes after the call ended is released;
 *  - a refused unmute (permission, or the capture) leaves the call muted and
 *    says so by name; the CallManager puts the state back to muted and emits
 *    call:error carrying the permission reason;
 *  - a muted call that connects again (SFU reconnect, 1:1 peer) still gets an
 *    audio sender for the unmute to use.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("@/calling/native/CallKeepService", () => ({
  getCallKeepService: () => ({ startCallMediaService: () => undefined }),
}));
jest.mock("react-native-incall-manager", () => ({}));
jest.mock("@/infrastructure/permissions", () => ({ obtain: jest.fn() }));
const mockCapture = jest.fn();
jest.mock("@/calling/media/microphoneCapture", () => ({
  setMicrophoneCaptureEnabled: (...a: unknown[]) => mockCapture(...a),
}));
const mockGetUserMedia = jest.fn();
jest.mock("react-native-webrtc", () => ({
  MediaStream: class {},
  RTCPeerConnection: class {},
  RTCSessionDescription: class {},
  RTCIceCandidate: class {},
  RTCRtpSender: class {},
  mediaDevices: { getUserMedia: (...a: unknown[]) => mockGetUserMedia(...a) },
}));

import { logger } from "@/infrastructure/logger";
import { MicrophoneGate, type MicrophoneHost } from "@/calling/media/microphoneGate";
import { CallMediaAfterEndError } from "@/calling/media/releaseLocalStream";
import { SFUClient } from "@/calling/managers/SFUClient";
import { CallManager } from "@/calling/managers/CallManager";

let trackSeq = 0;
function track() {
  const t = {
    id: `t${++trackSeq}`,
    kind: "audio",
    readyState: "live",
    stop: jest.fn(() => {
      t.readyState = "ended";
    }),
    release: jest.fn(),
  };
  return t;
}
type Track = ReturnType<typeof track>;

function streamOf(initial: Track[]) {
  const tracks = [...initial];
  return {
    getAudioTracks: () => tracks.filter(t => t.readyState === "live" || tracks.includes(t)),
    getTracks: () => [...tracks],
    getVideoTracks: () => [] as Track[],
    addTrack: jest.fn((t: Track) => tracks.push(t)),
    removeTrack: jest.fn((t: Track) => {
      const i = tracks.indexOf(t);
      if (i >= 0) tracks.splice(i, 1);
    }),
    release: jest.fn(),
  };
}

function sender(initial: Track | null) {
  const params = { encodings: [{ active: true }] };
  const s: {
    track: Track | null;
    replaceTrack: jest.Mock;
    getParameters: () => typeof params;
    setParameters: jest.Mock;
  } = {
    track: initial,
    replaceTrack: jest.fn(async (t: Track | null) => {
      s.track = t;
    }),
    getParameters: () => JSON.parse(JSON.stringify(params)),
    setParameters: jest.fn(async (p: typeof params) => {
      params.encodings = p.encodings;
    }),
  };
  return s;
}

/** A capture wrapper: getUserMedia's answer, its own stream with one track. */
function capture() {
  const t = track();
  const wrapper = {
    getAudioTracks: () => [t],
    getTracks: () => [t],
    release: jest.fn(),
  };
  return { t, wrapper };
}

function setup(opts: { stopsDeviceModule?: boolean } = {}) {
  const first = track();
  const stream = streamOf([first]);
  const s = sender(first);
  const state = { over: false, permission: jest.fn(async () => undefined) };
  const host: MicrophoneHost = {
    engine: "sfu",
    callId: () => "c1",
    stream: () => stream as never,
    isOver: () => state.over,
    audioSenders: () => [s as never],
    constraints: () => ({ echoCancellation: true }),
    ensurePermission: () => state.permission(),
    stopsDeviceModule: opts.stopsDeviceModule ?? true,
  };
  const gate = new MicrophoneGate(host);
  return { gate, stream, s, first, state, host };
}

/** Let the gate's steps run until the capture has been asked for. */
async function untilCapturing() {
  for (let i = 0; i < 20 && mockGetUserMedia.mock.calls.length === 0; i++) await Promise.resolve();
  expect(mockGetUserMedia).toHaveBeenCalled();
}

beforeEach(() => {
  jest.resetAllMocks();
  mockCapture.mockResolvedValue({ applied: true, platform: "android" });
  trackSeq = 0;
});

describe("mute releases the microphone", () => {
  it("takes the track off the sender, frees the capture and keeps no audio track", async () => {
    const { gate, stream, s, first } = setup();
    await gate.setMuted(true);

    expect(s.replaceTrack).toHaveBeenCalledWith(null);
    expect(s.track).toBeNull();
    expect(first.stop).toHaveBeenCalled();
    // The native half: stop() alone only mutes (releaseLocalStream.ts).
    expect(first.release).toHaveBeenCalled();
    expect(stream.getTracks()).toHaveLength(0);
    expect(logger.info).toHaveBeenCalledWith("call.mic_released", { callId: "c1", engine: "sfu" });
    // MUTATION: a mute that only disables the track would leave replaceTrack and release uncalled.
  });

  it("frees the capture even when the sender refuses to let go, and says so", async () => {
    const { gate, s, first } = setup();
    s.replaceTrack.mockImplementation(async () => undefined); // react-native-webrtc's quiet return
    await expect(gate.setMuted(true)).rejects.toThrow(/not taken off the sender/);
    expect(first.release).toHaveBeenCalled();
  });
});

describe("unmute captures again", () => {
  it("asks for the call's constraints, puts the track on the same sender and logs the time", async () => {
    const { gate, stream, s } = setup();
    await gate.setMuted(true);
    const c = capture();
    mockGetUserMedia.mockResolvedValueOnce(c.wrapper);

    await gate.setMuted(false);

    expect(mockGetUserMedia).toHaveBeenCalledWith({
      audio: { echoCancellation: true },
      video: false,
    });
    expect(s.track).toBe(c.t);
    expect(stream.getTracks()).toEqual([c.t]);
    // The wrapper only: releasing its tracks would free what the call just took.
    expect(c.wrapper.release).toHaveBeenCalledWith(false);
    expect(c.wrapper.release).not.toHaveBeenCalledWith();
    expect(logger.info).toHaveBeenCalledWith(
      "call.mic_reacquired",
      expect.objectContaining({ callId: "c1", ms: expect.any(Number) }),
    );
  });

  it("a toggle pair made at once captures nothing: the overtaken step does not start", async () => {
    const { gate } = setup();
    await gate.setMuted(true);
    const unmute = gate.setMuted(false);
    const mute = gate.setMuted(true);
    await Promise.all([unmute, mute]);
    expect(mockGetUserMedia).not.toHaveBeenCalled();
  });

  it("does not capture twice when the microphone is already live", async () => {
    const { gate } = setup();
    await gate.setMuted(false);
    expect(mockGetUserMedia).not.toHaveBeenCalled();
  });
});

describe("rapid toggles", () => {
  it("mute -> unmute -> mute: one capture at most, the late one released and never attached", async () => {
    const { gate, stream, s } = setup();
    await gate.setMuted(true);

    const c = capture();
    let grant!: (v: unknown) => void;
    mockGetUserMedia.mockReturnValueOnce(new Promise(r => (grant = r)));

    const unmute = gate.setMuted(false);
    await untilCapturing();
    const mute = gate.setMuted(true); // before the capture is granted
    grant(c.wrapper);
    await Promise.all([unmute, mute]);

    expect(mockGetUserMedia).toHaveBeenCalledTimes(1);
    expect(c.t.stop).toHaveBeenCalled();
    // releaseLocalStream: stop() on each track, then the stream's release() (native).
    expect(c.wrapper.release).toHaveBeenCalledWith();
    expect(stream.addTrack).not.toHaveBeenCalled();
    expect(s.track).toBeNull();
    expect(gate.isMuted()).toBe(true);
    // MUTATION: without the epoch check the late capture is attached after the mute.
  });

  it("unmute -> mute -> unmute: the first capture is released, the last one is the call's", async () => {
    const { gate, s } = setup();
    await gate.setMuted(true);
    const a = capture();
    const b = capture();
    let grantA!: (v: unknown) => void;
    mockGetUserMedia
      .mockReturnValueOnce(new Promise(r => (grantA = r)))
      .mockResolvedValueOnce(b.wrapper);

    const p1 = gate.setMuted(false);
    await untilCapturing();
    const p2 = gate.setMuted(true);
    const p3 = gate.setMuted(false);
    grantA(a.wrapper);
    await Promise.all([p1, p2, p3]);

    expect(a.wrapper.release).toHaveBeenCalledWith();
    expect(s.track).toBe(b.t);
    expect(b.wrapper.release).not.toHaveBeenCalledWith();
  });
});

describe("the call ended", () => {
  it("releases a capture that finishes after the end and attaches nothing", async () => {
    const { gate, stream, s, state } = setup();
    await gate.setMuted(true);
    const c = capture();
    let grant!: (v: unknown) => void;
    mockGetUserMedia.mockReturnValueOnce(new Promise(r => (grant = r)));

    const unmute = gate.setMuted(false);
    await untilCapturing();
    state.over = true;
    grant(c.wrapper);
    await unmute; // nothing failed: the end is not an error

    // releaseLocalStream: stop() on each track, then the stream's release() (native).
    expect(c.wrapper.release).toHaveBeenCalledWith();
    expect(stream.addTrack).not.toHaveBeenCalled();
    expect(s.track).toBeNull();
  });

  it("starts nothing once the call is over", async () => {
    const { gate, state } = setup();
    state.over = true;
    await gate.setMuted(true);
    await gate.setMuted(false);
    expect(mockGetUserMedia).not.toHaveBeenCalled();
  });

  it("CallMediaAfterEndError is the end, not a failure", async () => {
    const { gate, state } = setup();
    await gate.setMuted(true);
    state.permission.mockRejectedValueOnce(new CallMediaAfterEndError());
    await expect(gate.setMuted(false)).resolves.toBeUndefined();
  });
});

describe("a refused unmute", () => {
  it("keeps the call muted when the permission is gone, with the permission's reason", async () => {
    const { gate, s } = setup();
    await gate.setMuted(true);
    const denied = Object.assign(new Error("Microphone permission denied"), {
      reason: "media_permission_denied",
      media: "microphone",
    });
    const { state } = { state: null };
    void state;
    (gate as unknown as { host: MicrophoneHost }).host.ensurePermission = async () => {
      throw denied;
    };

    await expect(gate.setMuted(false)).rejects.toBe(denied);
    expect(gate.isMuted()).toBe(true);
    expect(mockGetUserMedia).not.toHaveBeenCalled();
    expect(s.track).toBeNull();
  });

  it("names a capture the OS refuses and keeps the call muted", async () => {
    const { gate } = setup();
    await gate.setMuted(true);
    mockGetUserMedia.mockRejectedValueOnce(
      Object.assign(new Error("Permission denied"), { name: "SecurityError" }),
    );

    await expect(gate.setMuted(false)).rejects.toMatchObject({
      reason: "media_permission_denied",
      media: "microphone",
    });
    expect(gate.isMuted()).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      "call.mic_reacquire_refused",
      expect.objectContaining({ reason: "media_permission_denied" }),
    );
  });

  it("does not report a refusal a newer mute has already overtaken", async () => {
    const { gate } = setup();
    await gate.setMuted(true);
    let refuse!: (e: unknown) => void;
    mockGetUserMedia.mockReturnValueOnce(new Promise((_, r) => (refuse = r)));
    const unmute = gate.setMuted(false);
    await untilCapturing();
    const mute = gate.setMuted(true);
    refuse(Object.assign(new Error("Permission denied"), { name: "SecurityError" }));
    await expect(Promise.all([unmute, mute])).resolves.toBeDefined();
    expect(gate.isMuted()).toBe(true);
  });
});

describe("a muted call that connects again", () => {
  it("SFU reconnect adds an audio sender in the room's stream when muted", () => {
    const sfu = new SFUClient("me", {} as never, "https://sfu.test");
    const internals = sfu as unknown as Record<string, any>;
    const addTransceiver = jest.fn();
    const stream = streamOf([]);
    internals.localStream = stream;
    internals.peerConnection = { addTrack: jest.fn(), addTransceiver };
    void sfu.setMuted(true);

    internals.attachLocalTracks();

    // MUTATION: no stopped encoding — a sender with no track is never muted by
    // one, and the device module's recording went out on it.
    expect(addTransceiver).toHaveBeenCalledWith("audio", {
      direction: "sendrecv",
      streams: [stream],
      sendEncodings: [{ active: false }],
    });
  });

  it("SFU reconnect adds none when the microphone is live", () => {
    const sfu = new SFUClient("me", {} as never, "https://sfu.test");
    const internals = sfu as unknown as Record<string, any>;
    const addTransceiver = jest.fn();
    const stream = streamOf([track()]);
    internals.localStream = stream;
    internals.peerConnection = { addTrack: jest.fn(), addTransceiver };

    internals.attachLocalTracks();

    expect(addTransceiver).not.toHaveBeenCalled();
  });
});

describe("CallManager: the person's state follows the microphone", () => {
  function fakeManager(setMuted: jest.Mock) {
    const emitted: Array<[string, any]> = [];
    const sent = jest.fn(async () => undefined);
    const self = {
      sfuClient: { setMuted },
      webrtcManager: null,
      signaling: { sendMediaState: sent },
      config: { userId: "me" },
      isLive: () => true,
      emit: (name: string, payload: unknown) => emitted.push([name, payload]),
    };
    const call = {
      callId: "c1",
      conversationId: "g1",
      state: "CONNECTED",
      isLocalAudioMuted: false,
    };
    return { self, call, emitted, sent };
  }
  const settle = (self: object, call: object, muted: boolean) =>
    (
      CallManager.prototype as unknown as Record<string, (...args: unknown[]) => unknown>
    ).settleMicrophone.call(self, call, muted);

  it("a refused unmute puts the call back to muted, tells the peers and emits the permission error", async () => {
    const denied = Object.assign(new Error("Microphone permission denied"), {
      reason: "media_permission_denied",
      media: "microphone",
    });
    const m = fakeManager(jest.fn(async () => Promise.reject(denied)));
    settle(m.self, m.call, false);
    await new Promise(r => setImmediate(r));

    expect(m.call.isLocalAudioMuted).toBe(true);
    expect(m.sent).toHaveBeenCalledWith(expect.objectContaining({ isAudioMuted: true }));
    const err = m.emitted.find(([n]) => n === "call:error");
    expect(err?.[1].error).toBe(denied);
    expect(m.emitted.some(([n]) => n === "call:state_changed")).toBe(true);
    // MUTATION: swallowing the rejection leaves an unmuted call with a dead microphone.
  });

  it("says nothing about an unmute that was overtaken by the end of the call", async () => {
    const m = fakeManager(jest.fn(async () => Promise.reject(new CallMediaAfterEndError())));
    settle(m.self, m.call, false);
    await new Promise(r => setImmediate(r));
    expect(m.emitted).toEqual([]);
    expect(m.call.isLocalAudioMuted).toBe(false);
  });
});

describe("the OS microphone indicator", () => {
  it("a mute stops the native capture after the track is freed, once", async () => {
    const { gate, first } = setup();
    const order: string[] = [];
    first.release.mockImplementation(() => order.push("track-released"));
    mockCapture.mockImplementation(async (enabled: boolean) => {
      order.push(`capture-${enabled}`);
      return { applied: true, platform: "android" };
    });
    await gate.setMuted(true);
    await gate.setMuted(true);

    expect(order).toEqual(["track-released", "capture-false"]);
    expect(logger.info).toHaveBeenCalledWith("call.mic_capture", {
      callId: "c1",
      engine: "sfu",
      enabled: false,
      platform: "android",
      applied: true,
    });
    // MUTATION: a gate that never calls the native method leaves the order empty of capture-false.
  });

  it("an unmute enables the native capture BEFORE the track is asked for", async () => {
    const { gate } = setup();
    await gate.setMuted(true);
    const order: string[] = [];
    mockCapture.mockImplementation(async (enabled: boolean) => {
      order.push(`capture-${enabled}`);
      return { applied: true, platform: "android" };
    });
    mockGetUserMedia.mockImplementation(async () => {
      order.push("get-user-media");
      return capture().wrapper;
    });
    await gate.setMuted(false);
    expect(order).toEqual(["capture-true", "get-user-media"]);
  });

  it("a mute stops the send stream and an unmute starts it AFTER the track is on the sender", async () => {
    // Re-enabling the recording under a stream that never
    // stopped left the device module uninitialised (no `initRecording`), and
    // the microphone stayed off. The stream's start is what initialises it.
    const { gate, s } = setup();
    await gate.setMuted(true);
    expect(s.getParameters().encodings.every(e => e.active === false)).toBe(true);
    const order: string[] = [];
    s.replaceTrack.mockImplementation(async (t: Track | null) => {
      s.track = t;
      order.push(t ? "track-on" : "track-off");
    });
    mockGetUserMedia.mockResolvedValueOnce(capture().wrapper);
    const set = s.setParameters.getMockImplementation()!;
    s.setParameters.mockImplementation(async (p: { encodings: { active: boolean }[] }) => {
      order.push(`active-${p.encodings[0].active}`);
      return set(p);
    });
    await gate.setMuted(false);
    expect(order).toEqual(["track-on", "active-true"]);
    expect(s.getParameters().encodings.every(e => e.active === true)).toBe(true);
    // MUTATION: dropping either setSending call fails one of the two expectations.
  });

  it("where the device module cannot be stopped (iOS), a mute stops the send stream and leaves the device module alone", async () => {
    // Apple's input mute left the orange indicator on, and the iPhone never got
    // its microphone back, so the device module is not touched there. But the
    // module keeps recording, and libwebrtc sends what it records to every
    // sending stream: the send stream stops at the mute and starts at the unmute.
    const { gate, s, host } = setup({ stopsDeviceModule: false });
    void host;
    mockCapture.mockClear();
    await gate.setMuted(true);
    // MUTATION: the stream left sending at the mute — the person is heard.
    expect(s.getParameters().encodings.every(e => e.active === false)).toBe(true);
    mockGetUserMedia.mockResolvedValueOnce(capture().wrapper);
    await gate.setMuted(false);
    await gate.end();
    expect(mockCapture).not.toHaveBeenCalled();
    expect(s.getParameters().encodings.every(e => e.active === true)).toBe(true);
    expect(s.replaceTrack.mock.calls.map(c => (c[0] ? "track" : null))).toEqual([null, "track"]);
  });

  it("an unmute overtaken by a mute leaves the native capture off", async () => {
    const { gate } = setup();
    await gate.setMuted(true);
    mockCapture.mockClear();
    const c = capture();
    let grant!: (v: unknown) => void;
    mockGetUserMedia.mockReturnValueOnce(new Promise(r => (grant = r)));
    const unmute = gate.setMuted(false);
    await untilCapturing();
    const mute = gate.setMuted(true);
    grant(c.wrapper);
    await Promise.all([unmute, mute]);
    expect(mockCapture.mock.calls.map(c => c[0])).toEqual([true, false]);
  });

  it("end() gives the native capture back, and does nothing when it was never stopped", async () => {
    const { gate } = setup();
    await gate.end();
    expect(mockCapture).not.toHaveBeenCalled();

    await gate.setMuted(true);
    mockCapture.mockClear();
    await gate.end();
    expect(mockCapture).toHaveBeenCalledWith(true);
    // MUTATION: an end() that does not restore leaves the device module stopped for the next call.
  });

  it("a native rejection on mute is logged and surfaced, the track is still freed", async () => {
    const { gate, first } = setup();
    mockCapture.mockRejectedValueOnce(new Error("setAudioRecording failed"));
    await expect(gate.setMuted(true)).rejects.toThrow(/setAudioRecording failed/);
    expect(first.release).toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      "call.mic_capture_failed",
      expect.objectContaining({
        enabled: false,
        cause: expect.stringContaining("setAudioRecording"),
      }),
    );
  });

  it("a native rejection on unmute keeps the call muted and captures nothing", async () => {
    const { gate } = setup();
    await gate.setMuted(true);
    mockCapture.mockRejectedValueOnce(new Error("setInputMuted failed"));
    await expect(gate.setMuted(false)).rejects.toThrow(/setInputMuted failed/);
    expect(gate.isMuted()).toBe(true);
    expect(mockGetUserMedia).not.toHaveBeenCalled();
  });
});
