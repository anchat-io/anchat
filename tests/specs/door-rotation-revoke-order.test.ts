/**
 * A rotation's `door.revoke` goes BEHIND its hand-over.
 *
 * When a contact's account removes a device, `rotateForRemovedDevices` drops every door handed to
 * the contact from the record and hands one new door. The revoke used to be queued first, with no
 * parent: it always landed first, and an app killed (or a headless wake torn down) before the
 * hand-over landed left the contact holding only closed doors of ours — its DMs waited
 * AWAITING_DOOR until this app ran again. Now:
 *  - the record drops the doors and raises `to_gen` at once, as before;
 *  - the hand-over is queued first, the revoke after it, waiting for the DOOR-BEARING row
 *    (`parent_ids`) until `handed_at + HANDOVER_SEAL_WAIT_MS` (`parent_deadline_at`), released by
 *    `AWAITS_DEADLINE_PARENTS` once that row is SYNCED, refused for good, or only waits for a door;
 *  - the projection of the old doors closes in the transaction, so the next pass's
 *    `revokeUnlistedIssuedDoors` queues no unparented revoke on this device;
 *  - a sibling (which sees neither the outbox nor the hand-over) holds its unlisted doors to the
 *    record's mark `revoke_deferred` until its deadline or until a landing ends it;
 *  - the co-member re-hand over an open door (`PairDoors.rehandAfterRevocation`) is
 *    `group-log-ports.test.ts`'s, the same mechanism.
 *
 * The REAL DoorKeeper over the REAL OutboxRepository and DepositJobRepository, one LocalDb.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { addW1Tables, RecordListDouble, RecordsDouble } from "../helpers/w1Relations";
import {
  DoorKeeper,
  readContact,
  revokeDeferred,
  type ContactBody,
} from "@/infrastructure/delivery/doorKeeper";
import { closeUnsentRelationRows, OutboxRepository } from "@/data/repositories/OutboxRepository";
import { blockPersonWithin } from "@/core/use-cases/blocks/blockPerson";
import { DepositJobRepository } from "@/data/repositories/DepositJobRepository";
import { mergeRecord, validateRecordBody } from "@/data/crypto/v2/accountRecord";
import { HANDOVER_SEAL_WAIT_MS } from "@/config/deliveryTiming";
import { MAX_SERVER_OFFSET_MS } from "@/data/crypto/v2/rosterPolicy";

const ME = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const hex = (n: number) => n.toString(16).padStart(32, "0");
const OLD_MINE = hex(0xa1);
const OLD_SIBLINGS = hex(0xa2);

let f: LocalDbFixture;
let records: RecordsDouble;
let outbox: OutboxRepository;
let jobs: DepositJobRepository;
/** The keepers' clock; the outbox selector reads the real one, so it is anchored to it. */
let now: number;

function keeper(deviceId: string, primary: boolean, clock: () => number = () => now): DoorKeeper {
  return new DoorKeeper({
    db: {
      get: <T>(sql: string, args: readonly (string | number | null)[] = []) =>
        f.db.get<T>(sql, args),
      getAll: <T>(sql: string, args: readonly (string | number | null)[] = []) =>
        f.db.getAll<T>(sql, args),
      getFresh: <T>(sql: string, args?: readonly (string | number | null)[]) =>
        f.db.getFresh<T>(sql, args as never),
      getAllFresh: <T>(sql: string, args?: readonly (string | number | null)[]) =>
        f.db.getAllFresh<T>(sql, args as never),
      runInTransaction: fn => f.db.runInTransaction(tx => fn(tx as never)),
    },
    records,
    recordList: new RecordListDouble(f.db as never),
    rpc: { invoke: async () => ({}) as never },
    outbox,
    selfUserId: ME,
    deviceId,
    isPrimary: async () => primary,
    ghostTrailOn: async () => false,
    republishDirectory: async () => undefined,
    recordsRoot: { withRoot: async work => work(new Uint8Array(32)) },
    ownDeviceIds: async () => new Set(["me-new", "me-sib"]),
    ownStanding: async () => ({ primary, ownDeviceIds: new Set(["me-new", "me-sib"]) }),
    heldPeerRosterVersion: async () => 3,
    peerRosterDeviceIds: async () => null,
    timing: { doorEpochMs: 3 * 24 * 3600 * 1000 },
    now: clock,
    serverNowMs: clock,
    serverTimeMeasured: () => true,
  });
}

