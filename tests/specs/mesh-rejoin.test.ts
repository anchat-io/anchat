/**
 * A member who left a group call and is added again to the same call connects.
 *
 * Call frames carry the sender's counter, and each phone judges them in a replay window
 * per (call, sending device). The member who left comes back with new signaling: its
 * counter starts at 0 again, on new sessions. The others kept the window of its first
 * stay, so its new offer, ICE and roster were dropped as replays: the others showed
 * "Connecting…" for good. The window now lives as long as the session it judged
 * (`MeshSignaling`): it goes when the party leaves (or a ring replaces the session).
 * What the window refused across stays is still refused: a frame on a forgotten session
 * does not open, and a handshake this call already answered is a replay.
 *
 * Real CallSignaling instances on the real v2 call crypto, over a door network
 * (`callDoorsNet.ts`). Alice added Bob; Carol is in the call. Bob's handshake to Carol
 * is sealed without a one-time prekey (the pool ran dry), so nothing below the call
 * signaling refuses a replay of it.
 *
 * MUTATIONS (each fails the named case, on a Jest-mapped copy):
 *   - partyLeft keeps the party's windows             → "a member who left and is added again connects"
 *   - a handshake answered before is not refused      → "a frame of the first stay is still refused"
 *   - the counter judged before the handshake guard   → "a member who left and is added again connects"
 *     (a late copy of the first stay's handshake spends the number the new one needs)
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

import * as SecureStore from "expo-secure-store";
import { CallSignaling, type GroupCallRing } from "@/calling/managers/CallSignaling";
import type { MeshInbound, MeshSignaling } from "@/calling/mesh/MeshSignaling";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { __resetSendHighwaterCache } from "@/data/crypto/v2/sendHighwater";
import { logger } from "@/infrastructure/logger";
import { ALICE, ALICE_DEVICE, BOB, party, type Party } from "../helpers/v2Party";
import { deviceCrypto } from "../helpers/callDeviceCrypto";
import { CallDoorsNet, until, type Carried } from "../helpers/callDoorsNet";

jest.setTimeout(30_000);
beforeAll(() => runRngHealthCheck());

const CALL = "9".repeat(32);
const CAROL = "33333333-3333-4333-8333-333333333333";
const SEAT_A = "a".repeat(32);
const SEAT_C = "c".repeat(32);
const SEAT_B1 = "b".repeat(32);
const SEAT_B2 = "e".repeat(32);
const ALICE_JOIN = 1;
const CAROL_JOIN = 2;

const offer = (joinSeq: number) => ({
  type: "call.mesh.offer",
  joinSeq,
  offerSeq: 1,
  sdp: JSON.stringify({ type: "offer", sdp: "v=0" }),
});
const ice = (joinSeq: number, n: number) => ({
  type: "call.mesh.ice",
  joinSeq,
  candidate: JSON.stringify({ candidate: `candidate:${n}`, sdpMid: "0", sdpMLineIndex: 0 }),
});

/** What a party's phone handed on of Bob's: opened at once, or released by his confirmed join. */
function heardFrom(sig: CallSignaling, mesh: MeshSignaling, sender: string) {
  const frames: Array<Record<string, unknown>> = [];
  const unannounced: number[] = [];
  sig.on("mesh_frame", (f: MeshInbound) => {
    if (f.from === sender) frames.push(f.data);
  });
  sig.on("mesh_unannounced", (u: { userId: string; joinSeq: number }) => {
    if (u.userId === sender) unannounced.push(u.joinSeq);
  });
  return {
    frames,
    unannounced,
    /** The server's state says the sender's seat joined under `joinSeq`. */
    async confirm(joinSeq: number) {
      const released = await mesh.partyJoined({ userId: sender, deviceId: null, joinSeq });
      frames.push(...released.map(r => r.data));
    },
  };
}

