/**
 * A door pass with nothing due asks the write connection for a fixed handful of reads and opens
 * no transaction, however many contacts the account holds:
 *
 *   - the pass's standing facts (the primary, the own roster's devices, the records current) are
 *     read once at its start, the own roster in one read, and handed to every step;
 *   - each loop decides "nothing due" from its listing's own bodies (one fresh listing), never
 *     by reading each contact again;
 *   - a transaction opens only for a contact where something is due, and reads it again there.
 */
import { requestDm } from "@/core/use-cases/dm/requestDm";
import { acceptDm } from "@/core/use-cases/dm/acceptDm";
import {
  ROTATION_MIN_INTERVAL_MS,
  type DoorKeeperDeps,
  type HandedDoor,
  type IntroDoorFinder,
} from "@/infrastructure/delivery/doorKeeper";
import { deliver, goLive, makeParty, type Party } from "../helpers/w1Party";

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

async function link(A: Party, B: Party): Promise<void> {
  const { conversationId } = await requestDm(
    { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
    A.deps,
  );
  await deliver(A, B);
  await acceptDm({ conversationId }, B.deps);
  await deliver(B, A);
  await deliver(A, B);
}

const finder: IntroDoorFinder = { spare: async () => true, find: async () => null };
const closer = { expire: async () => undefined };

/** The keeper's steps of a door pass, in the composition root's order, its facts read once. */
async function pass(p: Party): Promise<void> {
  const facts = await p.doors.readPassFacts();
  await p.doors.ensurePool();
  await p.doors.ensureOwnDoors(facts);
  await p.doors.rotateIntroIfDue(facts);
  await p.doors.handoverPass(facts);
  await p.doors.settleDeferredRevokes();
  await p.doors.revokeUnlistedIssuedDoors();
  await p.doors.recordContactIdentities();
  await p.doors.reaskUnansweredRequests(finder, closer, facts);
  await p.doors.reachDoorlessContacts(finder, facts);
  await p.doors.rotateForRemovedDevices(facts);
}

/** What a pass of `p` asks of the write connection, and of the own roster. */
function counting(p: Party) {
  const deps = (p.doors as unknown as { deps: DoorKeeperDeps }).deps;
  const counts = { ownRoster: 0, fresh: 0, transactions: 0, contactReads: 0 };
  const isPrimary = deps.isPrimary;
  const ownDeviceIds = deps.ownDeviceIds;
  const ownStanding = deps.ownStanding;
  deps.isPrimary = async () => {
    counts.ownRoster++;
    return isPrimary();
  };
  deps.ownDeviceIds = async tx => {
    if (!tx) counts.ownRoster++;
    return ownDeviceIds(tx);
  };
  deps.ownStanding = async () => {
    counts.ownRoster++;
    return ownStanding();
  };
  const getFresh = p.db.getFresh;
  const getAllFresh = p.db.getAllFresh;
  const runInTransaction = p.db.runInTransaction;
  p.db.getFresh = (async (sql: string, args?: readonly unknown[]) => {
    counts.fresh++;
    if (/kind = \? AND key = \?/.test(sql) && args?.[0] === "contact") counts.contactReads++;
    return getFresh(sql, args as never);
  }) as typeof getFresh;
  p.db.getAllFresh = (async (sql: string, args?: readonly unknown[]) => {
    counts.fresh++;
    return getAllFresh(sql, args as never);
  }) as typeof getAllFresh;
  p.db.runInTransaction = (async (fn: never) => {
    counts.transactions++;
    return runInTransaction(fn);
  }) as typeof runInTransaction;
  return {
    counts,
    restore: () => {
      deps.isPrimary = isPrimary;
      deps.ownDeviceIds = ownDeviceIds;
      deps.ownStanding = ownStanding;
      p.db.getFresh = getFresh;
      p.db.getAllFresh = getAllFresh;
      p.db.runInTransaction = runInTransaction;
    },
  };
}

/** `A` with `n` friends, every road standing and every word said: the next pass owes nothing. */
async function settledWith(n: number): Promise<Party> {
  const A = makeParty("alice");
  await goLive(A);
  const friends: Party[] = [];
  for (let i = 0; i < n; i++) {
    const F = makeParty(`friend${i}`, { nowMs: A.clock.now });
    await goLive(F);
    await link(A, F);
    // A verified name and a pinned key held for it: the record keeps them after the first pass.
    A.db.raw
      .prepare(
        `INSERT INTO users (user_id, username, handle_verified_for, created_at, updated_at)
         VALUES (?, ?, ?, 't', 't')
         ON CONFLICT(user_id) DO UPDATE SET username = excluded.username,
           handle_verified_for = excluded.handle_verified_for`,
      )
      .run(F.userId, `name${i}`, `name${i}`);
    A.db.raw
      .prepare(
        `INSERT INTO peer_account_identities
           (peer_user_id, account_public_key, succession_version, first_seen_at, updated_at)
         VALUES (?, ?, 1, 't', 't')`,
      )
      .run(F.userId, Buffer.from(new Uint8Array(32).fill(0x40 + i)).toString("base64"));
    friends.push(F);
  }
  for (let round = 0; round < 4; round++) {
    await pass(A);
    for (const F of friends) {
      await F.doors.handoverPass();
      await deliver(A, F);
      await deliver(F, A);
    }
    A.clock.now += ROTATION_MIN_INTERVAL_MS;
    for (const F of friends) F.clock.now += ROTATION_MIN_INTERVAL_MS;
  }
  return A;
}

describe("a door pass with nothing due", () => {
  it("reads the own roster once and opens no transaction, with one contact or five", async () => {
    const seen: Array<{ ownRoster: number; fresh: number; transactions: number }> = [];
    for (const n of [1, 5]) {
      const A = await settledWith(n);
      const queuedBefore = A.queued.length;
      const c = counting(A);
      try {
        await pass(A);
      } finally {
        c.restore();
      }
      // Nothing was due: nothing was queued.
      expect(A.queued.length).toBe(queuedBefore);
      // MUTATION: the primary asked at each step (and the own devices at three more) — about
      //   ten reads of the own roster a pass.
      expect(c.counts.ownRoster).toBe(1);
      // MUTATION: a transaction per contact in the hand-overs or the identities, or the codes'
      //   expiry opened at every fill — transactions here.
      expect(c.counts.transactions).toBe(0);
      // MUTATION: each contact read again fresh in the doorless reach, the rotation or the re-ask.
      expect(c.counts.contactReads).toBe(0);
      seen.push({ ...c.counts });
    }
    // The fresh reads do not grow with the contacts: listings, not one read a contact.
    expect(seen[1].fresh).toBe(seen[0].fresh);
    expect(seen[0].fresh).toBeLessThanOrEqual(13);
  });

  it("a contact with something due is read again in its own transaction, and only it", async () => {
    const A = await settledWith(3);
    // An epoch later every contact is owed a new door.
    A.clock.now += 3 * 24 * 3600 * 1000;
    const c = counting(A);
    let renewed: number;
    try {
      const facts = await A.doors.readPassFacts();
      ({ renewed } = await A.doors.handoverPass(facts));
    } finally {
      c.restore();
    }
    expect(renewed).toBe(3);
    // The pool's fill and one transaction for each contact due.
    expect(c.counts.transactions).toBeGreaterThanOrEqual(3);
    expect(c.counts.ownRoster).toBe(1);
  });
});