/** Bob, an active contact holding two doors of ours (one per own device) and one of his. */
function bob(): ContactBody {
  const nowMin = Math.floor(now / 60_000);
  return {
    conversation_id: "dm-bob",
    generation: 1,
    state: "active",
    state_at: now - 30 * 86_400_000,
    doors_from_peer: [
      {
        door_id: hex(0xb1),
        token: "bob-1.mac",
        expires_min: nowMin + 3000,
        issuer_device: "bob-1",
      },
    ],
    doors_to_peer: [
      {
        door_id: OLD_MINE,
        token: "mine.mac",
        expires_min: nowMin + 3000,
        issued_by_device: "me-new",
        handed_at: now - 86_400_000,
      },
      {
        door_id: OLD_SIBLINGS,
        token: "sib.mac",
        expires_min: nowMin + 3000,
        issued_by_device: "me-sib",
        handed_at: now - 86_400_000,
      },
    ],
    exempt: { ghost_trail: false, wallet_cloak: false, voice_mask: false, set_at: 1 },
  };
}

async function issued(doorId: string, byDevice: string) {
  f.raw
    .prepare(
      `INSERT OR REPLACE INTO issued_doors
         (door_id, kind, token, expires_min, issued_by_device, handed_to_user_id)
       VALUES (?, 'contact', 'tok', ?, ?, ?)`,
    )
    .run(doorId, Math.floor(now / 60_000) + 6 * 1440, byDevice, BOB);
}

async function seed() {
  await f.db.runInTransaction(async tx => {
    await records.put("contact", BOB, bob(), tx);
    await records.put(
      "door-pool",
      "me-new",
      {
        doors: [1, 2, 3, 4, 5, 6, 7, 8].map(i => ({
          door_id: hex(0xd0 + i),
          token: `pool-${i}.mac`,
          expires_min: Math.floor(now / 60_000) + 7 * 24 * 60,
          kind: "contact",
        })),
      },
      tx,
    );
  });
  await issued(OLD_MINE, "me-new");
  // Bob removed a device after our doors were handed: a rotation is owed.
  f.raw
    .prepare(
      `INSERT INTO roster_revoked_ids (user_id, device_id, revoked_seen_at) VALUES (?, ?, ?)`,
    )
    .run(BOB, "bob-stolen", new Date(now - 3_600_000).toISOString());
}

interface Row {
  outbox_id: string;
  op: string;
  payload: string;
  parent_outbox_id: string | null;
  parent_deadline_at: string | null;
}
const rows = () => f.raw.prepare(`SELECT * FROM outbox ORDER BY rowid`).all() as unknown as Row[];
const revokes = () => rows().filter(r => r.op === "door.revoke");
const doorBearingHandover = () =>
  rows().find(r => {
    const p = JSON.parse(r.payload) as { type?: string; body?: { doors?: unknown[] } };
    return p.type === "door.handover" && (p.body?.doors?.length ?? 0) > 0;
  })!;
const dueOps = async () => (await outbox.peekDue(50)).map(r => r.op);
const parentsOf = (outboxId: string) =>
  (
    f.raw
      .prepare(`SELECT parent_outbox_id FROM outbox_deadline_parents WHERE outbox_id = ?`)
      .all(outboxId) as Array<{ parent_outbox_id: string }>
  ).map(r => r.parent_outbox_id);

beforeEach(async () => {
  f = await makeLocalDb();
  addW1Tables(f.raw);
  now = Date.now();
  records = new RecordsDouble(ME, () => now);
  outbox = new OutboxRepository(f.db as never, ME);
  jobs = new DepositJobRepository(f.db as never);
});
afterEach(async () => {
  await f.close();
});
beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

