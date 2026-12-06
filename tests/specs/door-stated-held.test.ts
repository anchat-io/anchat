/**
 * The stated door: a door of ours counts as the peer's
 * road to us only when the peer's last word NAMED it (`holds_door` → `peer_names`).
 *
 *  - `statedDoors`: the one door `peer_names` names, of the current generation (`to_gen`),
 *    unexpired, minted by a device the own roster lists, the relation open;
 *  - `heldDoorToState`: the door a hand-over names — the open door RECEIVED LAST, never a closed
 *    or expired one, never the friend QR a request goes through;
 *  - the record merge: words last-writer-wins on `at`, `to_gen` max dropping older handed doors,
 *    `revoked_to` a union dropping the doors it names (6d T5), `proofed`/`box` either copy's,
 *    `received_at` min, `handover_refused` last word, the 6b and 6c stamps read and dropped;
 *  - the peer's words ordered by its `said_at` on the server's clock, clamped (6d T2);
 *  - a box adopted from a peer that names a standing door of ours unsays nothing (6d T8);
 *  - the control bound holds `holds_door` to a door id, and a statement fits;
 *  - the statement admits nobody: nothing that judges a sender reads any of it.
 */
import { readFileSync } from "node:fs";
import { requestDm } from "@/core/use-cases/dm/requestDm";
import { acceptDm } from "@/core/use-cases/dm/acceptDm";
import { PairDoors } from "@/infrastructure/grouplog/pairDoors";
import { resolve } from "node:path";
import {
  heldDoorToState,
  newContact,
  readContact,
  statedDoors,
  type ContactBody,
  type DoorToPeer,
  type HandedDoor,
} from "@/infrastructure/delivery/doorKeeper";
import { deliver, goLive, makeParty, type Party } from "../helpers/w1Party";
import { mergeRecord, validateRecordBody } from "@/data/crypto/v2/accountRecord";
import {
  DM_CONTROL_DOOR_ID_MAX,
  requireDmControlFieldBounds,
} from "@/data/crypto/v2/dmControlBounds";
import { ControlTooLargeError } from "@/data/crypto/v2/padding";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const introOf = (p: Party): HandedDoor =>
  JSON.parse(
    (
      p.db.raw.prepare(`SELECT body FROM account_records_local WHERE kind = 'intro'`).get() as {
        body: string;
      }
    ).body,
  );

const NOW_MIN = 30_000_000;
const NOW_MS = NOW_MIN * 60_000;
const hex = (n: number) => n.toString(16).padStart(32, "0");
const OWN = new Set(["dev-a", "dev-b"]);

const handed = (n: number, over: Partial<DoorToPeer> = {}): DoorToPeer => ({
  door_id: hex(n),
  token: `t${n}.mac`,
  expires_min: NOW_MIN + 5000,
  issued_by_device: "dev-a",
  handed_at: NOW_MS - 1000,
  ...over,
});

const contact = (over: Partial<ContactBody> = {}): ContactBody => ({
  conversation_id: "c-1",
  generation: 1,
  state: "active",
  state_at: 1,
  doors_from_peer: [],
  doors_to_peer: [],
  exempt: { ghost_trail: false, wallet_cloak: false, voice_mask: false, set_at: 1 },
  ...over,
});

const names = (n: number | null, at = NOW_MS - 10) => ({
  peer_names: { door_id: n === null ? null : hex(n), at },
});