describe("a member who left a group call and is added again", () => {
  let alice: Party;
  let carol: Party;
  let phone: Party;
  let instances: CallSignaling[];
  let replayed: Array<Record<string, unknown>>;

  beforeEach(() => {
    (SecureStore as unknown as { __store: Map<string, string> }).__store.clear();
    __resetSendHighwaterCache();
    alice = party(ALICE, ALICE_DEVICE, 0x10);
    carol = party(CAROL, "carol-phone", 0xa0);
    phone = party(BOB, "bob-phone", 0x40);
    instances = [];
    replayed = [];
    jest.spyOn(logger, "info").mockImplementation(((event: string, fields?: never) => {
      if (event === "call.frame_replayed") replayed.push(fields ?? {});
    }) as never);
  });
  afterEach(() => {
    instances.forEach(i => i.cleanup());
    jest.restoreAllMocks();
  });

  async function setup() {
    const net = new CallDoorsNet();
    net.devicesOf.set(ALICE, [alice.deviceId]);
    net.devicesOf.set(CAROL, [carol.deviceId]);
    net.devicesOf.set(BOB, [phone.deviceId]);
    const roster = new Map([
      [ALICE, [alice]],
      [CAROL, [carol]],
      [BOB, [phone]],
    ]);
    const make = async (p: Party) => {
      const crypto = await deviceCrypto(p, roster, [], [], { callWithoutOpk: true });
      const infra = net.infraFor(p, crypto);
      const sig = new CallSignaling(p.userId, () => infra);
      net.sinks.set(p.deviceId, { userId: p.userId, sig });
      instances.push(sig);
      return sig;
    };
    const atAlice = await make(alice);
    const atCarol = await make(carol);
    const onPhone = await make(phone);
    const aliceMesh = atAlice.startMesh(CALL);
    const carolMesh = atCarol.startMesh(CALL);
    await aliceMesh.partyJoined({ userId: CAROL, deviceId: carol.deviceId, joinSeq: CAROL_JOIN });
    await carolMesh.partyJoined({ userId: ALICE, deviceId: alice.deviceId, joinSeq: ALICE_JOIN });
    const atAliceOfBob = heardFrom(atAlice, aliceMesh, BOB);
    const atCarolOfBob = heardFrom(atCarol, carolMesh, BOB);
    const rings: GroupCallRing[] = [];
    onPhone.on("mesh_ring", (r: GroupCallRing) => rings.push(r));
    return {
      net,
      atAlice,
      atCarol,
      onPhone,
      aliceMesh,
      carolMesh,
      atAliceOfBob,
      atCarolOfBob,
      rings,
    };
  }

  type Net = Awaited<ReturnType<typeof setup>>;

  /**
   * Bob is rung onto `seatId` and joins under `joinSeq`: he offers to Alice (on his
   * ring's session) and sends her `aliceIce` candidates, then offers to Carol (a
   * handshake) and sends her one candidate. Both confirm his join. Returns his mesh
   * and what was carried to Carol.
   */
  async function stay(t: Net, seatId: string, joinSeq: number, aliceIce: number) {
    for (const mesh of [t.aliceMesh, t.carolMesh]) {
      await mesh.partyJoined({ userId: BOB, deviceId: null, joinSeq: null });
    }
    const ringsBefore = t.rings.length;
    await t.atAlice.ringIntoMesh({
      callId: CALL,
      invitee: BOB,
      seatId,
      seatSecret: "5".repeat(64),
      media: "AUDIO",
      startedAtMs: Date.now(),
      roster: [
        { seat_id: SEAT_A, user_id: ALICE, device_id: ALICE_DEVICE },
        { seat_id: SEAT_C, user_id: CAROL, device_id: carol.deviceId },
        { seat_id: seatId, user_id: BOB, device_id: null },
      ],
      adderTierCert: "cert",
      partyUserIds: [CAROL],
    });
    await until(() => t.rings.length === ringsBefore + 1, "the ring");
    const bobMesh = t.onPhone.startMesh(CALL);
    await bobMesh.partyJoined({ userId: ALICE, deviceId: alice.deviceId, joinSeq: ALICE_JOIN });
    await bobMesh.partyJoined({ userId: CAROL, deviceId: carol.deviceId, joinSeq: CAROL_JOIN });

    const atAlice = t.atAliceOfBob.frames.length;
    const atCarol = t.atCarolOfBob.frames.length;
    await bobMesh.send(ALICE, offer(joinSeq));
    for (let i = 0; i < aliceIce; i++) await bobMesh.send(ALICE, ice(joinSeq, i));
    const toCarol = t.net.carried.length;
    await bobMesh.send(CAROL, offer(joinSeq));
    const carolOffer = t.net.carried[toCarol]!;
    expect(carolOffer).toMatchObject({ from: phone.deviceId, to: carol.deviceId, handshake: true });

    await until(
      () => t.atAliceOfBob.unannounced.includes(joinSeq),
      "his join unconfirmed at alice",
    );
    await until(
      () => t.atCarolOfBob.unannounced.includes(joinSeq),
      "his join unconfirmed at carol",
    );
    await t.atAliceOfBob.confirm(joinSeq);
    await t.atCarolOfBob.confirm(joinSeq);
    await until(
      () => t.atAliceOfBob.frames.length === atAlice + 1 + aliceIce,
      "his frames at alice",
    );
    await until(() => t.atCarolOfBob.frames.length === atCarol + 1, "his offer at carol");

    const iceAt = t.net.carried.length;
    await bobMesh.send(CAROL, ice(joinSeq, 99));
    const carolIce = t.net.carried[iceAt]!;
    await until(() => t.atCarolOfBob.frames.length === atCarol + 2, "his candidate at carol");
    expect(t.atAliceOfBob.frames.slice(atAlice)).toEqual(
      [offer(joinSeq), ...Array.from({ length: aliceIce }, (_, i) => ice(joinSeq, i))].map(f =>
        expect.objectContaining({ type: f.type, joinSeq }),
      ),
    );
    expect(t.atCarolOfBob.frames.slice(atCarol)).toEqual([
      expect.objectContaining({ type: "call.mesh.offer", joinSeq }),
      expect.objectContaining({ type: "call.mesh.ice", joinSeq }),
    ]);
    return { bobMesh, carolOffer, carolIce };
  }

  /** Bob hangs up: his signaling lets the call go; the server says his seat is gone. */
  async function leave(t: Net) {
    t.onPhone.clearPeer(CALL);
    await t.aliceMesh.partyLeft(BOB);
    await t.carolMesh.partyLeft(BOB);
  }

  /** Carol answers Bob; his phone opens it: the pair is set up both ways. */
  async function carolAnswers(t: Net, bobMesh: MeshSignaling) {
    const atBob: MeshInbound[] = [];
    t.onPhone.on("mesh_frame", (f: MeshInbound) => {
      if (f.from === CAROL) atBob.push(f);
    });
    await t.carolMesh.send(BOB, {
      type: "call.mesh.answer",
      joinSeq: CAROL_JOIN,
      answersOffer: 1,
      sdp: JSON.stringify({ type: "answer", sdp: "v=0" }),
    });
    await until(() => atBob.length === 1, "carol's answer at bob");
    expect(atBob[0]!.data).toMatchObject({ type: "call.mesh.answer", joinSeq: CAROL_JOIN });
    expect(bobMesh.party(CAROL)?.deviceId).toBe(carol.deviceId);
  }

  it("a member who left and is added again connects", async () => {
    const t = await setup();
    // First stay: Bob's offer to Carol is his frame number 4.
    const first = await stay(t, SEAT_B1, 3, 3);
    await carolAnswers(t, first.bobMesh);
    await leave(t);

    // A copy of his first stay's handshake to Carol lands late, after he left.
    const before = t.atCarolOfBob.frames.length;
    await t.net.deliverAgain(first.carolOffer);
    await t.net.deliverAgain(first.carolIce);

    // Added again, onto a new seat: his counter starts at 0 again, and his new offer
    // to Carol is his frame number 4 once more.
    const second = await stay(t, SEAT_B2, 4, 3);
    await carolAnswers(t, second.bobMesh);
    expect(t.atCarolOfBob.frames.slice(before)).toEqual([
      expect.objectContaining({ type: "call.mesh.offer", joinSeq: 4 }),
      expect.objectContaining({ type: "call.mesh.ice", joinSeq: 4 }),
    ]);
    // The late copy was the only frame refused as replayed.
    expect(replayed).toEqual([
      expect.objectContaining({
        type: "group.offer",
        code: "CALL_FRAME_REPLAYED",
        reason: "a handshake this call answered before",
      }),
    ]);
  });

  it("a frame of the first stay is still refused", async () => {
    const t = await setup();
    // First stay: Bob's offer to Carol is his frame number 6 — a number his second
    // stay does not reach at Carol, so his counter's window alone would take it.
    const first = await stay(t, SEAT_B1, 3, 5);
    await leave(t);
    const second = await stay(t, SEAT_B2, 4, 3);

    const atCarol = t.atCarolOfBob.frames.length;
    const atAlice = t.atAliceOfBob.frames.length;
    await t.net.deliverAgain(first.carolOffer);
    await t.net.deliverAgain(first.carolIce);
    const firstToAlice = t.net.carried.filter(
      (c: Carried) => c.from === phone.deviceId && c.to === ALICE_DEVICE,
    );
    for (const c of firstToAlice.slice(0, 6)) await t.net.deliverAgain(c);
    await new Promise(r => setTimeout(r, 50));
    expect(t.atCarolOfBob.frames.slice(atCarol)).toEqual([]);
    expect(t.atAliceOfBob.frames.slice(atAlice)).toEqual([]);
    expect(replayed).toContainEqual(
      expect.objectContaining({
        type: "group.offer",
        reason: "a handshake this call answered before",
      }),
    );

    // The second stay goes on: his next frame to Carol is taken.
    await second.bobMesh.send(CAROL, ice(4, 7));
    await until(() => t.atCarolOfBob.frames.length === atCarol + 1, "his next candidate");
    expect(t.atCarolOfBob.frames.at(-1)).toMatchObject({ type: "call.mesh.ice", joinSeq: 4 });
  });
});