describe("a rotation's revoke waits behind its hand-over", () => {
  it("queues the hand-over first and the revoke behind its door-bearing row, to handed_at + the seal wait", async () => {
    await seed();
    expect(await keeper("me-new", true).rotateForRemovedDevices()).toEqual({ rotated: 1 });
    const handover = doorBearingHandover();
    const [revoke] = revokes();
    expect(JSON.parse(revoke.payload)).toEqual({ door_ids: [OLD_MINE, OLD_SIBLINGS] });
    // MUTATION (revoke first, unparented): no parent, and it lands before the hand-over.
    expect(parentsOf(revoke.outbox_id)).toEqual([handover.outbox_id]);
    // Never a child that takes the hand-over's fate (`parent_outbox_id`): a refusal would close it.
    expect(revoke.parent_outbox_id).toBeNull();
    // The bound: the moment a queued hand-over holds nothing, never a short wall-clock wait.
    const record = (await readContact(f.db, BOB))!;
    const handed = record.doors_to_peer;
    expect(handed).toHaveLength(1);
    expect(revoke.parent_deadline_at).toBe(
      new Date(handed[0].handed_at + HANDOVER_SEAL_WAIT_MS).toISOString(),
    );
    // The record dropped the doors and raised the generation at once, as before.
    expect(record.to_gen).toBe(1);
    expect(handed[0].gen).toBe(1);
    // The mark names THE hand-over its revoke waits on, its end on the server's clock.
    expect(record.revoke_deferred).toEqual({
      gen: 1,
      door_id: handed[0].door_id,
      until: now + HANDOVER_SEAL_WAIT_MS,
    });
    // After the hand-over in the outbox's order.
    const order = rows().map(r => r.outbox_id);
    expect(order.indexOf(revoke.outbox_id)).toBeGreaterThan(order.indexOf(handover.outbox_id));
  });

  it("is not selected while the hand-over is unsettled, and is once it is SYNCED", async () => {
    await seed();
    await keeper("me-new", true).rotateForRemovedDevices();
    const handover = doorBearingHandover();
    // The ring flags (the hand-over's parent) first, then the hand-over; never the revoke.
    // MUTATION (unparented revoke): `door.revoke` is due beside the ring flags.
    expect(await dueOps()).not.toContain("door.revoke");
    for (const r of rows().filter(r => r.op === "door.ring-flags"))
      await outbox.markSynced(r.outbox_id);
    expect(await dueOps()).toContain("dm.control");
    expect(await dueOps()).not.toContain("door.revoke");
    await outbox.markSynced(handover.outbox_id);
    expect(await dueOps()).toContain("door.revoke");
  });

  it("a hand-over refused for good releases it; a parked one holds it until the boot or the deadline", async () => {
    await seed();
    await keeper("me-new", true).rotateForRemovedDevices();
    const handover = doorBearingHandover();
    await outbox.markParked(handover.outbox_id, "MAX_ATTEMPTS_EXCEEDED");
    expect(await dueOps()).not.toContain("door.revoke");
    await outbox.markFailed(handover.outbox_id, "DOOR_CLOSED");
    expect(await dueOps()).toContain("door.revoke");
  });

  it("a hand-over with nothing to do but wait for a door of the peer's releases it", async () => {
    await seed();
    await keeper("me-new", true).rotateForRemovedDevices();
    for (const r of rows().filter(r => r.op === "door.ring-flags"))
      await outbox.markSynced(r.outbox_id);
    const handover = doorBearingHandover();
    await f.db.runInTransaction(tx =>
      jobs.insertPlanned(tx, [
        {
          jobId: "j1",
          outboxId: handover.outbox_id,
          recipientUserId: BOB,
          recipientDevice: "bob-1",
          mailboxId: "mb",
          ownCopy: false,
          notBeforeMs: 0,
        },
      ]),
    );
    expect(await dueOps()).not.toContain("door.revoke");
    await jobs.markAwaitingDoor("j1", Date.now());
    await outbox.resetToPending(handover.outbox_id, "AWAITING_DOOR");
    expect(await dueOps()).toContain("door.revoke");
  });

  it("goes at its deadline whatever the hand-over", async () => {
    // The rotation ran more than the seal wait ago (the app dead since): the deadline passed.
    now = Date.now() - HANDOVER_SEAL_WAIT_MS - 60_000;
    await seed();
    await keeper("me-new", true).rotateForRemovedDevices();
    // MUTATION (deadline not written): the revoke waits for a hand-over that will never land.
    expect(await dueOps()).toContain("door.revoke");
  });

  it("closes the projection in the transaction: this device's next pass revokes nothing unparented", async () => {
    await seed();
    const k = keeper("me-new", true);
    await k.rotateForRemovedDevices();
    // MUTATION (`projectClosedDoors` dropped from `queueRevokeDoors`): the row stays, and the
    //   pass queues a second, parentless revoke that lands first.
    expect(
      f.raw.prepare(`SELECT door_id FROM issued_doors WHERE door_id = ?`).all(OLD_MINE),
    ).toEqual([]);
    expect(await k.revokeUnlistedIssuedDoors()).toEqual({ revoked: 0 });
    expect(revokes()).toHaveLength(1);
  });
});

