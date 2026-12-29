/**
 * What holds the microphone closed in a Space, whatever asks to open it.
 *
 * The Space screen's button and the system's call screen (CallKit, the lock screen, a car)
 * meet the same rule (`spaceMicrophoneHold`): off the stage, or under a moderator's mute,
 * the microphone stays closed. An unmute from the system that the rule holds leaves the
 * call muted and tells the system's call screen so, so it shows what the call is.
 *
 * CallManager's own path runs on a stand-in, as call-own-media-state.test.ts does.
 */
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => {
    throw new Error("the spec hands the manager its Space repository");
  },
}));
jest.mock("@/calling/native/CallKeepService", () => ({
  getCallKeepService: () => ({ startCallMediaService: () => undefined }),
}));
jest.mock("react-native-incall-manager", () => ({}));
jest.mock("@/infrastructure/permissions", () => ({ obtain: jest.fn() }));
jest.mock("react-native-webrtc", () => ({
  MediaStream: class {},
  RTCPeerConnection: class {},
  RTCSessionDescription: class {},
  RTCIceCandidate: class {},
  RTCRtpSender: class {},
  mediaDevices: {},
}));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
}));

import { CallManager } from "@/calling/managers/CallManager";
import { spaceMicrophoneHold } from "@/core/use-cases/spaces/microphoneHold";

describe("the hold on the microphone in a Space (spaceMicrophoneHold)", () => {
  it("off the stage, a listener's microphone is not theirs to open; the host is always on it", () => {
    expect(spaceMicrophoneHold({ isHost: false, onStage: false, moderatorMuted: false })).toBe(
      "off_stage",
    );
    expect(spaceMicrophoneHold({ isHost: true, onStage: false, moderatorMuted: false })).toBe(null);
  });

  it("a moderator's mute holds on the stage too", () => {
    expect(spaceMicrophoneHold({ isHost: false, onStage: true, moderatorMuted: true })).toBe(
      "moderator_muted",
    );
    expect(spaceMicrophoneHold({ isHost: false, onStage: true, moderatorMuted: false })).toBe(null);
  });
});

const SELF = "me";
const HOST = "host";

function standIn(facts: { hostUserId: string; onStage: boolean; muted: boolean }) {
  const proto = CallManager.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
  const call = {
    callId: "space-1",
    conversationId: "group-1",
    callerId: HOST,
    isGroupCall: true,
    isLocalAudioMuted: true,
    state: "CONNECTED",
  };
  const applied: boolean[] = [];
  const told: boolean[] = [];
  const manager: Record<string, unknown> = {
    currentCall: call,
    sfuClient: { setMuted: async () => undefined },
    webrtcManager: null,
    config: { userId: SELF },
    isLive: () => true,
    applyLocalMute: (_c: unknown, muted: boolean) => {
      call.isLocalAudioMuted = muted;
      applied.push(muted);
    },
    emit: (event: string, payload: { muted?: boolean }) => {
      if (event === "call:local_mute") told.push(payload.muted as boolean);
    },
    getSpaceDeps: () => ({
      spaceRepo: {
        findById: async () => ({ host_user_id: facts.hostUserId }),
        listPeople: async () => [
          { user_id: SELF, on_stage_at: facts.onStage ? "2026-12-29T00:00:00Z" : null },
        ],
        listMuted: async () => (facts.muted ? [SELF] : []),
      },
    }),
  };
  manager.systemUnmuteSpace = proto.systemUnmuteSpace;
  const systemMuted = (muted: boolean) => proto.systemMuted.call(manager, "space-1", muted);
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  return { call, applied, told, systemMuted, settle };
}

describe("an unmute from the system's call screen in a Space", () => {
  it("opens the microphone of someone on the stage", async () => {
    const t = standIn({ hostUserId: HOST, onStage: true, muted: false });
    t.systemMuted(false);
    await t.settle();
    expect(t.applied).toEqual([false]);
    expect(t.told).toEqual([]);
  });

  it("leaves a listener off the stage muted, and tells the call screen so", async () => {
    const t = standIn({ hostUserId: HOST, onStage: false, muted: false });
    t.systemMuted(false);
    await t.settle();
    // MUTATION: the system's unmute applied as is — the lock screen opens a listener's
    //   microphone the Space screen's button would not.
    expect(t.applied).toEqual([]);
    expect(t.call.isLocalAudioMuted).toBe(true);
    expect(t.told).toEqual([true]);
  });

  it("leaves someone a moderator muted, muted", async () => {
    const t = standIn({ hostUserId: HOST, onStage: true, muted: true });
    t.systemMuted(false);
    await t.settle();
    expect(t.applied).toEqual([]);
    expect(t.told).toEqual([true]);
  });

  it("opens the host's microphone, who is always on the stage", async () => {
    const t = standIn({ hostUserId: SELF, onStage: false, muted: false });
    t.systemMuted(false);
    await t.settle();
    expect(t.applied).toEqual([false]);
  });

  it("a mute from the system is the person's, never held", async () => {
    const t = standIn({ hostUserId: HOST, onStage: false, muted: true });
    t.call.isLocalAudioMuted = false;
    t.systemMuted(true);
    expect(t.applied).toEqual([true]);
  });
});
