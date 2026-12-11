/**
 * A group call over doors: the ring of an invitee, its end, and the pair
 * frames between parties, with REAL CallSignaling instances and the REAL v2 call crypto
 * (`tests/helpers/callDeviceCrypto.ts`), over a door transport that records how each envelope went.
 *
 * What this pins:
 *   - a ring is one stored deposit per device of the invitee, each its own `r` (phase start, call
 *     kind `mesh`, ring id = the seat), carrying a handshake with `group.seat`; each device hears
 *     `mesh_ring` with its seat and the roster;
 *   - the device that joins answers on the session its ring made: its offer is RELAYED through
 *     the adder's door, and the adder — holding the invitee as rung — holds it until the join is
 *     confirmed (`mesh_unannounced`), then hands it to the pair handler;
 *   - the adder's end of a ring is a stored `call.cancel` with `r` phase end, and a device still
 *     ringing stops (`cancel`);
 *   - nothing of a group call rides the call-signal inbox (signaling-relay serves Spaces alone).
 *
 * MUTATIONS (each fails the named case, on a Jest-mapped copy):
 *   - the ring's r not bound to the mesh kind and its seat     → "rings each device of the invitee with its seat, stored, its own r"
 *   - a pair frame stored instead of relayed                   → "the joiner's offer is relayed, held as unconfirmed, then handed on"
 *   - an unconfirmed join's frame handed on at once            → "the joiner's offer is relayed, held as unconfirmed, then handed on"
 *   - the ring's end left unsent, or sent without r phase end   → "the adder's end of a ring stops a device still ringing"
 *   - a re-invitation sealed on the earlier ring's session      → "a person added again is rung with a handshake of its own"
 *   - a ring's end sealed with no ring's session held           → "a ring's end with no ring's session is refused, never sent as a handshake"
 *   - a newer ring dropped as "a group call already rung here"   → "a newer ring of a group call this device is not in replaces the earlier one"
 *   - clearPeer clears the call while its rings' ends are sealed → "the call's sessions stay until its rings' ends are out"
 *   - a party's group.leave dropped as no group call frame       → "a party's leave is relayed to each joined party and handed on by name"
 */
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => {
    throw new Error("the test hands CallSignaling its infra");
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
  type CallSignalingInfra,
  type GroupCallRing,
} from "@/calling/managers/CallSignaling";
import type { CallDevice, CallLink, CallRoute } from "@/calling/delivery/CallOverDoors";
import { envelopeKind, ENVELOPE_HANDSHAKE } from "@/data/crypto/v2/directEnvelope";
import { RpcError } from "@/infrastructure/sync/types";
import { ringHash, type RingFields } from "@/data/crypto/v2/ringSeal";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { __resetSendHighwaterCache } from "@/data/crypto/v2/sendHighwater";
import type { MeshInbound } from "@/calling/mesh/MeshSignaling";
import { ALICE, ALICE_DEVICE, BOB, party, type Party } from "../helpers/v2Party";
import { deviceCrypto } from "../helpers/callDeviceCrypto";

jest.setTimeout(20_000);
beforeAll(() => runRngHealthCheck());

const CALL = "9".repeat(32);
const SEAT_A = "a".repeat(32);
const SEAT_B = "b".repeat(32);
const SEAT_B2 = "c".repeat(32);

interface Carried {
  from: string;
  to: string;
  route: CallRoute;
  door: string;
  handshake: boolean;
  ring?: Omit<RingFields, "ringDepositId"> & { ringDepositId: string };
  r?: Uint8Array;
}