describe("a sibling holds its unlisted doors to the record's mark", () => {
  /** The sibling's own projection: its phone still lists the door it issued (another database). */
  const siblingProjection = () => issued(OLD_SIBLINGS, "me-sib");

  it("revokes nothing before the deadline, and its door once the deadline passed", async () => {
    await seed();
    await keeper("me-new", true).rotateForRemovedDevices();
    await siblingProjection();
    const before = revokes().length;
    const sibling = keeper("me-sib", false);
    // MUTATION (the mark not asked): the sibling revokes OLD_SIBLINGS now, unparented.
    expect(await sibling.revokeUnlistedIssuedDoors()).toEqual({ revoked: 0 });
    expect(revokes()).toHaveLength(before);
    const until = (await readContact(f.db, BOB))!.revoke_deferred!.until;
    const late = keeper("me-sib", false, () => until + 1);
    expect(await late.revokeUnlistedIssuedDoors()).toEqual({ revoked: 1 });
    expect(JSON.parse(revokes()[before].payload)).toEqual({ door_ids: [OLD_SIBLINGS] });
  });

  it("revokes its door once the rotation's hand-over landed (the mark ended)", async () => {
    await seed();
    const primary = keeper("me-new", true);
    await primary.rotateForRemovedDevices();
    await siblingProjection();
    const sibling = keeper("me-sib", false);
    expect(await sibling.revokeUnlistedIssuedDoors()).toEqual({ revoked: 0 });
    // The primary's settle of the hand-over (`onPeerJobsSettled` "sent").
    const handed = (await readContact(f.db, BOB))!.doors_to_peer[0];
    await f.db.runInTransaction(tx =>
      primary.handoverLanded(tx as never, BOB, {
        doors: [{ door_id: handed.door_id, token: handed.token, expires_min: handed.expires_min }],
      } as never),
    );
    // MUTATION (the mark not ended at the landing): the sibling waits out the deadline.
    expect((await readContact(f.db, BOB))!.revoke_deferred).toEqual({
      gen: 1,
      door_id: handed.door_id,
      until: 0,
    });
    expect(await sibling.revokeUnlistedIssuedDoors()).toEqual({ revoked: 1 });
  });

  it("a landing of an older generation's hand-over ends nothing", async () => {
    await seed();
    const primary = keeper("me-new", true);
    await primary.rotateForRemovedDevices();
    await f.db.runInTransaction(tx =>
      primary.handoverLanded(tx as never, BOB, {
        doors: [{ door_id: OLD_MINE, token: "mine.mac", expires_min: 1 }],
      } as never),
    );
    expect(revokeDeferred((await readContact(f.db, BOB))!, now)).toBe(true);
  });

  it("the merge carries the mark to a sibling's older copy, and the end of the wait over the wait", () => {
    const base = bob();
    const rotated: ContactBody = {
      ...base,
      doors_to_peer: [],
      to_gen: 1,
      to_gen_by: "me-new",
      revoke_deferred: { gen: 1, door_id: hex(0xd1), until: now + HANDOVER_SEAL_WAIT_MS },
    };
    validateRecordBody("contact", rotated);
    const merge = (a: ContactBody, b: ContactBody) =>
      mergeRecord(
        { kind: "contact", key: BOB, setAt: 1, body: a } as never,
        { kind: "contact", key: BOB, setAt: 2, body: b } as never,
        { nowMs: now, ownDeviceId: "me-sib" },
      ).body as ContactBody;
    // MUTATION (the mark not merged): the sibling's merged copy has none and revokes at once.
    const merged = merge(base, rotated);
    expect(merged.revoke_deferred).toEqual(rotated.revoke_deferred);
    expect(revokeDeferred(merged, now)).toBe(true);
    const ended = { gen: 1, door_id: hex(0xd1), until: 0 };
    const landed: ContactBody = { ...rotated, revoke_deferred: ended };
    expect(merge(rotated, landed).revoke_deferred).toEqual(ended);
    expect(merge(landed, rotated).revoke_deferred).toEqual(ended);
    // A newer rotation's mark wins over an ended older one.
    const newer = { gen: 2, door_id: hex(0xd2), until: 5 };
    const again: ContactBody = { ...rotated, to_gen: 2, revoke_deferred: newer };
    expect(merge(landed, again).revoke_deferred).toEqual(newer);
    // One generation, one end, two hand-overs: both sides keep the same one, whatever the order.
    // MUTATION (the first copy kept on a tie): two siblings keep different marks for good.
    const other = { gen: 2, door_id: hex(0xd3), until: 5 };
    const crossed: ContactBody = { ...again, revoke_deferred: other };
    expect(merge(again, crossed).revoke_deferred).toEqual(merge(crossed, again).revoke_deferred);
  });
});

