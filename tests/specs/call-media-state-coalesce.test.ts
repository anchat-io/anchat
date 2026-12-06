/**
 * A media state is a value: the peers need the LAST one.
 *
 * Quick mute taps each sent a frame, one relay behind the other, and the queue
 * timed out 30 s later. Now one frame of a kind is on its way per call; a state
 * set meanwhile replaces the one waiting behind it, and every caller is answered
 * by the frame that carries the newest state.
 */
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => {
    throw new Error("the test hands CallSignaling its infra");
  },
}));

import { CallSignaling, type CallSignalingInfra } from "@/calling/managers/CallSignaling";

interface Sent {
  callId: string;
  frame: { type: string; isAudioMuted?: boolean; isVideoEnabled?: boolean };
  settle: { resolve: () => void; reject: (e: unknown) => void };
}

const made: CallSignaling[] = [];

function signaling() {
  const sig = new CallSignaling("me", () => ({}) as unknown as CallSignalingInfra);
  made.push(sig);
  const sent: Sent[] = [];
  jest
    .spyOn(sig as unknown as { publishToCall: (...a: unknown[]) => Promise<void> }, "publishToCall")
    .mockImplementation(
      (callId: unknown, frame: unknown) =>
        new Promise<void>((resolve, reject) => {
          sent.push({
            callId: callId as string,
            frame: frame as Sent["frame"],
            settle: { resolve, reject },
          });
        }),
    );
  return { sig, sent };
}

const mute = (callId: string, isAudioMuted: boolean) => ({
  callId,
  conversationId: "conv",
  userId: "me",
  isAudioMuted,
  timestamp: 0,
});

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

afterEach(() => {
  for (const sig of made.splice(0)) sig.cleanup();
  jest.restoreAllMocks();
});

describe("media state frames carry the newest state", () => {
  it("taps while a frame is on its way send ONE more frame, with the last state, and answer every caller", async () => {
    const { sig, sent } = signaling();
    const first = sig.sendMediaState(mute("c1", true));
    const second = sig.sendMediaState(mute("c1", false));
    const third = sig.sendMediaState(mute("c1", true));
    const fourth = sig.sendMediaState(mute("c1", false));
    await flush();
    expect(sent.map(s => s.frame.isAudioMuted)).toEqual([true]);

    sent[0].settle.resolve();
    await first;
    await flush();
    expect(sent.map(s => s.frame.isAudioMuted)).toEqual([true, false]);

    sent[1].settle.resolve();
    await Promise.all([second, third, fourth]);
    expect(sent).toHaveLength(2);
    // MUTATION: a frame per tap sends four; the next test checks it is the newest.
  });

  it("the waiting state is the NEWEST one", async () => {
    const { sig, sent } = signaling();
    void sig.sendMediaState(mute("c1", true));
    const a = sig.sendMediaState(mute("c1", false));
    const b = sig.sendMediaState(mute("c1", true));
    await flush();
    sent[0].settle.resolve();
    await flush();
    expect(sent[1].frame.isAudioMuted).toBe(true);
    sent[1].settle.resolve();
    await Promise.all([a, b]);
  });

  it("a mute and a video toggle are separate values, and so are two calls", async () => {
    const { sig, sent } = signaling();
    void sig.sendMediaState(mute("c1", true));
    void sig.sendMediaState({
      callId: "c1",
      conversationId: "conv",
      userId: "me",
      isVideoEnabled: false,
      timestamp: 0,
    });
    void sig.sendMediaState(mute("c2", true));
    await flush();
    expect(sent.map(s => `${s.callId}:${s.frame.type}`)).toEqual([
      "c1:call.mute",
      "c1:call.video_toggle",
      "c2:call.mute",
    ]);
    sent.forEach(s => s.settle.resolve());
  });

  it("the frame carrying the waiting state failing reaches its callers; the lane opens again after", async () => {
    const { sig, sent } = signaling();
    void sig.sendMediaState(mute("c1", true));
    const waiting = sig.sendMediaState(mute("c1", false));
    await flush();
    sent[0].settle.resolve();
    await flush();
    const refused = new Error("refused");
    sent[1].settle.reject(refused);
    await expect(waiting).rejects.toBe(refused);
    await flush();
    const again = sig.sendMediaState(mute("c1", true));
    await flush();
    expect(sent).toHaveLength(3);
    sent[2].settle.resolve();
    await again;
  });
});