describe("statedDoors: the door of ours the peer can provably use", () => {
  const doors = [
    handed(1),
    handed(2),
    handed(3, { expires_min: NOW_MIN }),
    handed(4, { issued_by_device: "dev-removed" }),
  ];

  it("only the door the peer's last word named, unexpired, minted by a listed own device, on an open relation", () => {
    expect(statedDoors(contact({ doors_to_peer: doors, ...names(1) }), NOW_MIN, OWN)).toEqual([
      doors[0],
    ]);
    // MUTATION (any door on record counted): door 2, never named, reads as the peer's road.
    expect(statedDoors(contact({ doors_to_peer: doors }), NOW_MIN, OWN)).toEqual([]);
    // Named none (a door-bearing hand-over without `holds_door`, a box adopted): nothing.
    expect(statedDoors(contact({ doors_to_peer: doors, ...names(null) }), NOW_MIN, OWN)).toEqual(
      [],
    );
    // Named, expired; named, minted by a device the own roster no longer lists.
    expect(statedDoors(contact({ doors_to_peer: doors, ...names(3) }), NOW_MIN, OWN)).toEqual([]);
    expect(statedDoors(contact({ doors_to_peer: doors, ...names(4) }), NOW_MIN, OWN)).toEqual([]);
    // No own roster held: nothing can be judged standing, nothing counts.
    expect(statedDoors(contact({ doors_to_peer: doors, ...names(1) }), NOW_MIN, null)).toEqual([]);
    // A closed relation's handed doors are revoked.
    expect(
      statedDoors(contact({ state: "closed", doors_to_peer: doors, ...names(1) }), NOW_MIN, OWN),
    ).toEqual([]);
  });

  it("a door of an older generation than `to_gen` is not stated, though named", () => {
    const c = contact({ doors_to_peer: [handed(1, { gen: 0 })], to_gen: 1, ...names(1) });
    // MUTATION (`gen` not asked): a door revoked with every other, kept by a sibling, counts.
    expect(statedDoors(c, NOW_MIN, OWN)).toEqual([]);
    expect(
      statedDoors({ ...c, doors_to_peer: [handed(1, { gen: 1 })] }, NOW_MIN, OWN),
    ).toHaveLength(1);
  });
});

describe("heldDoorToState: the door a hand-over names", () => {
  const from = (n: number, over: Record<string, unknown> = {}) => ({
    door_id: hex(n),
    token: `p${n}.mac`,
    expires_min: NOW_MIN + n * 100,
    issuer_device: "peer-1",
    ...over,
  });

  it("the open door received last; never a closed or expired one, never the scanned QR", () => {
    expect(
      heldDoorToState(
        contact({
          doors_from_peer: [
            // The replacement of a sibling's older pool: it expires first, and arrived last.
            from(1, { received_at: 900 }),
            from(3, { received_at: 100 }),
            from(9, { closed_at: 5, received_at: 950 }),
            from(8, { expires_min: NOW_MIN, received_at: 990 }),
          ],
        }),
        NOW_MIN,
      ),
      // MUTATION (the longest-lived named): door 3, the removed device's.
    ).toBe(hex(1));
    // Doors received before the field: by expiry, after every stamped one.
    expect(heldDoorToState(contact({ doors_from_peer: [from(1), from(3)] }), NOW_MIN)).toBe(hex(3));
    expect(
      heldDoorToState(
        contact({ doors_from_peer: [from(5), from(2, { received_at: 1 })] }),
        NOW_MIN,
      ),
    ).toBe(hex(2));
    // The friend QR an unanswered request goes through is not a door we read the roster by.
    expect(
      heldDoorToState(
        contact({
          state: "requested_out",
          scanned_qr: hex(7),
          doors_from_peer: [from(7, { received_at: 9 }), from(2, { received_at: 1 })],
        }),
        NOW_MIN,
      ),
    ).toBe(hex(2));
    expect(heldDoorToState(contact(), NOW_MIN)).toBeNull();
  });
});

