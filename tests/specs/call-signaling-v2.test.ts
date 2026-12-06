/**
 * A group call's (and a Space's) signaling between real CallSignaling instances. A 1:1 call's travels through doors: call-over-doors.test.ts.
 *
 * (Was: a 1:1 call's signaling between real CallSignaling instances.)
 *
 * The crypto is the real v2 pipeline (`sealCallFrame` / `openCallFrame`); the
 * transport is an in-memory pubsub; the callee has two devices. What this pins
 * is who reads what:
 * - every device on the callee's roster gets its own invite, and one that is
 *   not on it gets nothing;
 * - the first accept takes the call: frames then reach that device only, the
 *   other device is told "answered elsewhere", and its late decline is ignored;
 * - a retransmitted invite is the same bytes — handed on again, never re-sealed
 *   and never re-opened, so no second one-time prekey is spent;
 * - a frame sent before this device held a session waits for the invite.
 *
 * The relay is played by `Bus`: an invite goes to the callee's calls topic, and
 * a call's frame to each CURRENT party's own call-signal inbox but the
 * sender's, stamped with the sender and the call, as
 * signaling-relay delivers it. Nothing subscribes to a call.
 */
// The default infra is the app's composition root; every instance here is
// handed its own instead, so the real one must never be reached.
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => {
    throw new Error("the test hands CallSignaling its infra");
  },
}));

import * as SecureStore from "expo-secure-store";

import {
  CallPartyEndedError,
  CallSignaling,
  type CallSignalingInfra,
} from "@/calling/managers/CallSignaling";
import type { CallCrypto } from "@/infrastructure/crypto/CallCrypto";
import { parseCallFrame } from "@/data/crypto/v2/callFrame";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { logger } from "@/infrastructure/logger";
import { RpcError } from "@/infrastructure/sync/types";
import { __resetSendHighwaterCache } from "@/data/crypto/v2/sendHighwater";

import { ALICE, ALICE_DEVICE, BOB, party } from "../helpers/v2Party";
import { deviceCrypto } from "../helpers/callDeviceCrypto";

// Every test here runs the real hybrid (X25519 + ML-KEM) session and frame
// crypto for three or four parties. Alone each takes well under a second; in a
// full parallel `pnpm verify` the CPU is shared with 160 other suites, and the
// default 5 s was being reached by whichever test ran slowest that time.
jest.setTimeout(20_000);

const CALL = "call-1";
const CAROL = "33333333-3333-4333-8333-333333333333";
const EVE = "55555555-5555-4555-8555-555555555555";

beforeAll(() => runRngHealthCheck());

/**
 * Every frame that failed to open or threw while being received, by log event.
 * What "nothing went wrong" is asserted against: a failed frame ends no call
 * and emits nothing, so the log is where it shows.
 */
let receiveFailures: string[] = [];
beforeEach(() => {
  receiveFailures = [];
  for (const level of ["warn", "error"] as const) {
    jest.spyOn(logger, level).mockImplementation(((event: string, fields?: unknown) => {
      if (
        event === "call.signaling.frame_not_opened" ||
        event === "call.signaling.receive_failed"
      ) {
        receiveFailures.push(`${event} ${JSON.stringify(fields)}`);
      }
    }) as never);
  }
});
afterEach(() => jest.restoreAllMocks());

/**
 * The relay: every subscriber of a topic hears every publish, a tick later. A
 * call's frame reaches the inbox of each party `parties` names for the call but
 * the sender's — read when it is sent, as signaling-relay reads the server's
 * state — and a sender the relay does not count as a party is refused by name.
 */
