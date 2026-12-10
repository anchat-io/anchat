/**
 * A 1:1 call over doors (6, 12, 13).
 *
 * Real CallSignaling instances, the real v2 call crypto (`tests/helpers/callDeviceCrypto.ts`), and a
 * door transport that records how each envelope went (stored, with or without a ring seal, or
 * relayed) and hands it to the device it was sealed for. What this pins:
 *   - no ring key → `RING_KEY_MISSING`, nothing sent;
 *   - the ring: one stored deposit per device of the callee, each with its own `r` (phase start)
 *     and `r_hash` of exactly that `r`;
 *   - the answer goes stored AND relayed, through the caller's door, and binds the call; the
 *     callee devices that did not answer get `call.taken`, stored, `r` phase end;
 *   - the account's own word: the device that answers or declines tells its siblings
 *     by `call.ring-word` (`ownRingWord.ts`), never by a call seal through an own door — an
 *     account holds no door of its own for a call (`NoDoorForCallError`);
 *   - ICE is relayed; a cancel before an answer is stored to every rung device, `r` phase end;
 *   - a decline tapped before the ring opened goes once it opens;
 *   - only a contact rings (an active contact record of the caller);
 *   - a hang-up while the ring is still being placed stops it, and every device it rang is ended;
 *   - a ring reaching the device is held to the account's calls-off record and to a ring limit per
 *     caller, as the server's ring gate would;
 *   - the call's sessions outlive its ring's end: cleared while the end is being sealed, the end
 *     went as a fresh handshake the callee drops ("a handshake that is no ring");
 *     and a ring's end to a device with no session is refused by name, never a handshake.
 *
 * MUTATIONS (each fails the named case):
 *   - clearPeer clears the store while a ring's end is in flight → "the sessions stay until the ring's end is out"
 *   - a ring's end sealed to a device with no session            → "a ring's end to a device with no session is refused by name, never sent as a handshake"
 *   - the bound device kept after its removal   → "a device removed from its roster during the call is named, its sessions gone"
 *   - every call with the person named, bound or not            → "a ring still out keeps the devices on the roster and ends no other"
 *   - the group call's party on a removed device kept           → "the group call's party on a removed device is named, and nothing of it is opened again"
 */
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => {
    throw new Error("the test hands CallSignaling its infra");
  },
}));
// The account's own word to its other devices: what each device said, by account,
// and how many frames the doors had carried when it was said (`mockCarriedNow`).
const mockRingWords: { account: string; callId: string; word: string }[] = [];
const mockWordAfterFrames: number[] = [];
let mockCarriedNow: () => number = () => 0;
jest.mock("@/calling/ownRingWord", () => ({
  sayOwnRingWord: async (account: string, callId: string, word: string) => {
    mockWordAfterFrames.push(mockCarriedNow());
    mockRingWords.push({ account, callId, word });
  },
}));
const mockContacts = new Map<string, { state: string; conversation_id: string }>();
const mockRecords = new Map<string, unknown>();
jest.mock("@/infrastructure/delivery/doorKeeper", () => ({
  readContact: async (_via: unknown, peer: string) => mockContacts.get(peer) ?? null,
  readRecordBody: async (_via: unknown, kind: string, key: string) =>
    mockRecords.get(`${kind}:${key}`) ?? null,
}));

import * as SecureStore from "expo-secure-store";
import {
  CallSignaling,
  DEVICE_RINGS_PER_CALLER_PER_HOUR,
  type CallSignalingInfra,
} from "@/calling/managers/CallSignaling";
import {
  RingKeyMissingError,
  type CallDevice,
  type CallLink,
  type CallRoute,
} from "@/calling/delivery/CallOverDoors";
import { CallEndReason, CallType, type CallInvitePayload } from "@/calling/types/CallTypes";
import { envelopeKind, ENVELOPE_HANDSHAKE } from "@/data/crypto/v2/directEnvelope";
import { ringHash, type RingFields } from "@/data/crypto/v2/ringSeal";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { __resetSendHighwaterCache } from "@/data/crypto/v2/sendHighwater";
import { logger } from "@/infrastructure/logger";
import { RpcError } from "@/infrastructure/sync/types";
import { ALICE, ALICE_DEVICE, BOB, party, type Party } from "../helpers/v2Party";
import { deviceCrypto } from "../helpers/callDeviceCrypto";

jest.setTimeout(20_000);
beforeAll(() => runRngHealthCheck());

const CALL = "53179d38-91f7-4714-8242-b02ceb97b3e6";
const DM = "dm-ab";

/** One envelope as the door transport carried it. */
interface Carried {
  from: string;
  to: string;
  /** The door it went through. */
  door: string;
  route: CallRoute;
  handshake: boolean;
  /** The ring seal's fields, when it rode with one. */
  ring?: Omit<RingFields, "ringDepositId"> & { ringDepositId: string };
  r?: Uint8Array;
}

/** The network: every device's CallSignaling, by device id. */
class Doors {
  readonly carried: Carried[] = [];
  readonly sinks = new Map<string, { userId: string; sig: CallSignaling }>();
  readonly devicesOf = new Map<string, string[]>();
  /** Who handed whom a ring key: `${holder}>${peer}`. */
  readonly ringKeys = new Set<string>();
  /** When set, the next ring start waits here before it lands (a slow deposit). */
  holdRing: Promise<void> | null = null;
  /** A device's ring seal `r` waits here before it is made (a slow seal), by device. */
  readonly holdSeal = new Map<string, Promise<void>>();
  /** A device's next ring ENDs refused with these errors (a lost socket), one per attempt. */
  readonly refuseEnd = new Map<string, Error[]>();
  /** When set, the next ring END waits here before it lands (a slow deposit). */
  holdEnd: Promise<void> | null = null;
  /** The door each person's link is read through now (a default one when unset). */
  readonly doorOf = new Map<string, string>();
  /** Doors the server answers DOOR_CLOSED on, and the ones this device recorded closed. */
  readonly serverClosed = new Set<string>();
  readonly markedClosed: string[] = [];
  /** Every `door.keys` read made, by the person whose door it read. */
  readonly linkReads: string[] = [];
  /** The next `door.keys` read fails (a lost socket). */
  failNextLink = false;
  /** No door of the account's own (every own-door call seal failed). */
  noOwnDoor = false;
  /** A device's ring start refused by the server with this error (the ring budget). */
  readonly refuseRing = new Map<string, Error>();

  /** The transport as `self` holds it. */
  as(self: { userId: string; deviceId: string }) {
    return this.transport(this, self);
  }