describe("the record merge", () => {
  const ctx = { nowMs: NOW_MS, ownDeviceId: "dev-a" };
  const rec = (body: Partial<ContactBody>, setAt: number) => ({
    kind: "contact" as const,
    key: "peer-1",
    setAt,
    body: contact(body),
  });
  const merged = (l: Partial<ContactBody>, r: Partial<ContactBody>) =>
    [mergeRecord(rec(l, 1), rec(r, 2), ctx), mergeRecord(rec(r, 2), rec(l, 1), ctx)].map(
      m => m.body as ContactBody,
    );

  it("words: the later wins on either side, a word naming none included", () => {
    for (const m of merged(names(1, 500), names(null, 900))) {
      // MUTATION (local kept): a sibling's copy from before the peer's newest word unsays it.
      expect(m.peer_names).toEqual({ door_id: null, at: 900 });
    }
    for (const m of merged(
      { named: { door_id: hex(2), at: 700 } },
      { named: { door_id: hex(3), at: 600 } },
    )) {
      expect(m.named).toEqual({ door_id: hex(2), at: 700 });
    }
    for (const m of merged({}, names(4, 1))) expect(m.peer_names?.door_id).toBe(hex(4));
  });

  it("to_gen: the higher kept, and a handed door of a lower generation dropped", () => {
    const old = { doors_to_peer: [handed(1), handed(2)] };
    const revoked = { doors_to_peer: [handed(5, { gen: 1 })], to_gen: 1 };
    for (const m of merged(old, revoked)) {
      // MUTATION (plain union by id): the revoked doors come back from the sibling's copy.
      expect(m.to_gen).toBe(1);
      expect(m.doors_to_peer.map(d => d.door_id)).toEqual([hex(5)]);
    }
  });

  it("received_at: the earlier kept; handover_refused: the later word; the 6b and 6c stamps dropped", () => {
    const door = { door_id: hex(1), token: "p.mac", expires_min: NOW_MIN + 99, issuer_device: "x" };
    for (const m of merged(
      {
        doors_from_peer: [{ ...door, received_at: 400 }],
        handover_refused: { at: 10, wait_ms: 3_600_000 },
      },
      {
        doors_from_peer: [{ ...door, received_at: 300 }],
        // A landed hand-over's word, later: the back-off ends on both sides.
        handover_refused: { at: 20, wait_ms: 0 },
        doors_to_peer: [{ ...handed(1), peer_held_at: 7 } as DoorToPeer],
        ...({ handover_refused_at: 5 } as object),
      },
    )) {
      expect(m.doors_from_peer[0].received_at).toBe(300);
      // MUTATION (max of the waits): one refusal long ago keeps every later one at its wait.
      expect(m.handover_refused).toEqual({ at: 20, wait_ms: 0 });
      expect("peer_held_at" in m.doors_to_peer[0]).toBe(false);
      expect("handover_refused_at" in m).toBe(false);
    }
  });

  it("a door revoked one by one stays gone through a sibling's older copy; the revocations merge as a union", () => {
    const older = { doors_to_peer: [handed(1), handed(2)] };
    const after = {
      doors_to_peer: [handed(2)],
      revoked_to: [{ door_id: hex(1), expires_min: NOW_MIN + 5000 }],
    };
    for (const m of merged(older, after)) {
      // MUTATION (no `revoked_to` in the merge): the refused door returns from the sibling.
      expect(m.doors_to_peer.map(d => d.door_id)).toEqual([hex(2)]);
      expect(m.revoked_to).toEqual([{ door_id: hex(1), expires_min: NOW_MIN + 5000 }]);
    }
    // A revocation past its door's expiry and grace leaves the record.
    for (const m of merged(
      { revoked_to: [{ door_id: hex(9), expires_min: NOW_MIN - 1441 }] },
      {},
    )) {
      expect(m.revoked_to).toBeUndefined();
    }
    // `named` unsaid by a superseding word (no delete): the later wins over the sibling's.
    for (const m of merged(
      { named: { door_id: hex(3), at: 100 } },
      { named: { door_id: null, at: 200 } },
    )) {
      expect(m.named).toEqual({ door_id: null, at: 200 });
    }
  });

  it("a new relation that leaves the previous one's handed doors behind raises `to_gen`", () => {
    const left = contact({ state: "closed", doors_to_peer: [handed(1)], to_gen: 2 });
    const fresh = newContact({
      conversationId: "c-2",
      generation: 2,
      state: "requested_in",
      at: 5,
      previous: left,
    });
    // MUTATION (carried unraised): a sibling's copy of the old relation returns its revoked doors.
    expect(fresh.to_gen).toBe(3);
    expect(fresh.doors_to_peer).toEqual([]);
    for (const m of merged({ ...fresh }, { ...left, state: "active" })) {
      expect(m.doors_to_peer).toEqual([]);
    }
    // A co-member's doors are kept with it: the generation stays.
    const coMember = contact({ state: "co_member", doors_to_peer: [handed(1)], to_gen: 2 });
    expect(
      newContact({
        conversationId: "c-3",
        generation: 3,
        state: "active",
        at: 6,
        previous: coMember,
      }).to_gen,
    ).toBe(2);
  });

  it("T3, T10: `proofed` and `box` are kept when either copy has them", () => {
    for (const m of merged(
      { doors_to_peer: [handed(1), handed(2, { box: true })] },
      { doors_to_peer: [handed(1, { proofed: true }), handed(2)] },
    )) {
      // MUTATION (first copy's flags): the proofed seal is unsaid and the pass forces another.
      expect(m.doors_to_peer.find(d => d.door_id === hex(1))?.proofed).toBe(true);
      expect(m.doors_to_peer.find(d => d.door_id === hex(2))?.box).toBe(true);
    }
  });

  it("U1: `queued` and `plain` are kept when either copy has them: a sibling's copy from before the seal cannot unseal it", () => {
    for (const m of merged(
      { doors_to_peer: [handed(1, { queued: true }), handed(2, { queued: true })] },
      { doors_to_peer: [handed(1, { queued: true, plain: true }), handed(2)] },
    )) {
      // MUTATION (first copy's flags): the plain seal is unsaid, the hand-over reads as on its
      //   way, and the contact is handed nothing more until its door runs out.
      expect(m.doors_to_peer.find(d => d.door_id === hex(1))).toMatchObject({
        queued: true,
        plain: true,
      });
      expect(m.doors_to_peer.find(d => d.door_id === hex(2))?.queued).toBe(true);
    }
  });

  it("the record validator takes the new fields with their types, and the 6b and 6c stamps as read-only", () => {
    const ok = (b: Partial<ContactBody>) => () => validateRecordBody("contact", contact(b));
    expect(ok({ ...names(1), named: { door_id: hex(2), at: 3 }, to_gen: 2 })).not.toThrow();
    expect(ok({ ...names(null), handover_refused: { at: 1, wait_ms: 2 } })).not.toThrow();
    expect(ok({ ...({ handover_refused_at: 1 } as object) })).not.toThrow();
    expect(ok({ named: { door_id: null, at: 1 } })).not.toThrow();
    expect(ok({ revoked_to: [{ door_id: hex(1), expires_min: 2 }] })).not.toThrow();
    expect(ok({ doors_to_peer: [handed(1, { gen: 2, proofed: true, box: true })] })).not.toThrow();
    expect(ok({ doors_to_peer: [handed(1, { queued: true, plain: true })] })).not.toThrow();
    expect(ok({ doors_to_peer: [handed(1, { queued: 1 as never })] })).toThrow();
    expect(ok({ doors_to_peer: [{ ...handed(1), peer_held_at: 7 } as DoorToPeer] })).not.toThrow();
    expect(ok({ peer_names: { door_id: hex(1), at: "1" as never } })).toThrow();
    expect(ok({ named: { door_id: 7 as never, at: 1 } })).toThrow();
    expect(ok({ handover_refused: { at: 1 } as never })).toThrow();
    expect(ok({ revoked_to: [{ door_id: hex(1) }] as never })).toThrow();
    expect(ok({ doors_to_peer: [handed(1, { gen: -1 })] })).toThrow();
    expect(ok({ doors_to_peer: [handed(1, { proofed: "yes" as never })] })).toThrow();
  });
});