class Doors {
  readonly carried: Carried[] = [];
  readonly sinks = new Map<string, { userId: string; sig: CallSignaling }>();
  readonly devicesOf = new Map<string, string[]>();
  readonly lastRingFields = new Map<Uint8Array, Carried["ring"]>();
  /** When set, the next ring END waits here before it lands (a slow deposit). */
  holdEnd: Promise<void> | null = null;
  /** A device's next ring ENDs refused with these errors (a lost socket), one per attempt. */
  readonly refuseEnd = new Map<string, Error[]>();
  /** Every ring END send tried, refused or not: to whom, under which deposit id. */
  readonly endAttempts: Array<{ to: string; depositId: string }> = [];
  /** A ring START to this device waits here before it lands (a slow deposit), by device. */
  readonly holdStart = new Map<string, Promise<void>>();
  /** A ring START to one of these devices is refused with its error. */
  readonly refuseRing = new Map<string, Error>();
  /** The door each person's link is read through now (a default one when unset). */
  readonly doorOf = new Map<string, string>();
  /** Doors the server answers DOOR_CLOSED on. */
  readonly serverClosed = new Set<string>();
  /** Doors this device recorded closed, and how often each person's link was read. */
  readonly markedClosed: string[] = [];
  readonly reads = new Map<string, number>();
  /** A door recorded closed hands out this one next (the keeper's renewal), by closed door. */
  readonly renewOnClose = new Map<string, string>();

  linkOf(
    self: { userId: string; deviceId: string },
    userId: string,
    opts: { own?: boolean },
  ): CallLink {
    const doorId = this.doorOf.get(userId) ?? "d".repeat(32);
    return {
      userId,
      door: { doorId, token: "t", expiresMin: 1, handshake: null } as CallLink["door"],
      devices: (this.devicesOf.get(userId) ?? [])
        .filter(d => !(opts.own && d === self.deviceId))
        .map(deviceId => ({
          deviceId,
          target: { mailboxId: `m-${deviceId}` } as CallDevice["target"],
        })),
    };
  }

  as(self: { userId: string; deviceId: string }) {
    return {
      requireRingKey: async () => "A".repeat(43) + "=",
      openLink: async (userId: string, opts: { own?: boolean } = {}): Promise<CallLink> => {
        this.reads.set(userId, (this.reads.get(userId) ?? 0) + 1);
        return this.linkOf(self, userId, opts);
      },
      doorClosed: async (link: CallLink) => {
        this.markedClosed.push(link.door.doorId);
        const renewed = this.renewOnClose.get(link.door.doorId);
        if (renewed) this.doorOf.set(link.userId, renewed);
      },
      newDepositId: () => Math.random().toString(16).slice(2).padEnd(32, "0").slice(0, 32),
      sealRingFor: async (
        device: CallDevice,
        _key: string,
        fields: Omit<RingFields, "ringDepositId">,
        ringDepositId: string,
      ) => {
        const r = new Uint8Array(797);
        r.set(new TextEncoder().encode(`${device.deviceId}|${fields.phase}|${ringDepositId}`), 13);
        this.lastRingFields.set(r, { ...fields, ringDepositId });
        return r;
      },
      ownRingKey: async () => "B".repeat(43) + "=",
      send: async (link: CallLink, device: CallDevice, envelope: Uint8Array, route: CallRoute) => {
        if (this.serverClosed.has(link.door.doorId)) {
          throw new RpcError({
            code: "DOOR_CLOSED" as never,
            message: "this door does not open",
            retryable: false,
          });
        }
        const ring = route.kind === "stored" ? route.ring : undefined;
        const refused = ring?.phase === "start" ? this.refuseRing.get(device.deviceId) : undefined;
        if (refused) throw refused;
        if (ring?.phase === "end" && route.kind === "stored") {
          this.endAttempts.push({ to: device.deviceId, depositId: route.depositId ?? "" });
          const endRefusal = this.refuseEnd.get(device.deviceId)?.shift();
          if (endRefusal) throw endRefusal;
        }
        const heldStart = ring?.phase === "start" ? this.holdStart.get(device.deviceId) : undefined;
        if (heldStart) {
          this.holdStart.delete(device.deviceId);
          await heldStart;
        }
        if (ring?.phase === "end" && this.holdEnd) {
          const hold = this.holdEnd;
          this.holdEnd = null;
          await hold;
        }
        this.carried.push({
          from: self.deviceId,
          to: device.deviceId,
          route,
          door: link.door.doorId,
          handshake: envelopeKind(envelope) === ENVELOPE_HANDSHAKE,
          ...(ring ? { r: ring.r, ring: this.lastRingFields.get(ring.r) } : {}),
        });
        const sink = this.sinks.get(device.deviceId);
        if (!sink) return;
        setTimeout(() => {
          void sink.sig.receive({
            senderUserId: self.userId,
            senderDeviceId: self.deviceId,
            envelope,
            handshake: envelopeKind(envelope) === ENVELOPE_HANDSHAKE,
            via: route.kind === "relayed" ? "relayed" : "stored",
          });
        }, 0);
      },
    };
  }
}