/** The rotation's revoke rows still linked to their hand-over (none: released for good). */
const linked = () =>
  (
    f.raw
      .prepare(
        `SELECT COUNT(*) AS n FROM outbox_deadline_parents dp JOIN outbox o
            ON o.outbox_id = dp.outbox_id WHERE o.op = 'door.revoke'`,
      )
      .get() as { n: number }
  ).n;
const mark = async () => (await readContact(f.db, BOB))!.revoke_deferred!;
const syncRingFlags = async () => {
  for (const r of rows().filter(r => r.op === "door.ring-flags"))
    await outbox.markSynced(r.outbox_id);
};

describe("a block releases the rotation's waiting revoke at once", () => {
  it("the rotated-away doors' revoke is due in the block's transaction, its hand-over parked", async () => {
    await seed();
    const primary = keeper("me-new", true);
    await primary.rotateForRemovedDevices();
    await outbox.markParked(doorBearingHandover().outbox_id, "MAX_ATTEMPTS_EXCEEDED");
    expect(await dueOps()).not.toContain("door.revoke");
    await f.db.runInTransaction(tx =>
      blockPersonWithin(tx as never, BOB, {
        records,
        doors: primary,
        selfUserId: ME,
        senderKeys: { markRotationOwed: async () => undefined } as never,
      }),
    );
    // MUTATION (`releaseDeferredRevoke` not called by the block): the old doors' revoke waits
    //   behind the parked hand-over, up to three days, under a block.
    const due = (await outbox.peekDue(50)).filter(r => r.op === "door.revoke");
    expect(due.flatMap(r => (JSON.parse(r.payload) as { door_ids: string[] }).door_ids)).toEqual(
      expect.arrayContaining([OLD_MINE, OLD_SIBLINGS]),
    );
    expect(linked()).toBe(0);
  });
});