class Bus {
  private subs = new Map<string, Set<(event: unknown) => void>>();
  published: Array<{ topic: string; type: string }> = [];
  frames: Array<{ topic: string; data: unknown }> = [];
  /** Each call's current parties, as the relay reads them. */
  parties = new Map<string, string[]>();
  /** Each call's former parties: refused `no_longer_a_party`. */
  formerParties = new Map<string, Set<string>>();
  /**
   * A hostile relay: deliver a call's frames under another call's id —
   * `undefined` for none at all.
   */
  misname: { callId: string | undefined } | null = null;
  /** A hostile relay: rewrite any outer field of what passes through. */
  tamper: ((topic: string, message: { type: string }) => { type: string }) | null = null;
  private relabelFrom: string | null = null;
  private relabelTo: string | null = null;
  /** A hostile relay: rewrite the outer type of frames of one type. */
  relabel(from: string, to: string): () => void {
    this.relabelFrom = from;
    this.relabelTo = to;
    return () => {
      this.relabelFrom = null;
      this.relabelTo = null;
    };
  }
  private outer(topic: string, message: { type: string }): { type: string } {
    if (this.tamper) message = this.tamper(topic, message);
    if (this.relabelFrom && message.type === this.relabelFrom) {
      message = { ...message, type: this.relabelTo as string };
    }
    return message;
  }
  /** A hostile relay, or anyone the gateway let publish: anything, on any topic. */
  inject(topic: string, message: unknown): void {
    this.frames.push({ topic, data: (message as { data?: unknown }).data });
    for (const h of this.subs.get(topic) ?? []) {
      setTimeout(() => h({ topic, data: message }), 0);
    }
  }
  /** The transport as account `sender` holds it. */
  signaling(sender: string) {
    return {
      publish: async (topic: string, message: { type: string }) => {
        message = this.outer(topic, message);
        this.published.push({ topic, type: message.type });
        this.inject(topic, message);
      },
      sendToCall: async (callId: string, message: { type: string }) => {
        if (this.formerParties.get(callId)?.has(sender)) {
          throw new RpcError({
            code: "AUTH_FORBIDDEN",
            message: "no_longer_a_party",
            retryable: false,
            details: { reason: "no_longer_a_party" },
          });
        }
        const parties = this.parties.get(callId) ?? [];
        if (!parties.includes(sender)) {
          throw new RpcError({
            code: "AUTH_FORBIDDEN",
            message: "not_a_party_to_the_call",
            retryable: false,
            details: { reason: "not_a_party_to_the_call" },
          });
        }
        message = this.outer(`call:${callId}`, message);
        this.published.push({ topic: `call:${callId}`, type: message.type });
        for (const uid of parties) {
          if (uid === sender) continue;
          // As signaling-relay writes them: the sender and the call are its own.
          const named = this.misname ? this.misname.callId : callId;
          this.inject(`user/${uid}/call-signal`, { ...message, userId: sender, callId: named });
        }
      },
      subscribe: (topic: string, handler: (event: unknown) => void) => {
        let set = this.subs.get(topic);
        if (!set) {
          set = new Set();
          this.subs.set(topic, set);
        }
        set.add(handler);
        return () => set?.delete(handler);
      },
    };
  }
  /** The topics anyone holds a subscription to now, once per holder. */
  subscribed(): string[] {
    return [...this.subs].flatMap(([topic, set]) => [...set].map(() => topic)).sort();
  }
}

function signalingFor(
  userId: string,
  bus: Bus,
  crypto: CallCrypto,
  groupMembers: string[] = [],
  /** When it holds `userId`, this account has blocked whoever calls it. */
  blocked: ReadonlySet<string> = new Set(),
  /** The Space seats this device holds, per space id; the relay's parties when absent. */
  seats?: Map<string, string[]>,
): CallSignaling {
  const infra = {
    signaling: bus.signaling(userId),
    callCrypto: crypto,
    roomRepo: { getParentGroupId: async () => null },
    blockRepo: {
      isUserBlocked: async () => blocked.has(userId),
      isCallBlocked: async () => false,
    },
    participantRepo: {
      listActive: async () => groupMembers.map(user_id => ({ user_id })),
    },
    // The Space's seat list as this device holds it: by default the relay's own
    // parties (each device has applied the seats), or what a case sets.
    spaceRepo: {
      listPeople: async (spaceId: string) =>
        (seats?.get(spaceId) ?? bus.parties.get(spaceId) ?? []).map(user_id => ({ user_id })),
    },
  } as unknown as CallSignalingInfra;
  return new CallSignaling(userId, () => infra);
}