async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 400 && !check(); i++) await new Promise(r => setTimeout(r, 5));
  if (!check()) throw new Error(`timed out waiting for ${what}`);
}

describe("a group call over doors", () => {
  let alice: Party;
  let phone: Party;
  let tablet: Party;
  let instances: CallSignaling[];

  beforeEach(() => {
    (SecureStore as unknown as { __store: Map<string, string> }).__store.clear();
    __resetSendHighwaterCache();
    mockContacts.clear();
    mockRecords.clear();
    alice = party(ALICE, ALICE_DEVICE, 0x10);
    phone = party(BOB, "bob-phone", 0x40);
    tablet = party(BOB, "bob-tablet", 0x70);
    instances = [];
  });
  afterEach(() => instances.forEach(i => i.cleanup()));

  async function setup(opts: { callWithoutOpk?: boolean } = {}) {
    const doors = new Doors();
    doors.devicesOf.set(ALICE, [alice.deviceId]);
    doors.devicesOf.set(BOB, [phone.deviceId, tablet.deviceId]);
    mockContacts.set(ALICE, { state: "active", conversation_id: "dm-ab" });
    mockContacts.set(BOB, { state: "active", conversation_id: "dm-ab" });
    const roster = new Map([
      [ALICE, [alice]],
      [BOB, [phone, tablet]],
    ]);
    const make = async (p: Party) => {
      const crypto = await deviceCrypto(p, roster, [], [], opts);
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
    const adder = await make(alice);
    const mesh = adder.startMesh(CALL);
    await mesh.partyJoined({ userId: BOB, deviceId: null, joinSeq: null });
    return { doors, adder, mesh, onPhone: await make(phone), onTablet: await make(tablet) };
  }

  const ringBob = (adder: CallSignaling, seatId = SEAT_B) =>
    adder.ringIntoMesh({
      callId: CALL,
      invitee: BOB,
      seatId,
      seatSecret: "5".repeat(64),
      media: "AUDIO",
      startedAtMs: Date.now(),
      roster: [
        { seat_id: SEAT_A, user_id: ALICE, device_id: ALICE_DEVICE },
        { seat_id: seatId, user_id: BOB, device_id: null },
      ],
      adderTierCert: "cert",
      partyUserIds: [],
    });

  it("rings each device of the invitee with its seat, stored, its own r", async () => {
    const t = await setup();
    const rings: GroupCallRing[] = [];
    t.onPhone.on("mesh_ring", (r: GroupCallRing) => rings.push(r));
    t.onTablet.on("mesh_ring", (r: GroupCallRing) => rings.push(r));
    expect(await ringBob(t.adder)).toBe(2);
    await until(() => rings.length === 2, "both rings");
    for (const c of t.doors.carried) {
      expect(c.handshake).toBe(true);
      expect(c.route).toMatchObject({ kind: "stored", ring: { phase: "start" } });
      expect(c.ring).toMatchObject({
        phase: "start",
        callId: CALL,
        callerUserId: ALICE,
        callKind: "mesh",
        ringId: SEAT_B,
      });
    }
    const phoneRing = t.doors.carried.find(c => c.to === phone.deviceId)!;
    const heard = rings.find(r => r.body.r_hash === ringHash(phoneRing.r!));
    expect(heard).toMatchObject({
      callId: CALL,
      from: ALICE,
      conversationId: "dm-ab",
      body: { seat_id: SEAT_B, seat_secret: "5".repeat(64), origin_call_id: null },
    });
  });

  it("an invitee's door warmed at the add is the one the ring goes through, read once", async () => {
    const t = await setup();
    t.adder.warmMeshLinks(CALL, [BOB]);
    // MUTATION: the warm dropped — the door is read only by the ring.
    expect(t.doors.reads.get(BOB)).toBe(1);
    await ringBob(t.adder);
    expect(t.doors.reads.get(BOB)).toBe(1);
    expect(t.doors.carried.filter(c => c.ring?.phase === "start")).toHaveLength(2);
  });

  it("a group ring that meets DOOR_CLOSED reads the door once more and rings through it", async () => {
    const t = await setup();
    const first = "d".repeat(32);
    const renewed = "e".repeat(32);
    t.adder.warmMeshLinks(CALL, [BOB]);
    // Bob's door renewed after it was read for the add.
    t.doors.serverClosed.add(first);
    t.doors.doorOf.set(BOB, renewed);
    // MUTATION: the ring outside the rule — the add fails as DOOR_CLOSED on a renewed door.
    await ringBob(t.adder);
    const starts = t.doors.carried.filter(c => c.ring?.phase === "start");
    expect(starts.map(c => c.door)).toEqual([renewed, renewed]);
    expect(t.doors.markedClosed[0]).toBe(first);
    expect(t.doors.reads.get(BOB)).toBe(2);
  });

  it("a group ring's end through a door closed since the ring goes through the door read again", async () => {
    const t = await setup();
    const first = "d".repeat(32);
    const renewed = "e".repeat(32);
    await ringBob(t.adder);
    t.doors.serverClosed.add(first);
    t.doors.renewOnClose.set(first, renewed);
    // MUTATION: the end outside the rule — Bob's phones ring on for 30 s after the add ended.
    await t.adder.cancelMeshRings(CALL, [BOB]);
    const ends = t.doors.carried.filter(c => c.ring?.phase === "end");
    expect(ends.map(c => c.door)).toEqual([renewed, renewed]);
    expect(t.doors.markedClosed[0]).toBe(first);
  });

  it("a sibling's call.taken through an own door closed since goes through the own door read again", async () => {
    const t = await setup();
    const first = "d".repeat(32);
    const renewed = "e".repeat(32);
    t.doors.serverClosed.add(first);
    t.doors.renewOnClose.set(first, renewed);
    // MUTATION: the own-door send outside the rule — the sibling rings on after this phone took it.
    await t.onPhone.tellOwnDevicesMeshTaken(CALL, {
      seatId: SEAT_B,
      media: "AUDIO",
      startedAtMs: Date.now(),
      partyUserIds: [],
    });
    const taken = t.doors.carried.filter(c => c.ring?.phase === "end");
    expect(taken.map(c => [c.to, c.door])).toEqual([[tablet.deviceId, renewed]]);
    expect(t.doors.markedClosed).toEqual([first]);
  });

  it("the doors read for an add that did not become a group call are read again by the next", async () => {
    const t = await setup();
    const origin = "o".repeat(32);
    t.adder.warmMeshLinks(origin, [BOB]);
    t.adder.warmMeshLinks(origin, [BOB]);
    expect(t.doors.reads.get(BOB)).toBe(1);
    // MUTATION: not forgotten — the next add to the same 1:1 call reuses a read that may be stale.
    t.adder.forgetWarmedForAdd(origin);
    t.adder.warmMeshLinks(origin, [BOB]);
    expect(t.doors.reads.get(BOB)).toBe(2);
  });

  it("a call ended while a group ring is placed ends every device rung, the ones after the end too", async () => {
    const t = await setup();
    let release: () => void = () => {};
    t.doors.holdStart.set(phone.deviceId, new Promise<void>(r => (release = r)));
    const ringing = ringBob(t.adder);
    await until(
      () => t.doors.carried.some(c => c.to === tablet.deviceId && c.ring?.phase === "start"),
      "the tablet rung while the phone's deposit hangs",
    );
    // The call ends here, as MeshCalls ends it: the rings cancelled, then the call cleared.
    await t.adder.cancelMeshRings(CALL, [BOB]);
    t.adder.clearPeer(CALL);
    release();
    await ringing;
    const starts = t.doors.carried.filter(c => c.ring?.phase === "start").map(c => c.to);
    const ends = t.doors.carried.filter(c => c.ring?.phase === "end").map(c => c.to);
    expect(starts.sort()).toEqual([phone.deviceId, tablet.deviceId].sort());
    // MUTATION: no sweep after the end — the end found no ring, and both phones ring on.
    expect(ends.sort()).toEqual([phone.deviceId, tablet.deviceId].sort());
  });

  it("a refusal on one device and the call's end in the same ring still end the device that rang", async () => {
    const t = await setup();
    t.doors.refuseRing.set(
      phone.deviceId,
      new RpcError({
        code: "CALL_DECLINED_BY_RECIPIENT" as never,
        message: "calls off",
        retryable: false,
      }),
    );
    let release: () => void = () => {};
    t.doors.holdStart.set(tablet.deviceId, new Promise<void>(r => (release = r)));
    const ringing = ringBob(t.adder);
    await new Promise(r => setTimeout(r, 50));
    // The call ends while the tablet's deposit is on its way.
    await t.adder.cancelMeshRings(CALL, [BOB]);
    t.adder.clearPeer(CALL);
    release();
    await expect(ringing).rejects.toMatchObject({ code: "CALL_DECLINED_BY_RECIPIENT" });
    const starts = t.doors.carried.filter(c => c.ring?.phase === "start").map(c => c.to);
    const ends = t.doors.carried.filter(c => c.ring?.phase === "end").map(c => c.to);
    expect(starts).toEqual([tablet.deviceId]);
    // MUTATION: the refusal's ends through `cancelMeshRings(callId)` — the call is gone, and the
    // tablet rings on.
    expect(ends).toEqual([tablet.deviceId]);
  });

  describe("a group ring's ends: owed until answered, one at a time, sealed once", () => {
    const lost = () =>
      new RpcError({ code: "SERVER_ERROR" as never, message: "socket lost", retryable: true });
    const endsTo = (t: { doors: Doors }) =>
      t.doors.carried.filter(c => c.ring?.phase === "end").map(c => c.to);

    it("a failed group end is sent again by the next cancel", async () => {
      const t = await setup();
      await ringBob(t.adder);
      // The phone's end fails at its send and at the one more pass.
      t.doors.refuseEnd.set(phone.deviceId, [lost(), lost()]);
      await t.adder.cancelMeshRings(CALL, [BOB]);
      expect(endsTo(t)).toEqual([tablet.deviceId]);
      // MUTATION: the entry deleted before the send — the next cancel finds nothing to end.
      await t.adder.cancelMeshRings(CALL, [BOB]);
      expect(endsTo(t).sort()).toEqual([phone.deviceId, tablet.deviceId].sort());
    });

    it("an end in flight is not sent twice", async () => {
      const t = await setup();
      await ringBob(t.adder);
      let release: () => void = () => {};
      t.doors.holdEnd = new Promise<void>(r => (release = r));
      const first = t.adder.cancelMeshRings(CALL, [BOB]);
      await until(() => t.doors.holdEnd === null, "the first end on its way");
      const second = t.adder.cancelMeshRings(CALL, [BOB]);
      release();
      await Promise.all([first, second]);
      // MUTATION: no ending set — the second cancel sends the ends the first is sending.
      expect(endsTo(t).sort()).toEqual([phone.deviceId, tablet.deviceId].sort());
    });

    it("a retry re-sends the same deposit", async () => {
      const t = await setup();
      await ringBob(t.adder);
      t.doors.refuseEnd.set(phone.deviceId, [lost()]);
      await t.adder.cancelMeshRings(CALL, [BOB]);
      const toPhone = t.doors.endAttempts.filter(a => a.to === phone.deviceId);
      expect(toPhone).toHaveLength(2);
      // MUTATION: sealed again — the retry is a second deposit, and a second handshake step.
      expect(toPhone[1]!.depositId).toBe(toPhone[0]!.depositId);
      expect(endsTo(t).sort()).toEqual([phone.deviceId, tablet.deviceId].sort());
    });
  });

  it("a device whose ring is refused logs the server's code and reason", async () => {
    const t = await setup();
    const { logger } = await import("@/infrastructure/logger");
    const warn = jest.spyOn(logger, "warn");
    t.doors.refuseRing.set(
      phone.deviceId,
      new RpcError({
        code: "RATE_LIMITED",
        message: "door_key_claim_budget",
        retryable: true,
        details: { reason: "door_key_claim_budget", retry_after: 60 },
      }),
    );
    expect(await ringBob(t.adder)).toBe(1);
    // MUTATION: the class name alone — a limit reads as an unknown failure.
    expect(warn).toHaveBeenCalledWith(
      "call.mesh.ring_device_failed",
      expect.objectContaining({
        code: "RATE_LIMITED",
        reason: "door_key_claim_budget",
      }),
    );
    warn.mockRestore();
  });

  it("the joiner's offer is relayed, held as unconfirmed, then handed on", async () => {
    const t = await setup();
    const rang: GroupCallRing[] = [];
    t.onPhone.on("mesh_ring", (r: GroupCallRing) => rang.push(r));
    await ringBob(t.adder);
    await until(() => rang.length === 1, "the ring");
    // Bob's phone joins (seat joined under join 2) and offers to Alice on its ring's session.
    const bobMesh = t.onPhone.startMesh(CALL);
    await bobMesh.partyJoined({ userId: ALICE, deviceId: ALICE_DEVICE, joinSeq: 1 });
    const unannounced: Array<{ userId: string; joinSeq: number }> = [];
    const frames: MeshInbound[] = [];
    t.adder.on("mesh_unannounced", (u: { userId: string; joinSeq: number }) => unannounced.push(u));
    t.adder.on("mesh_frame", (f: MeshInbound) => frames.push(f));
    const before = t.doors.carried.length;
    await bobMesh.send(ALICE, {
      type: "call.mesh.offer",
      joinSeq: 2,
      offerSeq: 1,
      sdp: JSON.stringify({ type: "offer", sdp: "v=0" }),
    });
    const offer = t.doors.carried[before]!;
    expect(offer).toMatchObject({ from: phone.deviceId, to: ALICE_DEVICE, handshake: false });
    expect(offer.route).toEqual({ kind: "relayed" });
    await until(() => unannounced.length === 1, "the unconfirmed join");
    expect(unannounced[0]).toMatchObject({ userId: BOB, joinSeq: 2 });
    expect(frames).toEqual([]);
    // The server's state says Bob's seat joined under 2: the frame is handed on.
    const released = await t.mesh.partyJoined({ userId: BOB, deviceId: null, joinSeq: 2 });
    expect(released.map(r => r.data.type)).toEqual(["call.mesh.offer"]);
    expect(t.mesh.party(BOB)?.deviceId).toBe(phone.deviceId);
  });

  it("a party's leave is relayed to each joined party and handed on by name", async () => {
    // A party that hung up was learned at the others' next beat, or when
    // their pair to it died. Its `group.leave` is what wakes them (`MeshCalls.onPartyLeaving`).
    const t = await setup();
    const rang: GroupCallRing[] = [];
    t.onPhone.on("mesh_ring", (r: GroupCallRing) => rang.push(r));
    await ringBob(t.adder);
    await until(() => rang.length === 1, "the ring");
    const bobMesh = t.onPhone.startMesh(CALL);
    await bobMesh.partyJoined({ userId: ALICE, deviceId: ALICE_DEVICE, joinSeq: 1 });
    const unannounced: unknown[] = [];
    t.adder.on("mesh_unannounced", (u: unknown) => unannounced.push(u));
    await bobMesh.send(ALICE, {
      type: "call.mesh.offer",
      joinSeq: 2,
      offerSeq: 1,
      sdp: JSON.stringify({ type: "offer", sdp: "v=0" }),
    });
    await until(() => unannounced.length === 1, "the unconfirmed join");
    await t.mesh.partyJoined({ userId: BOB, deviceId: null, joinSeq: 2 });
    const leaving: unknown[] = [];
    t.adder.on("mesh_party_leaving", (e: unknown) => leaving.push(e));
    const before = t.doors.carried.length;
    await bobMesh.broadcast({ type: "group.leave", joinSeq: 2 });
    expect(t.doors.carried[before]).toMatchObject({
      from: phone.deviceId,
      to: ALICE_DEVICE,
      route: { kind: "relayed" },
    });
    await until(() => leaving.length === 1, "the leave");
    expect(leaving).toEqual([{ callId: CALL, userId: BOB, joinSeq: 2 }]);
  });

  /** Bob's phone joined and its first frame to Alice went (through Alice's first door). */
  async function bobJoined() {
    const t = await setup();
    const rang: GroupCallRing[] = [];
    t.onPhone.on("mesh_ring", (r: GroupCallRing) => rang.push(r));
    await ringBob(t.adder);
    await until(() => rang.length === 1, "the ring");
    const bobMesh = t.onPhone.startMesh(CALL);
    await bobMesh.partyJoined({ userId: ALICE, deviceId: ALICE_DEVICE, joinSeq: 1 });
    const offer = (offerSeq: number) =>
      bobMesh.send(ALICE, {
        type: "call.mesh.offer",
        joinSeq: 2,
        offerSeq,
        sdp: JSON.stringify({ type: "offer", sdp: "v=0" }),
      });
    await offer(1);
    return { ...t, offer, toAlice: () => t.doors.carried.filter(c => c.to === ALICE_DEVICE) };
  }

  it("a door closed mid-call is read again once, and the frame goes through the new one", async () => {
    const t = await bobJoined();
    const first = "d".repeat(32);
    const renewed = "e".repeat(32);
    expect(t.toAlice().map(c => c.door)).toEqual([first]);
    expect(t.doors.reads.get(ALICE)).toBe(1);
    // Alice's door renewed: the old one answers DOOR_CLOSED, the next read hands out the new.
    t.doors.serverClosed.add(first);
    t.doors.doorOf.set(ALICE, renewed);
    // MUTATION: rethrown — every later frame of the call fails on the closed door.
    await t.offer(2);
    expect(t.doors.markedClosed).toEqual([first]);
    expect(t.toAlice().map(c => c.door)).toEqual([first, renewed]);
    // The new link is the call's now: the next frame reads nothing again.
    await t.offer(3);
    expect(t.toAlice().map(c => c.door)).toEqual([first, renewed, renewed]);
    expect(t.doors.reads.get(ALICE)).toBe(2);
  });

  it("a door closed with no other to read fails the frame by its code, once", async () => {
    const t = await bobJoined();
    t.doors.serverClosed.add("d".repeat(32));
    // The keeper hands out the same door again (nothing else held): no loop, the refusal.
    await expect(t.offer(2)).rejects.toMatchObject({ code: "DOOR_CLOSED" });
    expect(t.doors.markedClosed).toHaveLength(1);
    expect(t.doors.reads.get(ALICE)).toBe(2);
  });

  it("the adder's end of a ring stops a device still ringing", async () => {
    const t = await setup();
    const rang: GroupCallRing[] = [];
    const cancelled: Array<{ callId: string }> = [];
    t.onTablet.on("mesh_ring", (r: GroupCallRing) => rang.push(r));
    t.onTablet.on("cancel", (c: { callId: string }) => cancelled.push(c));
    await ringBob(t.adder);
    await until(() => rang.length === 1, "the ring");
    const before = t.doors.carried.length;
    await t.adder.cancelMeshRings(CALL, [BOB]);
    const ends = t.doors.carried.slice(before);
    expect(ends.map(e => e.to).sort()).toEqual([phone.deviceId, tablet.deviceId].sort());
    for (const e of ends) {
      expect(e.route).toMatchObject({ kind: "stored", ring: { phase: "end" } });
      expect(e.ring).toMatchObject({ phase: "end", callKind: "mesh", ringId: SEAT_B });
    }
    await until(() => cancelled.length === 1, "the ring's end");
    expect(cancelled[0]).toMatchObject({ callId: CALL });
  });

  it("a ring the invitee answered is settled: nothing is ended", async () => {
    const t = await setup();
    await ringBob(t.adder);
    expect(t.adder.unsettledMeshRings(CALL)).toEqual([BOB]);
    t.adder.settleMeshRings(CALL, [SEAT_B]);
    expect(t.adder.unsettledMeshRings(CALL)).toEqual([]);
    const before = t.doors.carried.length;
    await t.adder.cancelMeshRings(CALL, [BOB]);
    // MUTATION: nothing settled — Bob, who answered, is sent a ring end.
    expect(t.doors.carried.slice(before).filter(c => c.ring?.phase === "end")).toEqual([]);
  });

  it("a ring being placed is unsettled, and settled while being placed leaves nothing", async () => {
    const t = await setup();
    let release: () => void = () => {};
    t.doors.holdStart.set(phone.deviceId, new Promise<void>(r => (release = r)));
    const ringing = ringBob(t.adder);
    await until(
      () => t.doors.carried.some(c => c.to === tablet.deviceId && c.ring?.phase === "start"),
      "the tablet rung while the phone's deposit hangs",
    );
    expect(t.adder.unsettledMeshRings(CALL)).toEqual([BOB]);
    t.adder.settleMeshRings(CALL, [SEAT_B]);
    release();
    await ringing;
    // MUTATION: the settlement not tested at the ring's exit — the answered ring is owed an end.
    expect(t.adder.unsettledMeshRings(CALL)).toEqual([]);
  });

  it("a person added again is rung with a handshake of its own", async () => {
    // Declined (or missed), then added again into the same call — a new
    // seat. The earlier ring's session went with that ring on the invitee's phone; a ring sealed
    // on it is a ratchet frame no phone reads as a ring, and the answer waits for a seat that
    // never opens. Each device of this harness holds ONE one-time prekey, spent by the first
    // ring; the second takes the bundle without one (a door's pool hands out a fresh one).
    const t = await setup({ callWithoutOpk: true });
    const rang: GroupCallRing[] = [];
    t.onTablet.on("mesh_ring", (r: GroupCallRing) => rang.push(r));
    await ringBob(t.adder);
    await until(() => rang.length === 1, "the first ring");
    // The tablet declined it: its ring's session is gone here.
    t.onTablet.forgetMeshRing(CALL);
    const before = t.doors.carried.length;
    await ringBob(t.adder, SEAT_B2);
    const again = t.doors.carried.slice(before);
    expect(again.map(c => c.to).sort()).toEqual([phone.deviceId, tablet.deviceId].sort());
    for (const c of again) expect(c.handshake).toBe(true);
    await until(() => rang.length === 2, "the second ring");
    expect(rang[1]!.body.seat_id).toBe(SEAT_B2);
  });

  it("a ring's end with no ring's session is refused, never sent as a handshake", async () => {
    const t = await setup();
    const rang: GroupCallRing[] = [];
    t.onTablet.on("mesh_ring", (r: GroupCallRing) => rang.push(r));
    await ringBob(t.adder);
    await until(() => rang.length === 1, "the ring");
    // The call's sessions went before the end was sealed (the call cleared under it).
    t.mesh.clear();
    const before = t.doors.carried.length;
    await t.adder.cancelMeshRings(CALL, [BOB]);
    expect(t.doors.carried.slice(before)).toEqual([]);
  });

  it("a newer ring of a group call this device is not in replaces the earlier one", async () => {
    // The earlier ring's end never reached the tablet, which still holds it;
    // the person is added again onto a new seat.
    const t = await setup({ callWithoutOpk: true });
    const rang: GroupCallRing[] = [];
    t.onTablet.on("mesh_ring", (r: GroupCallRing) => rang.push(r));
    await ringBob(t.adder);
    await until(() => rang.length === 1, "the first ring");
    await ringBob(t.adder, SEAT_B2);
    await until(() => rang.length === 2, "the newer ring");
    expect(rang[1]!.body.seat_id).toBe(SEAT_B2);
  });

  it("the call's sessions stay until its rings' ends are out", async () => {
    const t = await setup();
    const rang: GroupCallRing[] = [];
    const cancelled: Array<{ callId: string }> = [];
    t.onPhone.on("mesh_ring", (r: GroupCallRing) => rang.push(r));
    t.onTablet.on("mesh_ring", (r: GroupCallRing) => rang.push(r));
    t.onPhone.on("cancel", (c: { callId: string }) => cancelled.push(c));
    t.onTablet.on("cancel", (c: { callId: string }) => cancelled.push(c));
    await ringBob(t.adder);
    await until(() => rang.length === 2, "the rings");
    // The first end's deposit is slow; the teardown clears the call meanwhile.
    let release: () => void = () => {};
    t.doors.holdEnd = new Promise<void>(r => (release = r));
    const before = t.doors.carried.length;
    const cancelling = t.adder.cancelMeshRings(CALL, [BOB]);
    await until(() => t.doors.holdEnd === null, "the first end in flight");
    t.adder.clearPeer(CALL);
    expect(t.adder.meshOf(CALL)).toBeNull();
    release();
    await cancelling;
    const ends = t.doors.carried.slice(before);
    expect(ends.map(e => e.to).sort()).toEqual([phone.deviceId, tablet.deviceId].sort());
    for (const e of ends) expect(e.handshake).toBe(false);
    await until(() => cancelled.length === 2, "both rings' ends");
  });
});