describe("one statement of 'the rotation's hand-over settled'", () => {
  it("the landing of THE hand-over releases the row and ends the mark together", async () => {
    await seed();
    const primary = keeper("me-new", true);
    await primary.rotateForRemovedDevices();
    const handed = (await readContact(f.db, BOB))!.doors_to_peer[0];
    await f.db.runInTransaction(tx =>
      primary.handoverLanded(tx as never, BOB, { doors: [{ door_id: handed.door_id }] } as never),
    );
    // MUTATION (the row left to the outbox rule at a landing): the mark ends while the row is
    //   still linked to a hand-over not yet marked SYNCED.
    expect(linked()).toBe(0);
    expect((await mark()).until).toBe(0);
    expect(await dueOps()).toContain("door.revoke");
  });

  it("another hand-over of the same generation ends nothing: the row and the mark wait together", async () => {
    await seed();
    const primary = keeper("me-new", true);
    await primary.rotateForRemovedDevices();
    await f.db.runInTransaction(tx =>
      primary.handoverLanded(tx as never, BOB, { doors: [{ door_id: hex(0xee) }] } as never),
    );
    // MUTATION (any door-bearing hand-over of the generation ends the mark): the siblings revoke
    //   while the primary's revoke still waits on its own hand-over.
    expect((await mark()).until).toBeGreaterThan(0);
    expect(linked()).toBe(1);
  });

  it("THE hand-over refused for good releases the row and ends the mark together", async () => {
    await seed();
    const primary = keeper("me-new", true);
    await primary.rotateForRemovedDevices();
    const handed = (await readContact(f.db, BOB))!.doors_to_peer[0];
    await f.db.runInTransaction(tx =>
      primary.handoverRefused(tx as never, BOB, {
        doors: [{ door_id: handed.door_id, token: handed.token, expires_min: handed.expires_min }],
      } as never),
    );
    expect(linked()).toBe(0);
    expect((await mark()).until).toBe(0);
  });

  it("a hand-over closed with its relation (no refusal said): the pass ends the mark with the row", async () => {
    await seed();
    const primary = keeper("me-new", true);
    await primary.rotateForRemovedDevices();
    await f.db.runInTransaction(tx =>
      closeUnsentRelationRows(tx as never, {
        userId: ME,
        peerUserId: BOB,
        conversationId: "dm-bob",
        handovers: true,
        why: "test",
      }),
    );
    // The outbox rule released the row; the mark still stands until the pass.
    expect(await dueOps()).toContain("door.revoke");
    expect((await mark()).until).toBeGreaterThan(0);
    // MUTATION (`settleDeferredRevokes` not run, or not ending the mark): the siblings hold
    //   their unlisted doors to the deadline for a hand-over that will never go.
    expect(await primary.settleDeferredRevokes()).toEqual({ released: 1 });
    expect((await mark()).until).toBe(0);
    expect(linked()).toBe(0);
  });

  it("a hand-over only waiting for a door: the pass ends the mark and releases the row for good", async () => {
    await seed();
    const primary = keeper("me-new", true);
    await primary.rotateForRemovedDevices();
    await syncRingFlags();
    const handover = doorBearingHandover();
    await f.db.runInTransaction(tx =>
      jobs.insertPlanned(tx, [
        {
          jobId: "j1",
          outboxId: handover.outbox_id,
          recipientUserId: BOB,
          recipientDevice: "bob-1",
          mailboxId: "mb",
          ownCopy: false,
          notBeforeMs: 0,
        },
      ]),
    );
    await jobs.markAwaitingDoor("j1", Date.now());
    await outbox.resetToPending(handover.outbox_id, "AWAITING_DOOR");
    expect(await primary.settleDeferredRevokes()).toEqual({ released: 1 });
    expect((await mark()).until).toBe(0);
    // A door arrives: the hand-over is to be sealed again, and the revoke is NOT held again —
    // the mark already told the siblings it went.
    // MUTATION (the links kept at the release): the door holds the revoke again, after the
    //   siblings were told it went.
    await jobs.wakeAwaiting(BOB);
    expect(await dueOps()).toContain("door.revoke");
  });

  it("a parked hand-over ends nothing on the pass; a sibling holding no row ends nothing", async () => {
    await seed();
    const primary = keeper("me-new", true);
    await primary.rotateForRemovedDevices();
    await outbox.markParked(doorBearingHandover().outbox_id, "MAX_ATTEMPTS_EXCEEDED");
    expect(await primary.settleDeferredRevokes()).toEqual({ released: 0 });
    // The sibling's own outbox holds none of the primary's rows: here, the same database, so
    // the primary's rows are moved out of its account.
    f.raw.prepare(`UPDATE outbox SET user_id = 'someone-else'`).run();
    expect(await keeper("me-sib", false).settleDeferredRevokes()).toEqual({ released: 0 });
    expect((await mark()).until).toBeGreaterThan(0);
  });
});

describe("the mark is bounded on read", () => {
  const withMark = (until: number): ContactBody => ({
    ...bob(),
    doors_to_peer: [],
    to_gen: 1,
    revoke_deferred: { gen: 1, door_id: hex(0xd1), until },
  });

  it("holds within the seal wait plus the trusted clock offset, and nothing past it", () => {
    expect(revokeDeferred(withMark(now + HANDOVER_SEAL_WAIT_MS), now)).toBe(true);
    // A reader whose server-clock reading is behind the writer's (half a round trip measured,
    // or an unmeasured device clock): a fresh mark still holds.
    // MUTATION (no skew allowance): a sibling 2 s behind reads a fresh mark as holding nothing.
    expect(revokeDeferred(withMark(now + HANDOVER_SEAL_WAIT_MS), now - 2_000)).toBe(true);
    expect(revokeDeferred(withMark(now + HANDOVER_SEAL_WAIT_MS), now - 23 * 3_600_000)).toBe(true);
    // MUTATION (no bound): a writer's clock a year ahead holds a sibling's doors for a year.
    expect(
      revokeDeferred(withMark(now + HANDOVER_SEAL_WAIT_MS + MAX_SERVER_OFFSET_MS + 1), now),
    ).toBe(false);
    expect(revokeDeferred(withMark(now + 365 * 86_400_000), now)).toBe(false);
    expect(revokeDeferred(withMark(now), now)).toBe(false);
  });

  it("a sibling reading a mark far ahead revokes its unlisted door", async () => {
    await seed();
    await keeper("me-new", true).rotateForRemovedDevices();
    await issued(OLD_SIBLINGS, "me-sib");
    const ahead = await readContact(f.db, BOB);
    await f.db.runInTransaction(tx =>
      records.put(
        "contact",
        BOB,
        {
          ...ahead!,
          revoke_deferred: { ...ahead!.revoke_deferred!, until: now + 30 * 86_400_000 },
        },
        tx,
      ),
    );
    expect(await keeper("me-sib", false).revokeUnlistedIssuedDoors()).toEqual({ revoked: 1 });
  });
});