/** Every event a CallSignaling emitted, by name. */
function record(sig: CallSignaling) {
  const heard: Record<string, Array<Record<string, unknown>>> = {};
  for (const name of [
    "invite",
    "ring",
    "accept",
    "reject",
    "cancel",
    "offer",
    "end",
    "video_consent_request",
    "participant_join",
    "reaction",
    "mute",
    "video_toggle",
    "timeout",
  ]) {
    heard[name] = [];
    sig.on(name, (payload: Record<string, unknown>) => heard[name].push(payload));
  }
  return heard;
}

async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 400 && !check(); i++) await new Promise(r => setTimeout(r, 5));
  if (!check()) throw new Error(`timed out waiting for ${what}`);
}

describe("a group call's control frames on the message sessions (3A.4)", () => {
  const DAVE = "44444444-4444-4444-8444-444444444444";
  const GROUP = "group-1";
  let instances: CallSignaling[];

  beforeEach(() => {
    (SecureStore as unknown as { __store: Map<string, string> }).__store.clear();
    __resetSendHighwaterCache();
    instances = [];
  });
  afterEach(() => instances.forEach(i => i.cleanup()));

  it("reaches every member in the room on their own inbox, and never announces a Space peer to peer", async () => {
    const alice = party(ALICE, ALICE_DEVICE, 0x10);
    const bob = party(BOB, "bob-phone", 0x40);
    const carol = party(CAROL, "carol-phone", 0xa0);
    // Dave is a member this device holds no verified roster for.
    const roster = new Map([
      [ALICE, [alice]],
      [BOB, [bob]],
      [CAROL, [carol]],
    ]);
    const members = [ALICE, BOB, CAROL, DAVE];
    const bus = new Bus();
    bus.parties.set(CALL, [ALICE, BOB, CAROL]);
    const host = signalingFor(ALICE, bus, await deviceCrypto(alice, roster, []), members);
    const atBob = signalingFor(BOB, bus, await deviceCrypto(bob, roster, []), members);
    const atCarol = signalingFor(CAROL, bus, await deviceCrypto(carol, roster, []), members);
    instances.push(host, atBob, atCarol);
    const heardBob = record(atBob);
    const heardCarol = record(atCarol);

    for (const sig of [host, atBob, atCarol]) {
      await sig.subscribeToIncomingCalls();
      sig.setGroupCall(CALL, GROUP, ALICE);
    }
    await host.sendParticipantJoin({
      callId: CALL,
      conversationId: GROUP,
      userId: ALICE,
      action: "join",
      timestamp: 2,
    } as never);
    await until(
      () => heardBob.participant_join.length === 1 && heardCarol.participant_join.length === 1,
      "the join on each inbox",
    );
    await atBob.sendMediaState({
      callId: CALL,
      conversationId: GROUP,
      userId: BOB,
      isAudioMuted: true,
    } as never);
    await until(() => heardCarol.mute.length === 1, "bob's mute at carol");
    // A like is a member frame too: sealed, and heard by every member.
    await atBob.sendReaction({
      callId: CALL,
      conversationId: GROUP,
      userId: BOB,
      emoji: "❤️",
      timestamp: 3,
    });
    await until(() => heardCarol.reaction.length === 1, "bob's like at carol");
    expect(receiveFailures).toEqual([]);
    // A Space's start, end and host are the server's (space.* events): nothing
    // went to anyone's own calls topic.
    expect(bus.frames.some(f => /^user\/.*\/calls$/.test(f.topic))).toBe(false);
  });

  it("hears a group frame only from a member, a host frame only from the host, and an end from nobody", async () => {
    const alice = party(ALICE, ALICE_DEVICE, 0x10);
    const bob = party(BOB, "bob-phone", 0x40);
    const carol = party(CAROL, "carol-phone", 0xa0);
    const eve = party(EVE, "eve-phone", 0xc0);
    const roster = new Map([
      [ALICE, [alice]],
      [BOB, [bob]],
      [CAROL, [carol]],
      [EVE, [eve]],
    ]);
    const members = [ALICE, BOB, CAROL];
    const bus = new Bus();
    // A relay that let Eve through: the device's own membership check holds.
    bus.parties.set(CALL, [ALICE, BOB, CAROL, EVE]);
    const host = signalingFor(ALICE, bus, await deviceCrypto(alice, roster, []), members);
    const atCarol = signalingFor(CAROL, bus, await deviceCrypto(carol, roster, []), members);
    const asBob = signalingFor(BOB, bus, await deviceCrypto(bob, roster, []), members);
    // Eve is a contact, not a member: her own device believes she is in it.
    const asEve = signalingFor(EVE, bus, await deviceCrypto(eve, roster, []), [
      ALICE,
      BOB,
      CAROL,
      EVE,
    ]);
    instances.push(host, atCarol, asBob, asEve);
    const heardCarol = record(atCarol);
    for (const sig of [host, atCarol, asBob, asEve]) {
      await sig.subscribeToIncomingCalls();
      sig.setGroupCall(CALL, GROUP, ALICE);
    }
    await asEve.sendParticipantJoin({
      callId: CALL,
      conversationId: GROUP,
      userId: EVE,
      action: "join",
      timestamp: 1,
    } as never);
    // Bob is a member but not the host: no camera requests from him. (The
    // camera-off order is the server's now; the request for the
    // camera is the one host-only frame left, and the one that gates here.)
    const cameraRequest = (by: string, timestamp: number) =>
      ({
        callId: CALL,
        conversationId: GROUP,
        hostId: by,
        targetUserId: CAROL,
        timestamp,
      }) as never;
    await asBob.sendVideoConsentRequest(cameraRequest(BOB, 2));
    // A Space ends on the server (space.end → space.ended), for everyone at
    // once — never by a frame, the host's own included.
    for (const [sig, by, t] of [
      [asBob, BOB, 3],
      [host, ALICE, 4],
    ] as const) {
      await sig.sendEnd({
        callId: CALL,
        conversationId: GROUP,
        enderId: by,
        reason: "REMOTE_HANGUP",
        timestamp: t,
      } as never);
    }
    await new Promise(r => setTimeout(r, 300));
    expect(heardCarol.participant_join).toEqual([]);
    expect(heardCarol.video_consent_request).toEqual([]);
    expect(heardCarol.end).toEqual([]);

    // The host's request for the camera is heard.
    await host.sendVideoConsentRequest(cameraRequest(ALICE, 5));
    await until(
      () => heardCarol.video_consent_request.length === 1,
      "the host's request for the camera",
    );
  });

  it("ends a group call for nobody on a 1:1 ending from a member", async () => {
    const alice = party(ALICE, ALICE_DEVICE, 0x10);
    const bob = party(BOB, "bob-phone", 0x40);
    const carol = party(CAROL, "carol-phone", 0xa0);
    const roster = new Map([
      [ALICE, [alice]],
      [BOB, [bob]],
      [CAROL, [carol]],
    ]);
    const members = [ALICE, BOB, CAROL];
    const bus = new Bus();
    bus.parties.set(CALL, [BOB, CAROL]);
    const atBob = signalingFor(BOB, bus, await deviceCrypto(bob, roster, []), members);
    const asCarol = signalingFor(CAROL, bus, await deviceCrypto(carol, roster, []), members);
    instances.push(atBob, asCarol);
    const heardBob = record(atBob);
    for (const sig of [atBob, asCarol]) {
      await sig.subscribeToIncomingCalls();
      sig.setGroupCall(CALL, GROUP, ALICE);
    }
    await asCarol.sendCancel(CALL, GROUP);
    await asCarol.sendTimeout(CALL, GROUP);
    await asCarol.sendReject({
      callId: CALL,
      conversationId: GROUP,
      rejecterId: CAROL,
      timestamp: 1,
    });
    await new Promise(r => setTimeout(r, 300));
    expect(heardBob.cancel).toEqual([]);
    expect(heardBob.reject).toEqual([]);
    expect(heardBob.timeout).toEqual([]);
  });
});