  private transport(net: Doors, self: { userId: string; deviceId: string }) {
    return {
      requireRingKey: async (peer: string) => {
        if (!net.ringKeys.has(`${self.userId}>${peer}`)) throw new RingKeyMissingError();
        return "A".repeat(43) + "=";
      },
      openLink: async (userId: string, opts: { own?: boolean } = {}): Promise<CallLink> => {
        if (opts.own && net.noOwnDoor) throw new Error("NO_DOOR_FOR_CALL");
        net.linkReads.push(userId);
        if (net.failNextLink) {
          net.failNextLink = false;
          throw new Error("door.keys: socket closed");
        }
        return {
          userId,
          door: {
            doorId: net.doorOf.get(userId) ?? "d".repeat(32),
            token: "t",
            expiresMin: 1,
            handshake: null,
          },
          devices: (net.devicesOf.get(userId) ?? [])
            .filter(d => !(opts.own && d === self.deviceId))
            .map(deviceId => ({
              deviceId,
              target: { mailboxId: `m-${deviceId}` } as CallDevice["target"],
            })),
        };
      },
      newDepositId: () => Math.random().toString(16).slice(2).padEnd(32, "0").slice(0, 32),
      sealRingFor: async (
        device: CallDevice,
        _key: string,
        fields: Omit<RingFields, "ringDepositId">,
        ringDepositId: string,
      ) => {
        const held = fields.phase === "start" ? net.holdSeal.get(device.deviceId) : undefined;
        if (held) {
          net.holdSeal.delete(device.deviceId);
          await held;
        }
        // A seal of its own fields: distinct per device (the mailbox) and per phase.
        const r = new Uint8Array(797);
        r.set(new TextEncoder().encode(`${device.deviceId}|${fields.phase}|${ringDepositId}`), 13);
        net.lastRingFields.set(r, { ...fields, ringDepositId });
        return r;
      },
      ownRingKey: async () => "B".repeat(43) + "=",
      doorClosed: async (link: CallLink) => {
        net.markedClosed.push(link.door.doorId);
      },
      send: async (link: CallLink, device: CallDevice, envelope: Uint8Array, route: CallRoute) => {
        if (net.serverClosed.has(link.door.doorId)) {
          throw new RpcError({
            code: "DOOR_CLOSED" as never,
            message: "this door does not open",
            retryable: false,
          });
        }
        const ring = route.kind === "stored" ? route.ring : undefined;
        const refusal = ring?.phase === "start" ? net.refuseRing.get(device.deviceId) : undefined;
        if (refusal) throw refusal;
        const endRefusal =
          ring?.phase === "end" ? net.refuseEnd.get(device.deviceId)?.shift() : undefined;
        if (endRefusal) throw endRefusal;
        if (ring?.phase === "start" && net.holdRing) {
          const hold = net.holdRing;
          net.holdRing = null;
          await hold;
        }
        if (ring?.phase === "end" && net.holdEnd) {
          const hold = net.holdEnd;
          net.holdEnd = null;
          await hold;
        }
        net.carried.push({
          from: self.deviceId,
          to: device.deviceId,
          door: link.door.doorId,
          route,
          handshake: envelopeKind(envelope) === ENVELOPE_HANDSHAKE,
          ...(ring ? { r: ring.r, ring: net.lastRingFields.get(ring.r) } : {}),
        });
        const sink = net.sinks.get(device.deviceId);
        if (!sink) return;
        const vias: ("stored" | "relayed")[] =
          route.kind === "both" ? ["stored", "relayed"] : [route.kind];
        // The same blob both ways reaches the device once (CallInbox drops the second by digest).
        const via = vias[0]!;
        setTimeout(() => {
          void sink.sig.receive({
            senderUserId: self.userId,
            senderDeviceId: self.deviceId,
            envelope,
            handshake: envelopeKind(envelope) === ENVELOPE_HANDSHAKE,
            via,
          });
        }, 0);
      },
    };
  }
  readonly lastRingFields = new Map<Uint8Array, Carried["ring"]>();
}

async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 400 && !check(); i++) await new Promise(r => setTimeout(r, 5));
  if (!check()) throw new Error(`timed out waiting for ${what}`);
}

function record(sig: CallSignaling) {
  const heard: Record<string, Array<Record<string, unknown>>> = {};
  for (const name of ["invite", "accept", "reject", "cancel", "ice_candidate", "end", "answer"]) {
    heard[name] = [];
    sig.on(name, (payload: Record<string, unknown>) => heard[name].push(payload));
  }
  return heard;
}

const invite: CallInvitePayload = {
  callId: CALL,
  conversationId: DM,
  callerId: ALICE,
  callType: CallType.VIDEO,
  isGroupCall: false,
  sdpOffer: "offer-sdp",
  timestamp: Date.now(),
};