describe("the pass ties rows to the mark, and a sibling's block reaches this device's rows", () => {
  /** Moves the primary's rows out of the account while `work` runs: the sibling's own outbox. */
  async function asSibling<T>(work: () => Promise<T>): Promise<T> {
    f.raw.prepare(`UPDATE outbox SET user_id = 'elsewhere' WHERE user_id = ?`).run(ME);
    try {
      return await work();
    } finally {
      f.raw.prepare(`UPDATE outbox SET user_id = ? WHERE user_id = 'elsewhere'`).run(ME);
    }
  }

  it("a block on a sibling releases the queuing device's rows on its next pass", async () => {
    await seed();
    const primary = keeper("me-new", true);
    await primary.rotateForRemovedDevices();
    await outbox.markParked(doorBearingHandover().outbox_id, "MAX_ATTEMPTS_EXCEEDED");
    const sibling = keeper("me-sib", false);
    await asSibling(() =>
      f.db.runInTransaction(tx =>
        blockPersonWithin(tx as never, BOB, {
          records,
          doors: sibling,
          selfUserId: ME,
          senderKeys: { markRotationOwed: async () => undefined } as never,
        }),
      ),
    );
    // The sibling ended the mark and raised the generation; this device's row still waits.
    expect(linked()).toBe(1);
    // MUTATION (rows of an ended or superseded mark kept): the old doors' revoke waits behind
    //   the parked hand-over, under a block, until the boot or the deadline.
    expect(await primary.settleDeferredRevokes()).toEqual({ released: 1 });
    expect(linked()).toBe(0);
    expect(await dueOps()).toContain("door.revoke");
  });

  it("a row behind a hand-over the standing mark does not name is released; the mark's own waits", async () => {
    await seed();
    const primary = keeper("me-new", true);
    await primary.rotateForRemovedDevices();
    await outbox.markParked(doorBearingHandover().outbox_id, "MAX_ATTEMPTS_EXCEEDED");
    expect(await primary.settleDeferredRevokes()).toEqual({ released: 0 });
    expect(linked()).toBe(1);
    // The record's standing mark names another hand-over (a later rotation's, merged in).
    const held = (await readContact(f.db, BOB))!;
    await f.db.runInTransaction(tx =>
      records.put(
        "contact",
        BOB,
        {
          ...held,
          // Written by another device: the release here is the stale rule's alone.
          to_gen_by: "me-sib",
          revoke_deferred: { ...held.revoke_deferred!, door_id: hex(0xef) },
        },
        tx,
      ),
    );
    expect(await primary.settleDeferredRevokes()).toEqual({ released: 1 });
    expect(linked()).toBe(0);
  });

  it("a device that did not write the mark never ends it, even with its rows settled", async () => {
    await seed();
    const primary = keeper("me-new", true);
    await primary.rotateForRemovedDevices();
    await outbox.markSynced(doorBearingHandover().outbox_id);
    const held = (await readContact(f.db, BOB))!;
    await f.db.runInTransaction(tx =>
      records.put("contact", BOB, { ...held, to_gen_by: "me-sib" }, tx),
    );
    // MUTATION (`to_gen_by` not asked): this device ends a mark it did not write.
    expect(await primary.settleDeferredRevokes()).toEqual({ released: 0 });
    expect((await mark()).until).toBeGreaterThan(0);
  });
});