describe("a call's frames on each current party's own inbox", () => {
  const GROUP = "group-1";
  let instances: CallSignaling[];

  beforeEach(() => {
    (SecureStore as unknown as { __store: Map<string, string> }).__store.clear();
    __resetSendHighwaterCache();
    instances = [];
  });
  afterEach(() => instances.forEach(i => i.cleanup()));

  it("holds the inbox, moves it, releases it, and subscribes to no call (no calls topic)", async () => {
    const alice = party(ALICE, ALICE_DEVICE, 0x10);
    const bus = new Bus();
    const sig = signalingFor(
      ALICE,
      bus,
      await deviceCrypto(alice, new Map([[ALICE, [alice]]]), []),
    );
    instances.push(sig);
    await sig.subscribeToIncomingCalls();
    // MUTATION: the inbox left out — a device that rings for invites hears none
    // of the call's frames.
    expect(bus.subscribed()).toEqual([`user/${ALICE}/call-signal`]);
    await sig.resubscribeIncomingCalls();
    // MUTATION: the inbox not released on the move — every frame heard twice,
    // once on the dead stack.
    expect(bus.subscribed()).toEqual([`user/${ALICE}/call-signal`]);
    sig.setPeer(CALL, BOB);
    sig.setGroupCall("space-1", GROUP, ALICE);
    expect(bus.subscribed().some(t => t.startsWith("call/"))).toBe(false);
    sig.cleanup();
    expect(bus.subscribed()).toEqual([]);
  });

  it("a member removed from the room after the commit hears nothing more, and is told why it cannot speak", async () => {
    const alice = party(ALICE, ALICE_DEVICE, 0x10);
    const bob = party(BOB, "bob-phone", 0x40);
    const carol = party(CAROL, "carol-phone", 0xa0);
    const roster = new Map([
      [ALICE, [alice]],
      [BOB, [bob]],
      [CAROL, [carol]],
    ]);
    const members = [ALICE, BOB, CAROL];
    const bus = new Bus();
    bus.parties.set(CALL, [ALICE, BOB, CAROL]);
    const host = signalingFor(ALICE, bus, await deviceCrypto(alice, roster, []), members);
    const atBob = signalingFor(BOB, bus, await deviceCrypto(bob, roster, []), members);
    const atCarol = signalingFor(CAROL, bus, await deviceCrypto(carol, roster, []), members);
    instances.push(host, atBob, atCarol);
    const heardBob = record(atBob);
    const heardCarol = record(atCarol);
    for (const sig of [host, atBob, atCarol]) {
      await sig.subscribeToIncomingCalls();
      sig.setGroupCall(CALL, GROUP, ALICE);
    }
    const join = (timestamp: number) =>
      ({ callId: CALL, conversationId: GROUP, userId: ALICE, action: "join", timestamp }) as never;
    await host.sendParticipantJoin(join(1));
    await until(
      () => heardBob.participant_join.length === 1 && heardCarol.participant_join.length === 1,
      "the join while both are in the room",
    );

    // Carol is kicked: the relay's next read no longer names her. Her device
    // still believes it is in the call and holds every key it held.
    bus.parties.set(CALL, [ALICE, BOB]);
    bus.formerParties.set(CALL, new Set([CAROL]));
    await host.sendParticipantJoin(join(2));
    await until(() => heardBob.participant_join.length === 2, "the next frame, at bob");
    await new Promise(r => setTimeout(r, 100));
    // MUTATION: a bridge held from before the kick (the shared call topic) —
    // Carol goes on hearing the room.
    expect(heardCarol.participant_join).toHaveLength(1);

    // Her own frames reach nobody, and the refusal is named apart from a fault.
    await expect(
      atCarol.sendMediaState({
        callId: CALL,
        conversationId: GROUP,
        userId: CAROL,
        isAudioMuted: true,
      } as never),
    ).rejects.toBeInstanceOf(CallPartyEndedError);
    await new Promise(r => setTimeout(r, 100));
    expect(heardBob.mute).toEqual([]);
    expect(receiveFailures).toEqual([]);
  });

  // A Space's frame is sealed to whom the relay delivers
  // it — the seated, current members — not to the whole group. Sealing to a
  // member who holds no seat stepped their session (and could spend a one-time
  // prekey) for a frame the relay never hands them.
  // MUTATION (seal to `groupRecipients` again): Dave is in `sealedFor` and has
  // an envelope in the frame. MUTATION (nobody seated → throw as before): the
  // lone host's frame rejects.
  it("seals a Space's frame to the seated members only: an unseated member's session is not stepped", async () => {
    const alice = party(ALICE, ALICE_DEVICE, 0x10);
    const bob = party(BOB, "bob-phone", 0x40);
    const carol = party(CAROL, "carol-phone", 0xa0);
    const dave = party("dave", "dave-phone", 0xd0);
    const roster = new Map([
      [ALICE, [alice]],
      [BOB, [bob]],
      [CAROL, [carol]],
      ["dave", [dave]],
    ]);
    const members = [ALICE, BOB, CAROL, "dave"];
    const bus = new Bus();
    bus.parties.set(CALL, [ALICE, BOB, CAROL]);
    const sealedFor: string[][] = [];
    const host = signalingFor(
      ALICE,
      bus,
      await deviceCrypto(alice, roster, [], sealedFor),
      members,
    );
    const atBob = signalingFor(BOB, bus, await deviceCrypto(bob, roster, []), members);
    instances.push(host, atBob);
    const heardBob = record(atBob);
    for (const sig of [host, atBob]) {
      await sig.subscribeToIncomingCalls();
      sig.setGroupCall(CALL, GROUP, ALICE);
    }
    await host.sendParticipantJoin({
      callId: CALL,
      conversationId: GROUP,
      userId: ALICE,
      action: "join",
      timestamp: 1,
    } as never);
    await until(() => heardBob.participant_join.length === 1, "the join at bob");
    expect(sealedFor).toEqual([[BOB, CAROL]]);
    const delivered = bus.frames.find(f => f.topic === `user/${BOB}/call-signal`);
    const envelopes = [...parseCallFrame(delivered!.data).envelopes.keys()];
    expect(envelopes.sort()).toEqual(["bob-phone", "carol-phone"]);

    // Alone in the room: nothing is sealed, nothing is sent, and it is no failure.
    bus.parties.set(CALL, [ALICE]);
    const sentBefore = bus.published.length;
    await expect(
      host.sendMediaState({
        callId: CALL,
        conversationId: GROUP,
        userId: ALICE,
        isAudioMuted: true,
      } as never),
    ).resolves.toBeUndefined();
    expect(sealedFor).toHaveLength(1);
    expect(bus.published.length).toBe(sentBefore);
  });

  // C8, the newcomer: a member whose seat the relay already delivers to, but
  // whose seat this device has not applied yet, still hears this device's
  // state — re-sealed to it alone when its join is heard — and every frame
  // after the join. MUTATION (welcomeSeat not called): Carol never hears Bob's
  // unmute. MUTATION (heardSeats left out of spaceRecipients): Carol misses the
  // camera frame sent after her join.
  it("a newly seated member gets the state it missed, and every frame after its join", async () => {
    const alice = party(ALICE, ALICE_DEVICE, 0x10);
    const bob = party(BOB, "bob-phone", 0x40);
    const carol = party(CAROL, "carol-phone", 0xa0);
    const roster = new Map([
      [ALICE, [alice]],
      [BOB, [bob]],
      [CAROL, [carol]],
    ]);
    const members = [ALICE, BOB, CAROL];
    const bus = new Bus();
    bus.parties.set(CALL, [ALICE, BOB]);
    // Bob's database has not applied Carol's seat, all through this case.
    const bobSeats = new Map([[CALL, [ALICE, BOB]]]);
    const host = signalingFor(ALICE, bus, await deviceCrypto(alice, roster, []), members);
    const atBob = signalingFor(
      BOB,
      bus,
      await deviceCrypto(bob, roster, []),
      members,
      new Set(),
      bobSeats,
    );
    const atCarol = signalingFor(CAROL, bus, await deviceCrypto(carol, roster, []), members);
    instances.push(host, atBob, atCarol);
    const heardAlice = record(host);
    const heardCarol = record(atCarol);
    for (const sig of [host, atBob, atCarol]) {
      await sig.subscribeToIncomingCalls();
      sig.setGroupCall(CALL, GROUP, ALICE);
    }
    // Bob unmutes before Carol holds a seat: the relay does not deliver it to her.
    await atBob.sendMediaState({
      callId: CALL,
      conversationId: GROUP,
      userId: BOB,
      isAudioMuted: false,
    } as never);
    await until(() => heardAlice.mute.length === 1, "bob's unmute at alice");
    expect(heardCarol.mute).toEqual([]);

    // Carol takes a seat and announces it.
    bus.parties.set(CALL, [ALICE, BOB, CAROL]);
    await atCarol.sendParticipantJoin({
      callId: CALL,
      conversationId: GROUP,
      userId: CAROL,
      action: "join",
      isAudioMuted: true,
      isVideoEnabled: false,
      timestamp: 5,
    } as never);
    await until(() => heardCarol.mute.length >= 1, "bob's state at carol");
    expect(heardCarol.mute.find(m => m.userId === BOB)).toMatchObject({
      userId: BOB,
      isAudioMuted: false,
    });
    // Alice held no envelope in the frame sealed to Carol: she heard nothing new.
    await new Promise(r => setTimeout(r, 100));
    expect(heardAlice.mute).toHaveLength(1);

    // After the join, Bob's frames reach Carol though his database still lacks her seat.
    await atBob.sendMediaState({
      callId: CALL,
      conversationId: GROUP,
      userId: BOB,
      isVideoEnabled: true,
    } as never);
    await until(() => heardCarol.video_toggle.length === 1, "bob's camera at carol");
    expect(receiveFailures).toEqual([]);
  });

  it("an account the call never named is refused as a fault, not as a party whose call ended", async () => {
    const alice = party(ALICE, ALICE_DEVICE, 0x10);
    const eve = party(EVE, "eve-phone", 0xc0);
    const roster = new Map([
      [ALICE, [alice]],
      [EVE, [eve]],
    ]);
    const bus = new Bus();
    bus.parties.set(CALL, [ALICE, BOB]);
    const asEve = signalingFor(EVE, bus, await deviceCrypto(eve, roster, []), [ALICE, EVE]);
    instances.push(asEve);
    asEve.setGroupCall(CALL, GROUP, ALICE);
    const sending = asEve.sendParticipantJoin({
      callId: CALL,
      conversationId: GROUP,
      userId: EVE,
      action: "join",
      timestamp: 1,
    } as never);
    // MUTATION: every refusal read as the end of a partyhood — a call the
    // server never knew this account in looks like one that ended normally.
    await expect(sending).rejects.toBeInstanceOf(RpcError);
    await expect(sending).rejects.not.toBeInstanceOf(CallPartyEndedError);
  });

  it("the frames racing a call's end are logged as that, not as failures", async () => {
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const { sendBestEffort } = await import("@/calling/managers/CallSignaling");
    sendBestEffort("ice", Promise.reject(new CallPartyEndedError(CALL, "call.ice_candidate")));
    sendBestEffort("mute", Promise.reject(new Error("socket closed")));
    await new Promise(r => setTimeout(r, 0));
    expect(info).toHaveBeenCalledWith("signaling.best_effort_after_party_ended", {
      signal: "ice",
      callId: CALL,
    });
    // MUTATION: the party-ended branch swallowing every failure.
    expect(logger.warn).toHaveBeenCalledWith("signaling.best_effort_send_failed", {
      signal: "mute",
      error: "Error: socket closed",
    });
  });
});