describe("a 1:1 call over doors", () => {
  let alice: Party;
  let phone: Party;
  let tablet: Party;
  let instances: CallSignaling[];

  beforeEach(() => {
    (SecureStore as unknown as { __store: Map<string, string> }).__store.clear();
    __resetSendHighwaterCache();
    mockContacts.clear();
    mockRecords.clear();
    mockRingWords.length = 0;
    mockWordAfterFrames.length = 0;
    alice = party(ALICE, ALICE_DEVICE, 0x10);
    phone = party(BOB, "bob-phone", 0x40);
    tablet = party(BOB, "bob-tablet", 0x70);
    instances = [];
  });
  afterEach(() => instances.forEach(i => i.cleanup()));

  async function setup(opts: { ringKey?: boolean; contact?: boolean; noOpk?: boolean } = {}) {
    const doors = new Doors();
    doors.devicesOf.set(ALICE, [alice.deviceId]);
    doors.devicesOf.set(BOB, [phone.deviceId, tablet.deviceId]);
    if (opts.ringKey ?? true) doors.ringKeys.add(`${ALICE}>${BOB}`);
    if (opts.contact ?? true) mockContacts.set(ALICE, { state: "active", conversation_id: DM });
    mockContacts.set(BOB, { state: "active", conversation_id: DM });
    const roster = new Map([
      [ALICE, [alice]],
      [BOB, [phone, tablet]],
    ]);
    const make = async (p: Party) => {
      const crypto = await deviceCrypto(p, roster, [], [], { callWithoutOpk: opts.noOpk });
      const infra = {
        callCrypto: crypto,
        callDoors: doors.as({ userId: p.userId, deviceId: p.deviceId }),
        callInbox: { attach: () => () => undefined },
        db: {},
        blockRepo: { isUserBlocked: async () => false, isCallBlocked: async () => false },
      } as unknown as CallSignalingInfra;
      const sig = new CallSignaling(p.userId, () => infra);
      doors.sinks.set(p.deviceId, { userId: p.userId, sig });
      instances.push(sig);
      return sig;
    };
    return {
      doors,
      roster,
      caller: await make(alice),
      onPhone: await make(phone),
      onTablet: await make(tablet),
    };
  }

  describe("the ring budget", () => {
    const overBudget = (retryAfter: number) =>
      new RpcError({
        code: "RATE_LIMITED",
        message: "door_ring_budget",
        retryable: true,
        details: { reason: "door_ring_budget", retry_after: retryAfter },
      });

    it("every device over its ring budget ends the ring as that limit, with the longest wait", async () => {
      const t = await setup();
      t.doors.refuseRing.set(phone.deviceId, overBudget(120));
      t.doors.refuseRing.set(tablet.deviceId, overBudget(900));
      const warn = jest.spyOn(logger, "warn");
      t.caller.setPeer(CALL, BOB);
      // MUTATION (CallSignaling.ring): no budget branch — `NO_DEVICE_RUNG`, a generic failure.
      await expect(t.caller.sendInviteToUser(BOB, invite)).rejects.toMatchObject({
        code: "RING_BUDGET_SPENT",
        retryAfterSeconds: 900,
      });
      // MUTATION (ringFailureFields): the class name alone — the server's reason is lost.
      expect(warn).toHaveBeenCalledWith(
        "call.ring_device_failed",
        expect.objectContaining({
          error: "RpcError",
          code: "RATE_LIMITED",
          reason: "door_ring_budget",
          retryAfter: 120,
        }),
      );
      warn.mockRestore();
    });

    it("the call key's claim budget is the same limit: every device refused ends the ring as it", async () => {
      const t = await setup();
      const claimSpent = (retryAfter: number) =>
        new RpcError({
          code: "RATE_LIMITED",
          message: "door_key_claim_budget",
          retryable: true,
          details: { reason: "door_key_claim_budget", retry_after: retryAfter },
        });
      t.doors.refuseRing.set(phone.deviceId, claimSpent(300));
      t.doors.refuseRing.set(tablet.deviceId, overBudget(60));
      t.caller.setPeer(CALL, BOB);
      // MUTATION: the ring budget alone — the claim limit says "no device could be rung".
      await expect(t.caller.sendInviteToUser(BOB, invite)).rejects.toMatchObject({
        code: "RING_BUDGET_SPENT",
        retryAfterSeconds: 300,
      });
      const u = await setup();
      u.doors.refuseRing.set(phone.deviceId, claimSpent(300));
      u.doors.refuseRing.set(
        tablet.deviceId,
        new RpcError({ code: "SERVER_ERROR", message: "boom", retryable: true }),
      );
      u.caller.setPeer(CALL, BOB);
      await expect(u.caller.sendInviteToUser(BOB, invite)).rejects.toMatchObject({
        code: "NO_DEVICE_RUNG",
      });
    });

    it("a budget refusal beside another failure is not the limit: no device could be rung", async () => {
      const t = await setup();
      t.doors.refuseRing.set(phone.deviceId, overBudget(60));
      t.doors.refuseRing.set(
        tablet.deviceId,
        new RpcError({ code: "SERVER_ERROR", message: "boom", retryable: true }),
      );
      t.caller.setPeer(CALL, BOB);
      await expect(t.caller.sendInviteToUser(BOB, invite)).rejects.toMatchObject({
        code: "NO_DEVICE_RUNG",
      });
    });

    it("one device over budget and one rung: the call rings", async () => {
      const t = await setup();
      t.doors.refuseRing.set(phone.deviceId, overBudget(60));
      t.caller.setPeer(CALL, BOB);
      await t.caller.sendInviteToUser(BOB, invite);
      expect(t.doors.carried.filter(c => c.ring?.phase === "start").map(c => c.to)).toEqual([
        tablet.deviceId,
      ]);
    });
  });

  it("refuses a call to a person who handed no ring key, and sends nothing", async () => {
    const t = await setup({ ringKey: false });
    t.caller.setPeer(CALL, BOB);
    // MUTATION: the ring sent anyway — a stranger's phone is rung by anyone who holds a door.
    await expect(t.caller.sendInviteToUser(BOB, invite)).rejects.toMatchObject({
      code: "RING_KEY_MISSING",
    });
    expect(t.doors.carried).toEqual([]);
  });

  it("rings each device with its own stored deposit, its own r, and the r_hash of exactly that r", async () => {
    const t = await setup();
    const atPhone = record(t.onPhone);
    const atTablet = record(t.onTablet);
    t.caller.setPeer(CALL, BOB);
    await t.caller.sendInviteToUser(BOB, invite);
    await until(() => atPhone.invite.length === 1 && atTablet.invite.length === 1, "both rings");

    const rings = t.doors.carried;
    expect(rings.map(c => c.to).sort()).toEqual([phone.deviceId, tablet.deviceId].sort());
    for (const c of rings) {
      expect(c.handshake).toBe(true);
      expect(c.route).toMatchObject({ kind: "stored", ring: { phase: "start" } });
      expect(c.ring).toMatchObject({ phase: "start", callId: CALL, callerUserId: ALICE });
      // The deposit the r names is the one it rode with.
      expect(c.ring?.ringDepositId).toBe((c.route as { depositId: string }).depositId);
    }
    expect(ringHash(rings[0]!.r!)).not.toBe(ringHash(rings[1]!.r!));
    // What each device heard: the call, from the contact's conversation, with its own r's hash.
    const phoneRing = rings.find(c => c.to === phone.deviceId)!;
    expect(atPhone.invite[0]).toMatchObject({
      callId: CALL,
      callerId: ALICE,
      conversationId: DM,
      callType: CallType.VIDEO,
      sdpOffer: "offer-sdp",
      // MUTATION: one r_hash for every device — a locked phone names the wrong ring.
      rHash: ringHash(phoneRing.r!),
    });
  });

  it("does not ring for a caller who is not an active contact", async () => {
    const t = await setup({ contact: false });
    const warn = jest.spyOn(logger, "warn");
    const atPhone = record(t.onPhone);
    t.caller.setPeer(CALL, BOB);
    await t.caller.sendInviteToUser(BOB, invite);
    await new Promise(r => setTimeout(r, 100));
    // MUTATION: the contact not read — a co-member or a stranger with a stolen key rings.
    expect(atPhone.invite).toEqual([]);
    expect(warn).toHaveBeenCalledWith("call.signaling.frame_dropped", {
      type: "call.ring",
      reason: "caller is not an active contact",
    });
    warn.mockRestore();
  });

  it("the answer goes stored AND relayed; the devices that did not answer are told call.taken, stored with r phase end", async () => {
    const t = await setup();
    const atCaller = record(t.caller);
    const atPhone = record(t.onPhone);
    const atTablet = record(t.onTablet);
    t.caller.setPeer(CALL, BOB);
    await t.caller.sendInviteToUser(BOB, invite);
    await until(() => atPhone.invite.length === 1 && atTablet.invite.length === 1, "both rings");

    t.onPhone.setPeer(CALL, ALICE);
    await t.onPhone.sendAccept({
      callId: CALL,
      conversationId: DM,
      accepterId: BOB,
      sdpAnswer: "answer-sdp",
      timestamp: 1,
    });
    await until(() => atCaller.accept.length === 1, "the answer");
    const answer = t.doors.carried.find(c => c.from === phone.deviceId && c.to === ALICE_DEVICE)!;
    // MUTATION: the answer relayed only — a caller whose socket dropped never reads it.
    expect(answer.route).toEqual({ kind: "both" });
    expect(atCaller.accept[0]).toMatchObject({ callId: CALL, sdpAnswer: "answer-sdp" });

    await until(() => atTablet.cancel.length === 1, "answered elsewhere at the tablet");
    expect(atTablet.cancel[0]).toMatchObject({ callId: CALL, answeredElsewhere: true });
    const taken = t.doors.carried.find(
      c => c.from === ALICE_DEVICE && c.to === tablet.deviceId && c.ring?.phase === "end",
    )!;
    // MUTATION (spec X4): taken relayed — a tablet whose app is not running rings on.
    expect(taken.route).toMatchObject({ kind: "stored", ring: { phase: "end" } });
    expect(atPhone.cancel).toEqual([]);
  });

  describe("the account's own word to its other devices", () => {
    async function rung() {
      const t = await setup();
      const atPhone = record(t.onPhone);
      const atTablet = record(t.onTablet);
      t.caller.setPeer(CALL, BOB);
      await t.caller.sendInviteToUser(BOB, invite);
      await until(() => atPhone.invite.length === 1 && atTablet.invite.length === 1, "both rings");
      t.onPhone.setPeer(CALL, ALICE);
      return t;
    }
    const ownDeposits = (t: { doors: Doors }) =>
      t.doors.carried.filter(c => c.from === phone.deviceId && c.to === tablet.deviceId);

    const accept = (t: Awaited<ReturnType<typeof rung>>) =>
      t.onPhone.sendAccept({
        callId: CALL,
        conversationId: DM,
        accepterId: BOB,
        sdpAnswer: "answer-sdp",
        timestamp: 1,
      });
    const toCaller = (t: { doors: Doors }) =>
      t.doors.carried.filter(c => c.from === phone.deviceId && c.to === ALICE_DEVICE);

    it("an answer tells the siblings once it connects, never when it is sent", async () => {
      const t = await rung();
      t.doors.noOwnDoor = true;

      await accept(t);
      await new Promise(r => setTimeout(r, 50));
      // MUTATION: said on `call.answer` — a cancel that overtook the answer leaves no missed call
      //   on the sibling.
      expect(mockRingWords).toEqual([]);

      t.onPhone.ownAnswerConnected(CALL);
      t.onPhone.ownAnswerConnected(CALL);
      await until(() => mockRingWords.length === 1, "the word");
      await new Promise(r => setTimeout(r, 20));

      // MUTATION: the own-door `call.taken` kept as the only word — no sibling ever hears it.
      expect(mockRingWords).toEqual([{ account: BOB, callId: CALL, word: "answered" }]);
      // Nothing of it rides a call seal to the tablet.
      expect(ownDeposits(t)).toEqual([]);
    });

    it("a connection of a ring this device never answered says nothing", async () => {
      const t = await rung();
      t.onPhone.ownAnswerConnected(CALL);
      await new Promise(r => setTimeout(r, 50));
      expect(mockRingWords).toEqual([]);
    });

    it("the person's decline: the word is queued BEFORE the caller's frame; nothing more goes to the caller", async () => {
      const t = await rung();
      const atCaller = record(t.caller);
      mockCarriedNow = () => toCaller(t).length;

      await t.onPhone.sendReject({
        callId: CALL,
        conversationId: DM,
        rejecterId: BOB,
        reason: CallEndReason.REJECTED,
        timestamp: 1,
      });
      await until(() => atCaller.reject.length === 1, "the decline");

      // MUTATION: not told — the sibling the caller's end stops keeps a missed call.
      expect(mockRingWords).toEqual([{ account: BOB, callId: CALL, word: "declined" }]);
      // MUTATION: said after `sendEvent` — the word trails the caller's frame and eats the window.
      expect(mockWordAfterFrames).toEqual([0]);
      // To the caller: the one decline it always got, and nothing else from the phone.
      expect(t.doors.carried.filter(c => c.from === phone.deviceId).map(c => c.to)).toEqual([
        ALICE_DEVICE,
      ]);
      expect(ownDeposits(t)).toEqual([]);
    });

    it("the person's decline is said even when the caller's frame fails", async () => {
      const t = await rung();
      t.doors.failNextLink = true;

      // MUTATION: said after `sendEvent` — a frame that throws takes the siblings' word with it.
      await expect(
        t.onPhone.sendReject({
          callId: CALL,
          conversationId: DM,
          rejecterId: BOB,
          reason: CallEndReason.DECLINED,
          timestamp: 1,
        }),
      ).rejects.toThrow("door.keys");
      expect(mockRingWords).toEqual([{ account: BOB, callId: CALL, word: "declined" }]);
    });

    for (const reason of [
      CallEndReason.NO_ANSWER,
      CallEndReason.ERROR,
      CallEndReason.CONNECTION_FAILED,
      CallEndReason.LOCAL_HANGUP,
    ]) {
      it(`a ring this device ended by itself (${reason}) declines to the caller and says nothing to the siblings`, async () => {
        const t = await rung();
        const atCaller = record(t.caller);

        await t.onPhone.sendEnd({
          callId: CALL,
          conversationId: DM,
          enderId: BOB,
          reason,
          duration: 0,
          timestamp: 2,
        });
        // To the caller, as before: a decline, so it stops ringing at once.
        await until(() => atCaller.reject.length === 1, "the decline");
        await new Promise(r => setTimeout(r, 50));

        // MUTATION: told "declined" — this phone's ring timeout turns the sibling's genuine
        //   missed call into a seen decline, and its notice is dropped.
        expect(mockRingWords).toEqual([]);
      });
    }

    it("an answer that failed its preflight (reject ERROR) is no decline of the account", async () => {
      const t = await rung();
      const atCaller = record(t.caller);

      await t.onPhone.sendReject({
        callId: CALL,
        conversationId: DM,
        rejecterId: BOB,
        reason: CallEndReason.ERROR,
        timestamp: 1,
      });
      await until(() => atCaller.reject.length === 1, "the decline");
      await new Promise(r => setTimeout(r, 50));

      // MUTATION: told for any reason — an answer that failed here reads as declined elsewhere.
      expect(mockRingWords).toEqual([]);
    });

    it("a busy reject is no word: the siblings ring on", async () => {
      const t = await rung();

      await t.onPhone.sendBusy(CALL, DM, ALICE);
      await new Promise(r => setTimeout(r, 50));

      // MUTATION: told "declined" — a device busy on another call stops its siblings' ring.
      expect(mockRingWords).toEqual([]);
    });
  });

  it("ICE goes relayed through the caller's door; a cancel before an answer is stored to every rung device", async () => {
    const t = await setup();
    const atPhone = record(t.onPhone);
    const atTablet = record(t.onTablet);
    t.caller.setPeer(CALL, BOB);
    await t.caller.sendInviteToUser(BOB, invite);
    await until(() => atPhone.invite.length === 1 && atTablet.invite.length === 1, "both rings");

    t.onPhone.setPeer(CALL, ALICE);
    await t.onPhone.sendIceCandidate({
      callId: CALL,
      conversationId: DM,
      senderId: BOB,
      candidate: JSON.stringify({ candidate: "candidate:1", sdpMid: "0", sdpMLineIndex: 0 }),
      timestamp: 1,
    });
    const ice = t.doors.carried.find(c => c.from === phone.deviceId)!;
    expect(ice.route).toEqual({ kind: "relayed" });

    const before = t.doors.carried.length;
    await t.caller.sendCancel(CALL, DM);
    const ends = t.doors.carried.slice(before);
    expect(ends.map(c => c.to).sort()).toEqual([phone.deviceId, tablet.deviceId].sort());
    for (const c of ends) expect(c.route).toMatchObject({ kind: "stored", ring: { phase: "end" } });
    await until(() => atPhone.cancel.length === 1 && atTablet.cancel.length === 1, "the cancel");
    expect(atPhone.cancel[0]).toMatchObject({ callId: CALL });
    expect(atPhone.cancel[0]!.answeredElsewhere).toBeUndefined();
  });

  it("a decline tapped before the ring opened is sent the moment it opens, stored through the caller's door", async () => {
    const t = await setup();
    const atCaller = record(t.caller);
    const atPhone = record(t.onPhone);
    // The push rang; the user declined; the ring deposit is not opened yet.
    t.onPhone.setPeer(CALL, ALICE);
    await t.onPhone.sendReject({ callId: CALL, conversationId: DM, rejecterId: BOB, timestamp: 1 });
    expect(t.doors.carried).toEqual([]);

    t.caller.setPeer(CALL, BOB);
    await t.caller.sendInviteToUser(BOB, invite);
    await until(() => atCaller.reject.length === 1, "the decline");
    expect(atPhone.invite).toHaveLength(1);
    const reject = t.doors.carried.find(c => c.from === phone.deviceId)!;
    expect(reject.route).toEqual({ kind: "stored" });
    expect(reject.handshake).toBe(false);
  });

  it("a ring to two devices deposits both before either answers", async () => {
    const t = await setup();
    let release: () => void = () => {};
    t.doors.holdRing = new Promise<void>(r => (release = r));
    t.caller.setPeer(CALL, BOB);
    const ringing = t.caller.sendInviteToUser(BOB, invite);
    // The phone's deposit hangs; the tablet's lands meanwhile.
    // MUTATION: one device after another — the tablet waits for the phone's deposit.
    await until(
      () => t.doors.carried.some(c => c.to === tablet.deviceId && c.ring?.phase === "start"),
      "the tablet rung while the phone's deposit hangs",
    );
    expect(t.doors.carried.some(c => c.to === phone.deviceId)).toBe(false);
    release();
    await ringing;
    expect(
      t.doors.carried
        .filter(c => c.ring?.phase === "start")
        .map(c => c.to)
        .sort(),
    ).toEqual([phone.deviceId, tablet.deviceId].sort());
  });

  it("a non-retryable refusal on one device ends the ring, the other's deposit is ended", async () => {
    const t = await setup();
    t.doors.refuseRing.set(
      phone.deviceId,
      new RpcError({
        code: "CALL_DECLINED_BY_RECIPIENT" as never,
        message: "calls off",
        retryable: false,
      }),
    );
    t.caller.setPeer(CALL, BOB);
    // MUTATION: refusals counted per device only — the tablet rang, so the call rings on.
    await expect(t.caller.sendInviteToUser(BOB, invite)).rejects.toMatchObject({
      code: "CALL_DECLINED_BY_RECIPIENT",
    });
    const starts = t.doors.carried.filter(c => c.ring?.phase === "start").map(c => c.to);
    const ends = t.doors.carried.filter(c => c.ring?.phase === "end").map(c => c.to);
    expect(starts).toEqual([tablet.deviceId]);
    // MUTATION: the rung device left ringing beside the refusal.
    expect(ends).toEqual([tablet.deviceId]);
  });

  it("a hang-up during a concurrent ring ends every device rung, none rings on", async () => {
    const t = await setup();
    let release: () => void = () => {};
    t.doors.holdRing = new Promise<void>(r => (release = r));
    t.caller.setPeer(CALL, BOB);
    const ringing = t.caller.sendInviteToUser(BOB, invite);
    // The phone's deposit is on its way; the tablet's has landed.
    await until(
      () => t.doors.holdRing === null && t.doors.carried.some(c => c.to === tablet.deviceId),
      "both rings out",
    );
    // The teardown, as CallManager runs it: the end frame, then the context cleared.
    await t.caller.sendEnd({
      callId: CALL,
      conversationId: DM,
      enderId: ALICE,
      reason: CallEndReason.LOCAL_HANGUP,
      duration: 0,
      timestamp: 2,
    });
    t.caller.clearPeer(CALL);
    release();
    // MUTATION: a follow-up `sendCancel` after this — the context is gone, and it throws.
    await expect(ringing).resolves.toBeUndefined();
    const starts = t.doors.carried.filter(c => c.ring?.phase === "start").map(c => c.to);
    const ends = t.doors.carried.filter(c => c.ring?.phase === "end").map(c => c.to);
    expect(starts.sort()).toEqual([phone.deviceId, tablet.deviceId].sort());
    // MUTATION: nothing ends the phone — it landed after the hang-up's end went to the tablet.
    expect(ends.sort()).toEqual([phone.deviceId, tablet.deviceId].sort());
    expect(t.caller.hasCallContext(CALL)).toBe(false);
  });

  it("a hang-up before a device's deposit leaves it unrung; every device rung is ended", async () => {
    const t = await setup();
    let release: () => void = () => {};
    t.doors.holdSeal.set(tablet.deviceId, new Promise<void>(r => (release = r)));
    t.caller.setPeer(CALL, BOB);
    const ringing = t.caller.sendInviteToUser(BOB, invite);
    await until(() => t.doors.carried.some(c => c.to === phone.deviceId), "the phone rung");
    await t.caller.sendEnd({
      callId: CALL,
      conversationId: DM,
      enderId: ALICE,
      reason: CallEndReason.LOCAL_HANGUP,
      duration: 0,
      timestamp: 2,
    });
    t.caller.clearPeer(CALL);
    release();
    await expect(ringing).resolves.toBeUndefined();
    const starts = t.doors.carried.filter(c => c.ring?.phase === "start").map(c => c.to);
    const ends = t.doors.carried.filter(c => c.ring?.phase === "end").map(c => c.to);
    // MUTATION: the hang-up read after the deposits — the tablet rings after the hang-up.
    expect(starts).toEqual([phone.deviceId]);
    expect(ends).toEqual([phone.deviceId]);
    expect(t.caller.hasCallContext(CALL)).toBe(false);
  });

  it("the sessions stay until the ring's end is out", async () => {
    const t = await setup();
    const atPhone = record(t.onPhone);
    const atTablet = record(t.onTablet);
    t.caller.setPeer(CALL, BOB);
    await t.caller.sendInviteToUser(BOB, invite);
    await until(() => atPhone.invite.length === 1 && atTablet.invite.length === 1, "both rings");

    // The hang-up's end: its first deposit is slow, and the teardown clears the call meanwhile
    // (CallManager's bound on the end signals ran out).
    let release: () => void = () => {};
    t.doors.holdEnd = new Promise<void>(r => (release = r));
    const before = t.doors.carried.length;
    const cancelling = t.caller.sendCancel(CALL, DM);
    await until(() => t.doors.holdEnd === null, "the first end in flight");
    t.caller.clearPeer(CALL);
    expect(t.caller.hasCallContext(CALL)).toBe(true);
    release();
    await cancelling;

    const ends = t.doors.carried.slice(before);
    expect(ends.map(c => c.to).sort()).toEqual([phone.deviceId, tablet.deviceId].sort());
    for (const c of ends) expect(c.handshake).toBe(false);
    await until(() => atPhone.cancel.length === 1 && atTablet.cancel.length === 1, "the cancel");
    // Released once the end is out.
    await until(() => !t.caller.hasCallContext(CALL), "the sessions released");
  });

  it("a ring's end that failed is owed again: the next end sends it", async () => {
    const t = await setup();
    t.caller.setPeer(CALL, BOB);
    await t.caller.sendInviteToUser(BOB, invite);
    const lost = () =>
      new RpcError({ code: "SERVER_ERROR" as never, message: "socket lost", retryable: true });
    // Refused at its first send and at the one more pass after it.
    t.doors.refuseEnd.set(phone.deviceId, [lost(), lost()]);
    await t.caller.sendCancel(CALL, DM);
    expect(t.doors.carried.filter(c => c.ring?.phase === "end").map(c => c.to)).toEqual([
      tablet.deviceId,
    ]);
    // The hang-up's end: the phone, whose end did not go, is ended now; the tablet not again.
    // MUTATION: marked ended before the send — the phone's failed end is never owed again.
    await t.caller.sendEnd({
      callId: CALL,
      conversationId: DM,
      enderId: ALICE,
      reason: CallEndReason.LOCAL_HANGUP,
      duration: 0,
      timestamp: 2,
    });
    expect(
      t.doors.carried
        .filter(c => c.ring?.phase === "end")
        .map(c => c.to)
        .sort(),
    ).toEqual([phone.deviceId, tablet.deviceId].sort());
  });

  it("a ring's end to a device with no session is refused by name, never sent as a handshake", async () => {
    const t = await setup();
    const atPhone = record(t.onPhone);
    const atTablet = record(t.onTablet);
    t.caller.setPeer(CALL, BOB);
    await t.caller.sendInviteToUser(BOB, invite);
    await until(() => atPhone.invite.length === 1 && atTablet.invite.length === 1, "both rings");
    // The tablet's session is gone on the caller (a failed confirmation drops it).
    const calls = (
      t.caller as unknown as {
        calls: Map<string, { store: { forget(u: string, d: string): void } }>;
      }
    ).calls;
    calls.get(CALL)!.store.forget(BOB, tablet.deviceId);
    const warn = jest.spyOn(logger, "warn");

    const before = t.doors.carried.length;
    await t.caller.sendCancel(CALL, DM);
    const ends = t.doors.carried.slice(before);
    expect(ends.map(c => c.to)).toEqual([phone.deviceId]);
    expect(ends[0]!.handshake).toBe(false);
    expect(warn).toHaveBeenCalledWith("call.ring_end_failed", {
      type: "call.cancel",
      error: "RingEndNoSessionError",
    });
    warn.mockRestore();
  });

  it("a frame of the next call is not swallowed by an older call held with the same device", async () => {
    // Two handshakes to one device: the second finds no one-time prekey left, as a dry pool would.
    const t = await setup({ noOpk: true });
    const atCaller = record(t.caller);
    const atPhone = record(t.onPhone);
    t.caller.setPeer(CALL, BOB);
    await t.caller.sendInviteToUser(BOB, invite);
    await until(() => atPhone.invite.length === 1, "the first ring");
    const CALL2 = "7d0f2a64-5c1b-4e8a-9f3d-0a1b2c3d4e5f";
    t.caller.setPeer(CALL2, BOB);
    await t.caller.sendInviteToUser(BOB, { ...invite, callId: CALL2 });
    await until(() => atPhone.invite.length === 2, "the second ring");

    t.onPhone.setPeer(CALL2, ALICE);
    await t.onPhone.sendIceCandidate({
      callId: CALL2,
      conversationId: DM,
      senderId: BOB,
      candidate: JSON.stringify({ candidate: "candidate:2", sdpMid: "0", sdpMLineIndex: 0 }),
      timestamp: 1,
    });
    // MUTATION: `return` on the first context that cannot open it — the first call's.
    await until(() => atCaller.ice_candidate.length === 1, "the second call's candidate");
    expect(atCaller.ice_candidate[0]).toMatchObject({ callId: CALL2 });
  });

  it("does not ring when the account's calls are off, whatever the server let through", async () => {
    const t = await setup();
    mockRecords.set("calls-off:self", { off: true });
    const atPhone = record(t.onPhone);
    const warn = jest.spyOn(logger, "warn");
    t.caller.setPeer(CALL, BOB);
    await t.caller.sendInviteToUser(BOB, invite);
    await until(
      () =>
        warn.mock.calls.filter(
          c => (c[1] as { reason?: string })?.reason === "calls are off on this account",
        ).length === 2,
      "both devices refusing the ring",
    );
    // MUTATION: the record not read — a ring deposited without `ring` rings through calls off.
    expect(atPhone.invite).toEqual([]);
    warn.mockRestore();
  });

  it("rings no more than the device's limit per caller in an hour", async () => {
    const t = await setup({ noOpk: true });
    t.doors.devicesOf.set(BOB, [phone.deviceId]);
    const atPhone = record(t.onPhone);
    const ids = Array.from(
      { length: DEVICE_RINGS_PER_CALLER_PER_HOUR + 1 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    );
    for (const id of ids) {
      t.caller.setPeer(id, BOB);
      await t.caller.sendInviteToUser(BOB, { ...invite, callId: id });
    }
    await until(() => atPhone.invite.length === DEVICE_RINGS_PER_CALLER_PER_HOUR, "the rings");
    await new Promise(r => setTimeout(r, 100));
    // MUTATION: no limit here — a contact whose rings skip the server's gate rings without end.
    expect(atPhone.invite).toHaveLength(DEVICE_RINGS_PER_CALLER_PER_HOUR);
  });

  it("a veto ask on a call nobody answered is dropped, never handed to the group call", async () => {
    const t = await setup();
    const atPhone = record(t.onPhone);
    const groupEvents: unknown[] = [];
    t.caller.on("group_event", (e: unknown) => groupEvents.push(e));
    const warn = jest.spyOn(logger, "warn");
    t.caller.setPeer(CALL, BOB);
    await t.caller.sendInviteToUser(BOB, invite);
    await until(() => atPhone.invite.length === 1, "the ring");
    // The ringing side asks (a modified build): the call was never answered.
    t.onPhone.setPeer(CALL, ALICE);
    await t.onPhone.sendOriginGroupEvent(CALL, "group.veto-ask", {
      ask_id: "5".repeat(32),
      origin_call_id: CALL,
      invitees: ["dave"],
      adder_tier_cert: "cert",
    });
    await until(
      () =>
        warn.mock.calls.some(
          c =>
            (c[1] as { reason?: string })?.reason ===
            "a group call's control frame on an unanswered call",
        ),
      "the drop",
    );
    // MUTATION: `ctx.answered` not required — anyone who rings learns whom this account vetoes.
    expect(groupEvents).toEqual([]);
    warn.mockRestore();
  });

  describe("a device removed from its roster during the call", () => {
    async function answered() {
      const t = await setup();
      const atCaller = record(t.caller);
      const atPhone = record(t.onPhone);
      const atTablet = record(t.onTablet);
      t.caller.setPeer(CALL, BOB);
      await t.caller.sendInviteToUser(BOB, invite);
      await until(() => atPhone.invite.length === 1 && atTablet.invite.length === 1, "both rings");
      t.onPhone.setPeer(CALL, ALICE);
      await t.onPhone.sendAccept({
        callId: CALL,
        conversationId: DM,
        accepterId: BOB,
        sdpAnswer: "answer-sdp",
        timestamp: 1,
      });
      await until(() => atCaller.accept.length === 1, "the answer");
      return { ...t, atCaller };
    }

    it("a device removed from its roster during the call is named, its sessions gone", async () => {
      const t = await answered();
      // Bob's phone, the one in the call, leaves Bob's roster; his tablet stays.
      t.roster.set(BOB, [tablet]);
      // MUTATION: the bound device kept — the caller's media with a removed phone runs on.
      expect(await t.caller.removedFromRoster(BOB)).toEqual({ direct: [CALL], mesh: null });
      // Nothing of the removed phone is opened in this call any more (the open judges the sender
      // by the verified roster): its frames are not what kept the call; its media was.
      await t.onPhone.sendIceCandidate({
        callId: CALL,
        conversationId: DM,
        senderId: BOB,
        candidate: JSON.stringify({ candidate: "candidate:9", sdpMid: "0", sdpMLineIndex: 0 }),
        timestamp: 2,
      });
      await new Promise(r => setTimeout(r, 50));
      expect(t.atCaller.ice_candidate).toEqual([]);

      // The callee's side: the caller's device that rang is gone from Alice's roster.
      const u = await answered();
      u.roster.set(ALICE, []);
      expect(await u.onPhone.removedFromRoster(ALICE)).toEqual({ direct: [CALL], mesh: null });
    });

    it("a ring still out keeps the devices on the roster and ends no other", async () => {
      const t = await setup();
      const atPhone = record(t.onPhone);
      const atTablet = record(t.onTablet);
      t.caller.setPeer(CALL, BOB);
      await t.caller.sendInviteToUser(BOB, invite);
      await until(() => atPhone.invite.length === 1 && atTablet.invite.length === 1, "both rings");
      t.roster.set(BOB, [phone]);
      // Nothing answered: no call is bound to the tablet, so none ends.
      expect(await t.caller.removedFromRoster(BOB)).toEqual({ direct: [], mesh: null });
      // A removal that names another account's device ends nothing either.
      expect(await t.caller.removedFromRoster(ALICE)).toEqual({ direct: [], mesh: null });
      const before = t.doors.carried.length;
      await t.caller.sendCancel(CALL, DM);
      // The ring's end goes to the devices still on the roster.
      expect(t.doors.carried.slice(before).map(c => c.to)).toEqual([phone.deviceId]);
    });

    it("the group call's party on a removed device is named, and nothing of it is opened again", async () => {
      const t = await setup();
      const GROUP = "a".repeat(32);
      const mesh = t.caller.startMesh(GROUP);
      await mesh.partyJoined({ userId: BOB, deviceId: phone.deviceId, joinSeq: 1 });
      t.roster.set(BOB, [tablet]);
      // MUTATION: the mesh party left out — its pair runs on until this phone signals.
      expect(await t.caller.removedFromRoster(BOB)).toEqual({
        direct: [],
        mesh: { callId: GROUP, userId: BOB },
      });
      expect(mesh.isRemoved(BOB, phone.deviceId)).toBe(true);
      expect(mesh.isRemoved(BOB, tablet.deviceId)).toBe(false);
    });
  });

  it("the door is read once when warmed at the tap, and the ring follows on it", async () => {
    const t = await setup();
    t.caller.warmLink(CALL, BOB);
    // MUTATION: the warm read dropped — nothing is read until the ring.
    expect(t.doors.linkReads).toEqual([BOB]);
    t.caller.setPeer(CALL, BOB);
    await t.caller.sendInviteToUser(BOB, invite);
    // MUTATION: a second read in ring() — the warm bought nothing.
    expect(t.doors.linkReads).toEqual([BOB]);
    expect(t.doors.carried.filter(c => c.ring?.phase === "start")).toHaveLength(2);
  });

  it("a hang-up after the warm read, before the ring, sends nothing and leaves no context", async () => {
    const t = await setup();
    t.caller.warmLink(CALL, BOB);
    // The teardown, as CallManager runs it: the end, then the context cleared.
    await t.caller.sendEnd({
      callId: CALL,
      conversationId: DM,
      enderId: ALICE,
      reason: CallEndReason.LOCAL_HANGUP,
      duration: 0,
      timestamp: 2,
    });
    t.caller.clearPeer(CALL);
    expect(t.doors.carried).toEqual([]);
    expect(mockRingWords).toEqual([]);
    expect(t.caller.hasCallContext(CALL)).toBe(false);
  });

  it("a failed warm read is not kept: the ring reads the door again", async () => {
    const t = await setup();
    t.doors.failNextLink = true;
    t.caller.warmLink(CALL, BOB);
    await new Promise(r => setTimeout(r, 0));
    t.caller.setPeer(CALL, BOB);
    // MUTATION: the rejected read cached — the ring fails on the warm's lost socket.
    await t.caller.sendInviteToUser(BOB, invite);
    expect(t.doors.linkReads).toEqual([BOB, BOB]);
    expect(t.doors.carried.filter(c => c.ring?.phase === "start")).toHaveLength(2);
  });

  describe("a door closed under the call", () => {
    const first = "d".repeat(32);
    const renewed = "e".repeat(32);

    it("a 1:1 frame after DOOR_CLOSED goes through the door read again", async () => {
      const t = await setup();
      const atPhone = record(t.onPhone);
      t.caller.setPeer(CALL, BOB);
      await t.caller.sendInviteToUser(BOB, invite);
      await until(() => atPhone.invite.length === 1, "the ring");
      // Bob's door renewed mid-call: the old one answers DOOR_CLOSED.
      t.doors.serverClosed.add(first);
      t.doors.doorOf.set(BOB, renewed);
      // MUTATION: the rule left in deliverMeshFrame alone — the 1:1 call's frames fail for good.
      const before = t.doors.carried.length;
      await t.caller.sendIceCandidate({
        callId: CALL,
        conversationId: DM,
        senderId: ALICE,
        candidate: JSON.stringify({ candidate: "candidate:1", sdpMid: "0", sdpMLineIndex: 0 }),
        timestamp: 3,
      });
      expect(t.doors.markedClosed).toEqual([first]);
      const ice = t.doors.carried.slice(before);
      expect(ice.map(c => [c.route.kind, c.door])).toEqual([
        ["relayed", renewed],
        ["relayed", renewed],
      ]);
      expect(t.doors.linkReads).toEqual([BOB, BOB]);
    });

    it("a ring's end through a door closed since the ring goes through the door read again", async () => {
      const t = await setup();
      t.caller.setPeer(CALL, BOB);
      await t.caller.sendInviteToUser(BOB, invite);
      t.doors.serverClosed.add(first);
      t.doors.doorOf.set(BOB, renewed);
      // MUTATION: the end outside the rule — the callee's phones ring on after the cancel.
      await t.caller.sendCancel(CALL, DM);
      const ends = t.doors.carried.filter(c => c.ring?.phase === "end");
      expect(ends.map(c => c.door)).toEqual([renewed, renewed]);
      expect(t.doors.markedClosed).toEqual([first]);
    });

    it("a ring that meets DOOR_CLOSED reads the door once more and rings through it", async () => {
      const t = await setup();
      t.doors.serverClosed.add(first);
      t.doors.doorOf.set(BOB, first);
      t.caller.setPeer(CALL, BOB);
      t.caller.warmLink(CALL, BOB);
      await new Promise(r => setTimeout(r, 0));
      t.doors.doorOf.set(BOB, renewed);
      // MUTATION: no re-read — the ring fails as DOOR_CLOSED on a door renewed a moment ago.
      await t.caller.sendInviteToUser(BOB, invite);
      const starts = t.doors.carried.filter(c => c.ring?.phase === "start");
      expect(starts.map(c => c.door)).toEqual([renewed, renewed]);
      expect(t.doors.linkReads).toEqual([BOB, BOB]);
    });

    it("a second DOOR_CLOSED fails the ring by name, with one re-read", async () => {
      const t = await setup();
      t.doors.serverClosed.add(first);
      t.doors.serverClosed.add(renewed);
      t.doors.doorOf.set(BOB, first);
      t.caller.setPeer(CALL, BOB);
      t.caller.warmLink(CALL, BOB);
      await new Promise(r => setTimeout(r, 0));
      t.doors.doorOf.set(BOB, renewed);
      // MUTATION: read again on every DOOR_CLOSED — a door that stays closed loops for ever.
      await expect(t.caller.sendInviteToUser(BOB, invite)).rejects.toMatchObject({
        code: "DOOR_CLOSED",
      });
      // The warm read, then at most one more per device's deposit: no loop.
      expect(t.doors.linkReads.length).toBeGreaterThanOrEqual(2);
      expect(t.doors.linkReads.length).toBeLessThanOrEqual(3);
      expect(t.doors.carried.filter(c => c.ring?.phase === "start")).toEqual([]);
    });
  });

  it("a door read that failed is read again by the next frame, not kept for the call", async () => {
    const t = await setup();
    const atCaller = record(t.caller);
    const atPhone = record(t.onPhone);
    t.caller.setPeer(CALL, BOB);
    await t.caller.sendInviteToUser(BOB, invite);
    await until(() => atPhone.invite.length === 1, "the ring");
    t.onPhone.setPeer(CALL, ALICE);
    const ice = (n: number) =>
      t.onPhone.sendIceCandidate({
        callId: CALL,
        conversationId: DM,
        senderId: BOB,
        candidate: JSON.stringify({ candidate: `candidate:${n}`, sdpMid: "0", sdpMLineIndex: 0 }),
        timestamp: n,
      });
    t.doors.failNextLink = true;
    await expect(ice(1)).rejects.toThrow(/door.keys/);
    // MUTATION: the failed read kept — every frame of the call fails on it.
    await ice(2);
    await until(() => atCaller.ice_candidate.length === 1, "the second candidate");
  });
});