describe("the peer's words are ordered by when they were said, on the server's clock", () => {
  async function pair() {
    const A = makeParty("alice");
    const B = makeParty("bob");
    await goLive(A);
    await goLive(B);
    const { conversationId } = await requestDm(
      { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
      A.deps,
    );
    await deliver(A, B);
    await acceptDm({ conversationId }, B.deps);
    await deliver(B, A);
    await deliver(A, B);
    return { A, B };
  }
  const word = async (A: Party, B: Party, holds: string | undefined, saidAt?: number) => {
    await A.db.runInTransaction(tx =>
      A.doors.mergeHandover(
        tx as never,
        { userId: B.userId, deviceId: B.deviceId },
        {
          doors: [],
          ...(holds ? { holds_door: holds } : {}),
          ...(saidAt !== undefined ? { said_at: saidAt } : {}),
        },
      ),
    );
    return (await readContact(A.db as never, B.userId))!.peer_names;
  };

  it("a word said earlier but delivered later changes nothing; a word stamped ahead is clamped to now", async () => {
    const { A, B } = await pair();
    // The accept's word was said at the start; these come after it.
    A.clock.now += 60_000;
    const t = A.clock.now;
    expect(await word(A, B, hex(11), t - 1000)).toEqual({ door_id: hex(11), at: t - 1000 });
    // Said before the held one (a sibling's slower copy): stale, ignored.
    // MUTATION (stamped on arrival): the older word received last outranks the newer one.
    expect(await word(A, B, hex(12), t - 5000)).toEqual({ door_id: hex(11), at: t - 1000 });
    // Stamped a day ahead: clamped to the server's now as this device reads it.
    // MUTATION (not clamped): it outranks every honest word for a day.
    expect(await word(A, B, hex(13), t + 86_400_000)).toEqual({ door_id: hex(13), at: t });
    A.clock.now += 60_000;
    expect(await word(A, B, hex(14), A.clock.now - 1)).toEqual({
      door_id: hex(14),
      at: A.clock.now - 1,
    });
    // No `said_at` (an older build): stamped on arrival, on the server's clock.
    A.clock.serverAheadMs = 5000;
    expect(await word(A, B, hex(15))).toEqual({ door_id: hex(15), at: A.clock.now + 5000 });
  });
});

describe("this account's own words are stamped on the server's clock", () => {
  it("`named` (a hand-over, a statement) and `handover_refused` (a refusal, a landing) carry the server's now, whatever this device's clock says", async () => {
    const A = makeParty("alice");
    const B = makeParty("bob");
    await goLive(A);
    await goLive(B);
    const { conversationId } = await requestDm(
      { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
      A.deps,
    );
    await deliver(A, B);
    await acceptDm({ conversationId }, B.deps);
    await deliver(B, A);
    await deliver(A, B);
    // This device's clock runs three hours behind the server's.
    A.clock.serverAheadMs = 3 * 3600_000;
    const serverNow = () => A.clock.now + 3 * 3600_000;
    const handOver = () =>
      A.db.runInTransaction(async tx => {
        const c = (await readContact(tx as never, B.userId))!;
        return A.doors.queueHandover(tx as never, B.userId, c);
      });
    await handOver();
    // MUTATION (the device clock): a sibling whose clock runs ahead outranks this word for
    //   hours, and the statement it unsays is sent again.
    expect((await readContact(A.db as never, B.userId))!.named?.at).toBe(serverNow());
    const row = A.queued
      .filter(
        q =>
          (q.payload as { type?: string }).type === "door.handover" &&
          (q.payload as { body: { doors: unknown[] } }).body.doors.length > 0,
      )
      .at(-1)!;
    const settle = (outcome: "refused" | "sent") =>
      A.db.runInTransaction(tx =>
        A.planners
          .get("dm.control")!
          .onPeerJobsSettled(
            { outbox_id: row.outbox_id, op: row.op, payload: JSON.stringify(row.payload) } as never,
            outcome,
            tx as never,
            "device-left",
          ),
      );
    A.clock.now += 60_000;
    await settle("refused");
    const refused = (await readContact(A.db as never, B.userId))!;
    expect(refused.handover_refused?.at).toBe(serverNow());
    expect(refused.named).toEqual({ door_id: null, at: serverNow() });
    A.clock.now += 60_000;
    await handOver();
    A.clock.now += 60_000;
    await settle("sent");
    expect((await readContact(A.db as never, B.userId))!.handover_refused).toEqual({
      at: serverNow(),
      wait_ms: 0,
    });
  });
});

describe("a box adopted from a peer that names a standing door of ours unsays nothing", () => {
  it("the word stands while the named door does; once it is gone, the box says none", async () => {
    const A = makeParty("alice");
    const B = makeParty("bob");
    await goLive(A);
    await goLive(B);
    const pairOf = (p: Party) =>
      new PairDoors({
        selfUserId: p.userId,
        deviceId: p.deviceId,
        doors: p.doors,
        records: p.records,
        outbox: { enqueue: async () => ({ outbox_id: "x" }) },
        callWithToken: async () => null,
        verifier: {} as never,
        db: p.db as never,
        nowMs: () => p.clock.now,
        random: () => 0,
      });
    const pA = pairOf(A);
    const pB = pairOf(B);
    // A hands B a box door, B adopts it and hands one back that A adopts; B names A's box door.
    const boxA = await A.db.runInTransaction(tx => pA.handDoorFor(tx as never, B.userId, "g1"));
    const boxB = await B.db.runInTransaction(tx => pB.handDoorFor(tx as never, A.userId, "g1"));
    if (!("door" in boxA) || !("door" in boxB)) throw new Error("no box door");
    await A.db.runInTransaction(tx => pA.adoptDoorFrom(tx as never, B.userId, "g1", boxB.door));
    await A.db.runInTransaction(tx =>
      A.doors.mergeHandover(
        tx as never,
        { userId: B.userId, deviceId: B.deviceId },
        { doors: [], holds_door: boxA.door.doorId, said_at: A.clock.now },
      ),
    );
    // B puts a second group's box: A's word from B stands (its named door still stands).
    const boxB2 = await B.db.runInTransaction(tx => pB.handDoorFor(tx as never, A.userId, "g2"));
    if (!("door" in boxB2)) throw new Error("no box door");
    A.clock.now += 1000;
    await A.db.runInTransaction(tx => pA.adoptDoorFrom(tx as never, B.userId, "g2", boxB2.door));
    // MUTATION (unconditional): the box unsays B's standing word, and A forces a hand-over and a
    //   box for a pair already connected.
    expect((await readContact(A.db as never, B.userId))!.peer_names?.door_id).toBe(
      boxA.door.doorId,
    );
    // A revokes every door it handed B: the named door no longer stands, and B's next box says
    // B reaches A by no door of A's.
    await A.db.runInTransaction(async tx => {
      const c = (await readContact(tx as never, B.userId))!;
      await A.records.put("contact", B.userId, await A.doors.revokeAllHandedTo(tx as never, c), tx);
    });
    const boxB3 = await B.db.runInTransaction(tx => pB.handDoorFor(tx as never, A.userId, "g3"));
    if (!("door" in boxB3)) throw new Error("no box door");
    A.clock.now += 1000;
    await A.db.runInTransaction(tx => pA.adoptDoorFrom(tx as never, B.userId, "g3", boxB3.door));
    expect((await readContact(A.db as never, B.userId))!.peer_names).toEqual({
      door_id: null,
      at: A.clock.now,
    });
  });
});

describe("holds_door on the wire", () => {
  it("bounded to a door id, and a statement (no door, the id alone) is a hand-over that fits", () => {
    const body = (holds: string) => ({
      event_id: "e".repeat(32),
      doors: [{ door_id: hex(1), token: "t.mac", expires_min: 1 }],
      holds_door: holds,
    });
    expect(() =>
      requireDmControlFieldBounds("door.handover", body("f".repeat(DM_CONTROL_DOOR_ID_MAX))),
    ).not.toThrow();
    // MUTATION (unbounded): a writer past the control's capacity is refused only at the seal.
    expect(() =>
      requireDmControlFieldBounds("door.handover", body("f".repeat(DM_CONTROL_DOOR_ID_MAX + 1))),
    ).toThrow(ControlTooLargeError);
    expect(() =>
      requireDmControlFieldBounds("door.handover", {
        event_id: "e".repeat(32),
        doors: [],
        holds_door: "f".repeat(DM_CONTROL_DOOR_ID_MAX),
      }),
    ).not.toThrow();
  });
});

describe("the statement admits nobody", () => {
  it("nothing that judges a sender reads the stated door or the words about it", () => {
    const src = (p: string) => readFileSync(resolve(__dirname, "../../src", p), "utf8");
    for (const judge of [
      "infrastructure/delivery/deliveryPorts.ts",
      "infrastructure/delivery/servedRosterVerifier.ts",
      "infrastructure/delivery/depositPipeline.ts",
      "infrastructure/delivery/dmEventApplier.ts",
      "infrastructure/crypto/DirectMessageCryptoAdapter.ts",
      "data/crypto/v2/rosterProof.ts",
    ]) {
      // MUTATION: a sender judged by a word about doors — a peer's say-so admits a device.
      expect(src(judge)).not.toMatch(
        /statedDoors|peer_names|peer_held_at|holds_door|\.named\b|to_gen|handoverDue/,
      );
    }
    expect(src("infrastructure/delivery/DepositScheduler.ts")).toMatch(/statedDoorsFor/);
    expect(src("infrastructure/grouplog/pairDoors.ts")).toMatch(/statedDoorsIn/);
  });
});
