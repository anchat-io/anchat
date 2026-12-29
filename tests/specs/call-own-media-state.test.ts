/**
 * A media state frame says this device's whole state, both kinds, as the call holds it live.
 *
 * A mute is `group.media {audio, video}` in a mesh call and `call.media {audio, video}` in a
 * 1:1 call: the whole state, so the kind the tap was not about must be the current one too.
 * It used to be read from the sender's own participant entry, with "camera off" when there
 * was none. A person who joined a group call by ring holds no entry of their own, and the
 * controls never update one where it exists: a mute took the person's video off the others'
 * screens while it still flowed.
 *
 * Real CallSignaling instances on the real v2 call crypto, over a door network
 * (`callDoorsNet.ts`); the call is seated by the real MeshRing, and the taps are CallManager's
 * own `toggleMute` / `toggleVideo` / `enableVideo`, run on a stand-in for the manager.
 *
 * MUTATIONS (each fails the named cases, on a Jest-mapped copy):
 *   - the reader goes back to the participant entry, "camera off" when there is none
 *       → "a ring joiner's mute says its camera is on", "a camera toggle carries the current mute",
 *         "a voice call upgraded to video, then muted, says video", and the refusal below
 *   - the 1:1 sender fills the other half with a default instead of the live state
 *       → "a voice call upgraded to video, then muted, says video"
 *   - a state not held live is sent with a default instead of refused
 *       → "a state the call manager does not hold live is not sent, and said by name"
 */
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => {
    throw new Error("the test hands CallSignaling its infra");
  },
}));
jest.mock("@/infrastructure/delivery/doorKeeper", () => ({
  readContact: async () => ({ state: "active", conversation_id: "dm-ab" }),
  readRecordBody: async () => null,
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

import * as SecureStore from "expo-secure-store";
import { CallSignaling, ownMediaOf, type GroupCallRing } from "@/calling/managers/CallSignaling";
import { CallManager } from "@/calling/managers/CallManager";
import { MeshRing, type RingSeat } from "@/calling/managers/meshRing";
import { meshParticipant } from "@/calling/mesh/meshParticipants";
import {
  CallDirection,
  CallState,
  CallType,
  type Call,
  type CallInvitePayload,
  type MediaStatePayload,
} from "@/calling/types/CallTypes";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { __resetSendHighwaterCache } from "@/data/crypto/v2/sendHighwater";
import { logger } from "@/infrastructure/logger";
import { ALICE, ALICE_DEVICE, BOB, party, type Party } from "../helpers/v2Party";
import { deviceCrypto } from "../helpers/callDeviceCrypto";
import { CallDoorsNet, until } from "../helpers/callDoorsNet";

jest.setTimeout(20_000);
beforeAll(() => runRngHealthCheck());

const CALL = "9".repeat(32);
const DIRECT = "53179d38-91f7-4714-8242-b02ceb97b3e6";
const SEAT_A = "a".repeat(32);
const SEAT_B = "b".repeat(32);

/** What a peer heard of a sender's media: one entry per frame, both kinds. */
function heardMedia(sig: CallSignaling) {
  const heard: Array<{ audio: boolean; video: boolean }> = [];
  let audio: boolean | null = null;
  sig.on("mute", (p: MediaStatePayload) => {
    audio = !p.isAudioMuted;
  });
  // Each frame is said as "mute" then "video_toggle": the pair is one frame.
  sig.on("video_toggle", (p: MediaStatePayload) => {
    heard.push({ audio: audio!, video: p.isVideoEnabled === true });
  });
  return heard;
}

/** CallManager's own media controls, over a stand-in for the manager holding `call`. */
function controls(call: Call, signaling: CallSignaling, userId: string) {
  const proto = CallManager.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
  const manager: Record<string, unknown> = {
    currentCall: call,
    sfuClient: null,
    signaling,
    config: { userId },
    webrtcManager: {
      setAudioMuted: async () => undefined,
      hasLiveVideoTrack: () => true,
      toggleVideo: () => undefined,
      clearVideoDeferral: () => undefined,
    },
    lastVideoToggleTime: 0,
    videoIntentEpoch: 0,
    cameraInFlight: null,
    isLive: () => true,
    emit: () => true,
    // The camera of an audio-to-video upgrade, captured.
    addCameraTrack: async () => ({ getVideoTracks: () => [{}] }),
  };
  manager.settleMicrophone = proto.settleMicrophone;
  manager.applyLocalMute = proto.applyLocalMute;
  return {
    toggleMute: () => proto.toggleMute.call(manager),
    toggleVideo: () => {
      // The control's debounce is the user's pace, not this spec's.
      manager.lastVideoToggleTime = 0;
      return proto.toggleVideo.call(manager);
    },
    enableVideo: () => proto.enableVideo.call(manager) as Promise<void>,
  };
}

describe("a media state frame says the call's live local state", () => {
  let alice: Party;
  let phone: Party;
  let instances: CallSignaling[];

  beforeEach(() => {
    (SecureStore as unknown as { __store: Map<string, string> }).__store.clear();
    __resetSendHighwaterCache();
    alice = party(ALICE, ALICE_DEVICE, 0x10);
    phone = party(BOB, "bob-phone", 0x40);
    instances = [];
  });
  afterEach(() => {
    instances.forEach(i => i.cleanup());
    jest.restoreAllMocks();
  });

  async function network() {
    const net = new CallDoorsNet();
    net.devicesOf.set(ALICE, [alice.deviceId]);
    net.devicesOf.set(BOB, [phone.deviceId]);
    const roster = new Map([
      [ALICE, [alice]],
      [BOB, [phone]],
    ]);
    const make = async (p: Party) => {
      const infra = net.infraFor(p, await deviceCrypto(p, roster, []));
      const sig = new CallSignaling(p.userId, () => infra);
      net.sinks.set(p.deviceId, { userId: p.userId, sig });
      instances.push(sig);
      return sig;
    };
    return { net, atAlice: await make(alice), onPhone: await make(phone) };
  }

  /**
   * Bob is rung into Alice's video group call and joins: his call is seated by the ring
   * (MeshRing), the mesh pair with Alice is up on both sides.
   */
  async function ringJoiner() {
    const t = await network();
    const adderMesh = t.atAlice.startMesh(CALL);
    await adderMesh.partyJoined({ userId: BOB, deviceId: null, joinSeq: null });
    const rings: GroupCallRing[] = [];
    t.onPhone.on("mesh_ring", (r: GroupCallRing) => rings.push(r));
    await t.atAlice.ringIntoMesh({
      callId: CALL,
      invitee: BOB,
      seatId: SEAT_B,
      seatSecret: "5".repeat(64),
      media: "VIDEO",
      startedAtMs: Date.now(),
      roster: [
        { seat_id: SEAT_A, user_id: ALICE, device_id: ALICE_DEVICE },
        { seat_id: SEAT_B, user_id: BOB, device_id: null },
      ],
      adderTierCert: "cert",
      partyUserIds: [],
    });
    await until(() => rings.length === 1, "the ring");

    let current: Call | null = null;
    const seat: RingSeat = {
      getUserId: () => BOB,
      getCurrentCall: () => current,
      setCurrentCall: c => {
        current = c;
      },
      updateCallState: () => undefined,
      emit: () => true,
      isInCall: () => false,
      isLive: () => true,
      startRingTimeout: () => undefined,
      resolveUserProfile: async id => ({ displayName: id }),
      getTurnService: () => {
        throw new Error("no media is opened here");
      },
      setWebRTCManager: () => undefined,
    };
    const call = await new MeshRing(seat).fromRing(
      {
        callId: CALL,
        addedBy: ALICE,
        ringConversationId: "dm-ab",
        ringId: SEAT_B,
        media: "VIDEO",
        via: "socket",
        startedAtMs: null,
      },
      [
        { userId: ALICE, phase: "joined" },
        { userId: BOB, phase: "ringing" },
      ],
    );
    if (!call) throw new Error("the ring was not seated");
    // A ring-seated call holds no entry for this device: what used to be read.
    expect(call.participants.has(BOB)).toBe(false);
    call.state = CallState.CONNECTED;

    const bobMesh = t.onPhone.startMesh(CALL);
    await bobMesh.partyJoined({ userId: ALICE, deviceId: ALICE_DEVICE, joinSeq: 1 });
    await adderMesh.partyJoined({ userId: BOB, deviceId: phone.deviceId, joinSeq: 2 });
    t.onPhone.setOwnMediaReader(id => ownMediaOf(call, id, true));
    return { ...t, call };
  }

  it("a ring joiner's mute says its camera is on", async () => {
    const t = await ringJoiner();
    const heard = heardMedia(t.atAlice);
    expect(t.call.isLocalVideoEnabled).toBe(true);
    controls(t.call, t.onPhone, BOB).toggleMute();
    await until(() => heard.length === 1, "the mute at alice");
    expect(heard).toEqual([{ audio: false, video: true }]);
  });

  it("a mute while the camera is deferred says the camera is off", async () => {
    const t = await ringJoiner();
    // Answered in the background: the intent is on, no camera track exists yet.
    t.onPhone.setOwnMediaReader(id => ownMediaOf(t.call, id, false));
    const heard = heardMedia(t.atAlice);
    expect(t.call.isLocalVideoEnabled).toBe(true);
    controls(t.call, t.onPhone, BOB).toggleMute();
    await until(() => heard.length === 1, "the mute at alice");
    // MUTATION: the intent reported — alice draws a black picture.
    expect(heard).toEqual([{ audio: false, video: false }]);
  });

  it("a camera toggle carries the current mute", async () => {
    const t = await ringJoiner();
    const heard = heardMedia(t.atAlice);
    const c = controls(t.call, t.onPhone, BOB);
    c.toggleMute();
    await until(() => heard.length === 1, "the mute at alice");
    c.toggleVideo();
    await until(() => heard.length === 2, "the camera off at alice");
    c.toggleVideo();
    await until(() => heard.length === 3, "the camera on at alice");
    expect(heard).toEqual([
      { audio: false, video: true },
      { audio: false, video: false },
      { audio: false, video: true },
    ]);
  });

  it("a voice call upgraded to video, then muted, says video", async () => {
    const t = await network();
    const invites: unknown[] = [];
    const accepts: unknown[] = [];
    t.onPhone.on("invite", (p: unknown) => invites.push(p));
    t.atAlice.on("accept", (p: unknown) => accepts.push(p));
    t.atAlice.setPeer(DIRECT, BOB);
    const invite: CallInvitePayload = {
      callId: DIRECT,
      conversationId: "dm-ab",
      callerId: ALICE,
      callType: CallType.AUDIO,
      isGroupCall: false,
      sdpOffer: "offer-sdp",
      timestamp: Date.now(),
    };
    await t.atAlice.sendInviteToUser(BOB, invite);
    await until(() => invites.length === 1, "the ring");
    t.onPhone.setPeer(DIRECT, ALICE);
    await t.onPhone.sendAccept({
      callId: DIRECT,
      conversationId: "dm-ab",
      accepterId: BOB,
      sdpAnswer: "answer-sdp",
      timestamp: 1,
    });
    await until(() => accepts.length === 1, "the answer");

    const call: Call = {
      callId: DIRECT,
      conversationId: "dm-ab",
      callType: CallType.AUDIO,
      direction: CallDirection.OUTGOING,
      state: CallState.CONNECTED,
      callerId: ALICE,
      calleeId: BOB,
      isGroupCall: false,
      // The caller's own entry, as the voice call made it: camera off, never updated since.
      participants: new Map([
        [ALICE, meshParticipant(ALICE, { displayName: "Alice" }, "connected", Date.now())],
      ]),
      startedAt: Date.now(),
      duration: 0,
      isLocalAudioMuted: false,
      isLocalVideoEnabled: false,
      isSpeakerEnabled: false,
      networkQuality: 5,
    };
    call.participants.get(ALICE)!.isVideoEnabled = false;
    t.atAlice.setOwnMediaReader(id => ownMediaOf(call, id, true));
    const heard = heardMedia(t.onPhone);
    const c = controls(call, t.atAlice, ALICE);
    await c.enableVideo();
    expect(call.isLocalVideoEnabled).toBe(true);
    c.toggleMute();
    await until(() => heard.length === 1, "the mute at bob");
    expect(heard).toEqual([{ audio: false, video: true }]);
  });

  it("a state the call manager does not hold live is not sent, and said by name", async () => {
    const t = await ringJoiner();
    const warn = jest.spyOn(logger, "warn");
    const before = t.net.carried.length;
    // The call ended here (or another is seated): nothing is known of this one's media.
    t.onPhone.setOwnMediaReader(id => ownMediaOf(null, id, true));
    await t.onPhone.sendMediaState({
      callId: CALL,
      conversationId: "dm-ab",
      userId: BOB,
      isAudioMuted: true,
      timestamp: Date.now(),
    });
    expect(t.net.carried.length).toBe(before);
    expect(warn).toHaveBeenCalledWith("call.media.own_state_unknown", {
      callId: CALL,
      type: "call.mute",
    });
  });
});
