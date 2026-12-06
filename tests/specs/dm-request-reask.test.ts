/**
 * A request kept alive by fact, and an accept that waits for the requester's word.
 *
 * Alice asked Bob; minutes later her only phone was Forgotten and the account recovered by its
 * words on a new phone. Bob accepted: the accept went to the reply door of the removed phone and
 * reached nobody. Bob held the friendship `active` (his messages waiting for a door of hers),
 * Alice held `requested_out` (waiting for an accept), and nothing repaired it.
 *
 * Now the requester's primary asks again — the same conversation, generation and `created_at`,
 * with a fresh reply door — once per death of the reply door, never on a timer, within the token
 * reserve, and never past thirty days (then the request is closed as expired). The acceptor
 * answers a re-ask by its own state, keeps its accept unconfirmed until the requester's first
 * hand-over after it, and re-queues the accept behind its doorless reach while it stands.
 *
 * Over the in-memory delivery of tests/helpers/w1Party.ts, each device on a real SQLite.
 */
import { applyIncomingRequest, requestDm } from "@/core/use-cases/dm/requestDm";
import { DEPOSIT_KIND } from "@/data/crypto/v2/deposit";
import { acceptDm } from "@/core/use-cases/dm/acceptDm";
import { expireRequestWithin } from "@/core/use-cases/dm/dmRelation";
import {
  awaitsPeerDevice,
  coMemberConversationId,
  handedEntry,
  peerDeviceWaitChangesAtMin,
  requestReplyDoorId,
  DOORLESS_LOOKUP_EVERY_MS,
  DOORLESS_LOOKUPS_PER_PASS,
  DOORLESS_TOKEN_RESERVE,
  readContact,
  REQUEST_UNANSWERED_CLOSE_MS,
  type ContactBody,
  type HandedDoor,
  type IntroDoorFinder,
} from "@/infrastructure/delivery/doorKeeper";
import { mergeRecord } from "@/data/crypto/v2/accountRecord";
import * as uuid from "@/shared/uuid";
import { directHeaderSubtitle } from "@/features/chats/hooks/useChatHeader";
import { PEER_DEVICE_WAIT_TEXT } from "@/shared/requestCopy";
import {
  contactState,
  deliver,
  goLive,
  makeParty,
  markSent,
  wiped,
  type Party,
} from "../helpers/w1Party";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const DAY = 24 * 60 * 60 * 1000;
/** A door id an accept's hand-over carried, for the record-level cases. */
const D = "c".repeat(32);
const KEY_OF = (n: number) => Buffer.from(new Uint8Array(32).fill(n)).toString("base64");

const introOf = (p: Party): HandedDoor =>
  JSON.parse(
    (
      p.db.raw.prepare(`SELECT body FROM account_records_local WHERE kind = 'intro'`).get() as {
        body: string;
      }
    ).body,
  );

const record = async (p: Party, peer: string): Promise<ContactBody> => {
  const c = await p.db.runInTransaction(tx => readContact(tx as never, peer));
  if (!c) throw new Error(`no contact record of ${peer}`);
  return c;
};

/** The peer as this device verified it: its name proved and its account key pinned. */
function knowsVerified(p: Party, peer: string, username: string, key: string): void {
  p.db.raw
    .prepare(
      `INSERT INTO users (user_id, username, handle_verified_for, created_at, updated_at)
       VALUES (?, ?, ?, 't', 't')
       ON CONFLICT(user_id) DO UPDATE SET username = excluded.username,
         handle_verified_for = excluded.handle_verified_for`,
    )
    .run(peer, username, username);
  p.db.raw
    .prepare(
      `INSERT INTO peer_account_identities
         (peer_user_id, account_public_key, succession_version, first_seen_at, updated_at)
       VALUES (?, ?, 1, 't', 't')`,
    )
    .run(peer, key);
}

/** A finder whose lookups answer `answer`, with `tokens` of each purpose in the wallet. */
function finderOf(
  answer: () => Promise<Awaited<ReturnType<IntroDoorFinder["find"]>>>,
  tokens = 20,
) {
  const asked: Array<{ name: string; key: string }> = [];
  const spared: number[] = [];
  const finder: IntroDoorFinder = {
    spare: async reserve => {
      spared.push(reserve);
      return tokens > reserve;
    },
    find: async (name, key) => {
      asked.push({ name, key });
      return answer();
    },
  };
  return { finder, asked, spared };
}

const noLookup = () =>
  finderOf(async () => {
    throw new Error("no lookup expected");
  });

const expireWith = (p: Party) => ({
  expire: (tx: Parameters<typeof expireRequestWithin>[0], peer: string, c: ContactBody) =>
    expireRequestWithin(tx, p.deps, peer, c),
});

const requestsOf = (p: Party) =>
  p.ops("dm.request").map(q => (q.payload as { body: Record<string, unknown> }).body);

/** Every row `p` queued until now left the phone and was lost (it went to a device that is gone). */
const lose = (p: Party) => {
  for (const q of p.queued) markSent(p, q);
};

let A: Party;
let B: Party;

beforeEach(async () => {
  A = makeParty("alice", { outboxTable: true });
  B = makeParty("bob", { outboxTable: true });
  await goLive(A);
  await goLive(B);
});

async function ask(): Promise<string> {
  const { conversationId } = await requestDm(
    { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
    A.deps,
  );
  return conversationId;
}

/** Alice's account recovered by its words on a new phone: her records restored, her old phone gone. */
async function recover(): Promise<Party> {
  const A2 = makeParty("alice", {
    deviceId: "dev-alice-2",
    nowMs: A.clock.now,
    outboxTable: true,
  });
  const rows = A.db.raw
    .prepare(`SELECT key, body FROM account_records_local WHERE kind = 'contact'`)
    .all() as Array<{ key: string; body: string }>;
  await A2.db.runInTransaction(async tx => {
    for (const r of rows) await A2.records.put("contact", r.key, JSON.parse(r.body), tx);
  });
  await goLive(A2);
  return A2;
}

describe("the requester asks again when its reply door dies", () => {
  it("a Forget and a recovery before the accept: asked once more, and both sides end active", async () => {
    const conversationId = await ask();
    const asked = requestsOf(A)[0];
    await deliver(A, B);
    const A2 = await recover();
    // Bob accepts: his accept goes to the reply door of the phone that is gone.
    await acceptDm({ conversationId }, B.deps);
    lose(B);
    const replyOfOldPhone = (asked.reply_door as HandedDoor).door_id;
    await B.db.runInTransaction(tx => B.doors.markClosed(A.userId, replyOfOldPhone, tx as never));
    expect((await record(B, A.userId)).state).toBe("active");
    // Bob's chat says it waits for Alice's device: accepted, unheard, no door of hers.
    expect(awaitsPeerDevice(await record(B, A.userId), Math.floor(B.clock.now / 60_000))).toBe(
      true,
    );

    const { finder } = noLookup();
    // Judged by the own roster, whether or not the prune has run: the old phone's reply door is
    // still on the restored record, unexpired, and dead.
    // MUTATION (the issuer not asked in `reaskVia`): the old phone's door reads as alive.
    expect(await A2.doors.reaskUnansweredRequests(finder, expireWith(A2))).toEqual({
      reasked: 1,
      expired: 0,
    });
    // The recovered phone prunes the old phone's reply door from the request.
    // MUTATION (`requested_out` left out of the prune): the dead door stays on the record.
    expect(await A2.doors.pruneRemovedOwnDoors(new Set(["dev-alice"]))).toEqual({ pruned: 1 });
    // The same relation, as it was asked: conversation, generation, created_at.
    const [again] = requestsOf(A2);
    expect(again).toMatchObject({
      to_user_id: B.userId,
      conversation_id: conversationId,
      generation: asked.generation,
      created_at: asked.created_at,
    });
    expect((again.reply_door as HandedDoor).door_id).not.toBe(replyOfOldPhone);
    // Once per door death: the new reply door is alive, nothing more is asked.
    expect(await A2.doors.reaskUnansweredRequests(finder, expireWith(A2))).toEqual({
      reasked: 0,
      expired: 0,
    });
    expect(requestsOf(A2)).toHaveLength(1);

    // Bob answers the re-ask by his own state: the accept again, nothing erased.
    await deliver(A2, B);
    expect(wiped(B, conversationId)).toBe(false);
    expect(contactState(B, A.userId)).toEqual({ state: "active", conversation_id: conversationId });
    expect(awaitsPeerDevice(await record(B, A.userId), Math.floor(B.clock.now / 60_000))).toBe(
      false,
    );
    await deliver(B, A2);
    // MUTATION (no re-ask): Alice waits for an accept for good, Bob for a door.
    expect(contactState(A2, B.userId)).toEqual({
      state: "active",
      conversation_id: conversationId,
    });
    expect((await A2.doors.openDoorFor(B.userId))?.kind).toBe("contact");
    // Alice's activation hand-over confirms Bob's accept.
    await deliver(A2, B);
    const bob = await record(B, A.userId);
    expect(bob.accept_unconfirmed?.cleared_at).toBeDefined();
    expect((await B.doors.openDoorFor(A.userId))?.kind).toBe("contact");
  });

  it("the reply door's week runs out: asked once more through a lookup of the recorded name, a day apart at most", async () => {
    knowsVerified(A, B.userId, "bob", KEY_OF(0x42));
    const conversationId = await ask();
    const asked = requestsOf(A)[0];
    // MUTATION (identities not kept with the request): the re-ask has no name to look up.
    expect(await record(A, B.userId)).toMatchObject({
      verified_handle: "bob",
      pinned_account_key: KEY_OF(0x42),
    });
    // Past the week of the reply door and of Bob's intro door.
    A.clock.now += 7 * DAY + 60_000;
    B.clock.now = A.clock.now;
    await B.doors.rotateIntroIfDue();
    const fresh = introOf(B);
    const { finder, asked: lookups } = finderOf(async () => ({
      userId: B.userId,
      introDoor: fresh,
    }));
    expect(await A.doors.reaskUnansweredRequests(finder, expireWith(A))).toEqual({
      reasked: 1,
      expired: 0,
    });
    expect(lookups).toEqual([{ name: "bob", key: KEY_OF(0x42) }]);
    const again = requestsOf(A)[1];
    // MUTATION (`created_at` of now): the peer lays the request as asked today.
    expect(again).toMatchObject({ conversation_id: conversationId, created_at: asked.created_at });
    expect((await A.doors.openDoorFor(B.userId, { firstContact: true }))?.doorId).toBe(
      fresh.door_id,
    );
    expect(await A.doors.reaskUnansweredRequests(finder, expireWith(A))).toEqual({
      reasked: 0,
      expired: 0,
    });
    expect(lookups).toHaveLength(1);
  });

  it("a name that finds nothing is stamped and asked again only a day later", async () => {
    knowsVerified(A, B.userId, "bob", KEY_OF(0x42));
    await ask();
    A.clock.now += 7 * DAY + 60_000;
    const { finder, asked } = finderOf(async () => null);
    expect(await A.doors.reaskUnansweredRequests(finder, expireWith(A))).toEqual({
      reasked: 0,
      expired: 0,
    });
    await A.doors.reaskUnansweredRequests(finder, expireWith(A));
    expect(asked).toHaveLength(1);
    A.clock.now += DOORLESS_LOOKUP_EVERY_MS;
    await A.doors.reaskUnansweredRequests(finder, expireWith(A));
    expect(asked).toHaveLength(2);
  });

  it("the primary's pass keeps the name of a peer verified after the request", async () => {
    await ask();
    expect((await record(A, B.userId)).verified_handle).toBeUndefined();
    knowsVerified(A, B.userId, "bob", KEY_OF(0x42));
    // MUTATION (`active` alone in `recordContactIdentities`): never kept for a request.
    expect(await A.doors.recordContactIdentities()).toEqual({ recorded: 1 });
    expect(await record(A, B.userId)).toMatchObject({
      verified_handle: "bob",
      pinned_account_key: KEY_OF(0x42),
    });
  });

  it("a name that finds another account asks nothing in our name", async () => {
    knowsVerified(A, B.userId, "bob", KEY_OF(0x42));
    await ask();
    A.clock.now += 7 * DAY + 60_000;
    const { finder } = finderOf(async () => ({ userId: "mallory", introDoor: introOf(B) }));
    // MUTATION (the found account not compared): the re-ask goes to whoever holds the name now.
    expect(await A.doors.reaskUnansweredRequests(finder, expireWith(A))).toEqual({
      reasked: 0,
      expired: 0,
    });
    expect(requestsOf(A)).toHaveLength(1);
    expect((await record(A, B.userId)).doorless_lookup_at).toBe(A.clock.now);
  });

  it("a few re-asks a pass, at most", async () => {
    const peers = [B, makeParty("carol"), makeParty("dave")];
    for (const p of peers.slice(1)) await goLive(p);
    for (const p of peers) {
      await requestDm(
        { peerUserId: p.userId, door: { via: "intro", door: introOf(p), peerTier: "FREE" } },
        A.deps,
      );
    }
    const A2 = await recover();
    const { finder } = noLookup();
    // MUTATION (every due request in one pass): three intro deposits from one phone at once.
    expect(await A2.doors.reaskUnansweredRequests(finder, expireWith(A2))).toEqual({
      reasked: DOORLESS_LOOKUPS_PER_PASS,
      expired: 0,
    });
    expect(await A2.doors.reaskUnansweredRequests(finder, expireWith(A2))).toEqual({
      reasked: peers.length - DOORLESS_LOOKUPS_PER_PASS,
      expired: 0,
    });
  });

  it("a friend QR's request is never asked again", async () => {
    const qr = await B.doors.mintQrDoor();
    await requestDm(
      {
        peerUserId: B.userId,
        door: {
          via: "qr",
          door: { door_id: qr.door_id, token: qr.token, expires_min: qr.expires_min },
          issuerDevice: B.deviceId,
          friendSecret: qr.secret,
        },
      },
      A.deps,
    );
    A.clock.now += 7 * DAY + 60_000;
    const { finder, spared } = noLookup();
    expect(await A.doors.reaskUnansweredRequests(finder, expireWith(A))).toEqual({
      reasked: 0,
      expired: 0,
    });
    // MUTATION (a QR request asked again): it is looked up by name, stamped, its tokens spent.
    expect(spared).toEqual([]);
    expect((await record(A, B.userId)).doorless_lookup_at).toBeUndefined();
    expect(requestsOf(A)).toHaveLength(1);
  });

  it("the token reserve holds: nothing is asked while the wallet holds no more than it", async () => {
    knowsVerified(A, B.userId, "bob", KEY_OF(0x42));
    await ask();
    A.clock.now += 7 * DAY + 60_000;
    const poor = finderOf(
      async () => ({ userId: B.userId, introDoor: introOf(B) }),
      DOORLESS_TOKEN_RESERVE,
    );
    // MUTATION (no reserve): the person's own search finds the wallet empty.
    expect(await A.doors.reaskUnansweredRequests(poor.finder, expireWith(A))).toEqual({
      reasked: 0,
      expired: 0,
    });
    expect(poor.asked).toEqual([]);
    expect(requestsOf(A)).toHaveLength(1);
  });

  it("thirty days unanswered: never asked again, closed as an expired request and the chat erased", async () => {
    const conversationId = await ask();
    A.clock.now += REQUEST_UNANSWERED_CLOSE_MS;
    const { finder, spared } = noLookup();
    // MUTATION (never closed): the request is "Request sent" for good.
    expect(await A.doors.reaskUnansweredRequests(finder, expireWith(A))).toEqual({
      reasked: 0,
      expired: 1,
    });
    expect(spared).toEqual([]);
    expect(contactState(A, B.userId)?.state).toBe("closed");
    expect(wiped(A, conversationId)).toBe(true);
    // Not announced: no cancel waits for a door that is gone.
    expect(A.ops("dm.close")).toEqual([]);
    expect(requestsOf(A)).toHaveLength(1);
  });

  it("a day short of thirty: still asked again, not closed", async () => {
    knowsVerified(A, B.userId, "bob", KEY_OF(0x42));
    await ask();
    A.clock.now += REQUEST_UNANSWERED_CLOSE_MS - DAY;
    const { finder } = finderOf(async () => ({ userId: B.userId, introDoor: introOf(B) }));
    expect(await A.doors.reaskUnansweredRequests(finder, expireWith(A))).toEqual({
      reasked: 1,
      expired: 0,
    });
    expect(contactState(A, B.userId)?.state).toBe("requested_out");
  });
});

describe("the acceptor's own half: the accept stands unconfirmed until the requester is heard", () => {
  it("set at the accept, with the requester's handle and key; cleared by the requester's activation hand-over", async () => {
    knowsVerified(B, A.userId, "alice", KEY_OF(0x41));
    const conversationId = await ask();
    await deliver(A, B);
    await acceptDm({ conversationId }, B.deps);
    const accepted = await record(B, A.userId);
    // MUTATION (not set at the accept): an accept that died is never asked again.
    // The door the accept's hand-over carried is what the requester's word must name.
    const acceptDoor = (
      B.ops("dm.control").find(
        q => ((q.payload as { body: { doors: HandedDoor[] } }).body.doors?.length ?? 0) > 0,
      )!.payload as { body: { doors: HandedDoor[] } }
    ).body.doors[0].door_id;
    expect(accepted.accept_unconfirmed).toEqual({ at: B.clock.now, door_ids: [acceptDoor] });
    // MUTATION (identities not recorded at the accept): no name to reach Alice by.
    expect(accepted).toMatchObject({ verified_handle: "alice", pinned_account_key: KEY_OF(0x41) });
    await deliver(B, A);
    await deliver(A, B);
    expect((await record(B, A.userId)).accept_unconfirmed).toEqual({
      at: accepted.accept_unconfirmed!.at,
      door_ids: [acceptDoor],
      cleared_at: B.clock.now,
    });
  });

  it("a door of theirs that names another door confirms nothing, and the accept goes again through it, once", async () => {
    const conversationId = await ask();
    await deliver(A, B);
    await acceptDm({ conversationId }, B.deps);
    lose(B);
    const accepts = B.ops("dm.accept").length;
    const handOver = (n: string) =>
      B.db.runInTransaction(tx =>
        B.doors.mergeHandover(
          tx as never,
          { userId: A.userId, deviceId: A.deviceId },
          {
            doors: [
              {
                door_id: n.repeat(32),
                token: `tok-${n}`,
                expires_min: Math.floor(B.clock.now / 60_000) + 600,
              },
            ],
            // Said after the accept, naming no door of the accept's: no answer to it.
            said_at: B.clock.now + 60_000,
          },
        ),
      );
    await handOver("a");
    // MUTATION (confirmed by any door-bearing hand-over said after the accept): confirmed falsely.
    expect((await record(B, A.userId)).accept_unconfirmed?.cleared_at).toBeUndefined();
    // MUTATION (not re-queued): the door brings no accept, and a co-member requester waits.
    expect(B.ops("dm.accept")).toHaveLength(accepts + 1);
    const doorBearing = () =>
      B.ops("dm.control").filter(
        q => ((q.payload as { body: { doors?: unknown[] } }).body.doors?.length ?? 0) > 0,
      ).length;
    const handedSoFar = doorBearing();
    await handOver("b");
    // MUTATION (no check of an unsent accept): one more accept per door.
    expect(B.ops("dm.accept")).toHaveLength(accepts + 1);
    // MUTATION (the unsent accept not asked before the hand-over): a door of ours per door of theirs.
    expect(doorBearing()).toBe(handedSoFar);
  });

  it("crossed requests: each side's accept is confirmed by the other's", async () => {
    // Bob's conversation id the lower: each side keeps or takes Bob's and ACCEPTS it, so each
    // hears the other's accept of a relation it holds active already.
    const ids = jest.spyOn(uuid, "generateUUID");
    ids.mockReturnValueOnce("ffffffff-ffff-4fff-8fff-ffffffffffff");
    await ask();
    ids.mockReturnValueOnce("00000000-0000-4000-8000-000000000000");
    await requestDm(
      { peerUserId: A.userId, door: { via: "intro", door: introOf(A), peerTier: "FREE" } },
      B.deps,
    );
    for (let i = 0; i < 3; i++) {
      await deliver(A, B);
      await deliver(B, A);
    }
    expect(contactState(A, B.userId)?.state).toBe("active");
    expect(contactState(B, A.userId)?.state).toBe("active");
    // MUTATION (the peer's accept not read as confirmation): both wait for a word that never comes.
    expect((await record(A, B.userId)).accept_unconfirmed?.cleared_at).toBeDefined();
    expect((await record(B, A.userId)).accept_unconfirmed?.cleared_at).toBeDefined();
    ids.mockRestore();
  });

  it("while it stands, the doorless reach queues the accept again behind its hand-over", async () => {
    knowsVerified(B, A.userId, "alice", KEY_OF(0x41));
    const conversationId = await ask();
    const reply = (requestsOf(A)[0].reply_door as HandedDoor).door_id;
    await deliver(A, B);
    await acceptDm({ conversationId }, B.deps);
    lose(B);
    await B.db.runInTransaction(tx => B.doors.markClosed(A.userId, reply, tx as never));
    const accepts = B.ops("dm.accept").length;
    const { finder } = finderOf(async () => ({ userId: A.userId, introDoor: introOf(A) }));
    expect(await B.doors.reachDoorlessContacts(finder)).toEqual({ reached: 1 });
    // MUTATION (not queued): Bob's friendship stands while Alice never gets the accept.
    expect(B.ops("dm.accept")).toHaveLength(accepts + 1);
    const handover = B.ops("dm.control").at(-2)!;
    expect((handover.payload as { type: string }).type).toBe("door.handover");
    // Behind the door-bearing hand-over (the ring flags go before it, the intro hand-over beside it).
    const again = B.ops("dm.accept").at(-1)!;
    const doorBearing = B.ops("dm.control").find(
      q =>
        !q.delivered && ((q.payload as { body: { doors: unknown[] } }).body.doors?.length ?? 0) > 0,
    )!;
    expect(again.parent_outbox_id).toBe(doorBearing.outbox_id);
    expect((again.payload as { body: Record<string, unknown> }).body).toEqual({
      to_user_id: A.userId,
      conversation_id: conversationId,
      generation: 1,
    });
  });

  it("the merge keeps every door of the accept's hand-overs, the earliest accept and either clear", () => {
    const base = (over: Partial<ContactBody>) =>
      ({
        conversation_id: "c1",
        generation: 1,
        state: "active",
        state_at: 10,
        doors_from_peer: [],
        doors_to_peer: [],
        exempt: { ghost_trail: false, wallet_cloak: false, voice_mask: false, set_at: 1 },
        ...over,
      }) as ContactBody;
    const merged = (a: ContactBody, b: ContactBody) =>
      (
        mergeRecord(
          { kind: "contact", key: "p", setAt: 1, body: a } as never,
          { kind: "contact", key: "p", setAt: 2, body: b } as never,
          { nowMs: 1_000, ownDeviceId: "d" } as never,
        ).body as ContactBody
      ).accept_unconfirmed;
    // MUTATION (the state winner's kept): a sibling's copy from before the clear brings it back.
    // The uncleared copy wins the state (a later `state_at`): its wait still yields to the clear.
    expect(
      merged(
        base({ state_at: 20, accept_unconfirmed: { at: 5, door_ids: [D] } }),
        base({ accept_unconfirmed: { at: 5, door_ids: [D], cleared_at: 7 } }),
      ),
    ).toEqual({ at: 5, door_ids: [D], cleared_at: 7 });
    expect(
      merged(
        base({ accept_unconfirmed: { at: 5, door_ids: [D], cleared_at: 7 } }),
        base({ accept_unconfirmed: { at: 5, door_ids: [D] } }),
      ),
    ).toEqual({ at: 5, door_ids: [D], cleared_at: 7 });
    // Every door either copy recorded may be the one the requester names: the union, and the
    // clear of either (a confirmed accept is never sent again).
    const E = "d".repeat(32);
    expect(
      merged(
        base({ accept_unconfirmed: { at: 9, door_ids: [E] } }),
        base({ accept_unconfirmed: { at: 5, door_ids: [D], cleared_at: 7 } }),
      ),
    ).toEqual({ at: 5, door_ids: [D, E], cleared_at: 7 });
    // When the request was asked, and the reply door it handed last, ride with the relation.
    // MUTATION (dropped by the merge): a sibling's merge loses them, and the request never closes.
    const req = (over: Partial<ContactBody>) => base({ state: "requested_out", ...over });
    const both = mergeRecord(
      {
        kind: "contact",
        key: "p",
        setAt: 1,
        body: req({ asked_at: 4, reply_door: { door_id: "a".repeat(32), at: 4 } }),
      } as never,
      {
        kind: "contact",
        key: "p",
        setAt: 2,
        body: req({ asked_at: 4, reply_door: { door_id: "b".repeat(32), at: 8 } }),
      } as never,
      { nowMs: 1_000, ownDeviceId: "d" } as never,
    ).body as ContactBody;
    expect(both.asked_at).toBe(4);
    expect(both.reply_door).toEqual({ door_id: "b".repeat(32), at: 8 });
    // Another relation's word does not ride into this one.
    expect(
      merged(
        base({
          conversation_id: "c0",
          state: "closed",
          generation: 0,
          accept_unconfirmed: { at: 3, door_ids: [D] },
        }),
        base({}),
      ),
    ).toBeUndefined();
  });
});

describe("what the chat says while the friendship cannot reach the friend", () => {
  const contact = (over: Partial<ContactBody>) =>
    ({
      conversation_id: "c1",
      generation: 1,
      state: "active",
      state_at: 0,
      doors_from_peer: [],
      doors_to_peer: [],
      exempt: { ghost_trail: false, wallet_cloak: false, voice_mask: false, set_at: 0 },
      ...over,
    }) as ContactBody;
  const open = { door_id: "a".repeat(32), token: "t", expires_min: 100, issuer_device: "d" };

  it("an accepted, unheard friendship with no door of the peer waits; anything else does not", () => {
    // MUTATION (decided by the door alone): a friend whose doors ran out reads as waiting.
    expect(awaitsPeerDevice(contact({ accept_unconfirmed: { at: 1, door_ids: [D] } }), 50)).toBe(
      true,
    );
    expect(awaitsPeerDevice(contact({}), 50)).toBe(false);
    expect(
      awaitsPeerDevice(
        contact({ accept_unconfirmed: { at: 1, door_ids: [D], cleared_at: 2 } }),
        50,
      ),
    ).toBe(false);
    expect(
      awaitsPeerDevice(
        contact({ accept_unconfirmed: { at: 1, door_ids: [D] }, doors_from_peer: [open] }),
        50,
      ),
    ).toBe(false);
    expect(
      awaitsPeerDevice(
        contact({
          accept_unconfirmed: { at: 1, door_ids: [D] },
          doors_from_peer: [{ ...open, closed_at: 3 }],
        }),
        50,
      ),
    ).toBe(true);
    expect(
      awaitsPeerDevice(
        contact({ state: "requested_out", accept_unconfirmed: { at: 1, door_ids: [D] } }),
        50,
      ),
    ).toBe(false);
  });

  it("the header says it instead of presence", () => {
    // MUTATION (presence kept): "online" over a friend nothing reaches.
    expect(directHeaderSubtitle("online", true)).toBe(PEER_DEVICE_WAIT_TEXT);
    expect(PEER_DEVICE_WAIT_TEXT).toBe("Waiting for this contact's device");
    expect(directHeaderSubtitle("online", false)).toBe("online");
  });
});

/** A re-ask of Alice's request as her recovered phone sends it: a new reply door, all else as asked. */
async function reaskOn(to: Party, door: string): Promise<string> {
  const asked = A.ops("dm.request")[0].payload as { body: Record<string, unknown> };
  return to.db.runInTransaction(tx =>
    applyIncomingRequest(
      {
        type: "dm.request",
        eventId: `reask-${door}`,
        body: {
          ...asked.body,
          reply_door: {
            door_id: door.repeat(32),
            token: `tok-${door}`,
            expires_min: Math.floor(to.clock.now / 60_000) + 7 * 24 * 60,
          },
        },
        sender: { userId: A.userId, deviceId: "dev-alice-2" },
        depositedMin: Math.floor(to.clock.now / 60_000),
        mailboxSeq: 900,
        depositKind: DEPOSIT_KIND.INTRO_HANDSHAKE,
        doorKind: "intro",
      } as never,
      tx as never,
      to.deps,
    ),
  );
}

/** Alice and Bob co-members of a private group: a pair door each way, received a day ago. */
async function coMembers(): Promise<void> {
  const now = A.clock.now;
  const pairDoor = async (p: Party) =>
    (await p.db.runInTransaction(tx => p.doors.takeFromPool(tx as never, 1)))[0];
  const aDoor = await pairDoor(A);
  const bDoor = await pairDoor(B);
  const body = (self: Party, peer: Party, mine: HandedDoor, theirs: HandedDoor): ContactBody => ({
    conversation_id: coMemberConversationId(peer.userId),
    generation: 1,
    state: "co_member",
    state_at: now - DAY,
    doors_from_peer: [
      {
        door_id: theirs.door_id,
        token: theirs.token,
        expires_min: theirs.expires_min,
        issuer_device: peer.deviceId,
        received_at: now - DAY,
      },
    ],
    doors_to_peer: [handedEntry(mine, self.deviceId, now - DAY, {})],
    via_groups: ["g1"],
    exempt: { ghost_trail: false, wallet_cloak: false, voice_mask: false, set_at: 1 },
  });
  await A.db.runInTransaction(tx =>
    A.records.put("contact", B.userId, body(A, B, aDoor, bDoor), tx),
  );
  await B.db.runInTransaction(tx =>
    B.records.put("contact", A.userId, body(B, A, bDoor, aDoor), tx),
  );
}

describe("A co-member pair, both sides' thirty days, the server's clock, one accept", () => {
  it("co-members, the requester recovered before the accept, the accept lost: both end active", async () => {
    await coMembers();
    const conversationId = await ask();
    await deliver(A, B);
    await acceptDm({ conversationId }, B.deps);
    lose(B);
    const A2 = await recover();
    // The group re-hands the pair a door of the recovered phone, both ways' records hold it: a
    // live door handed Bob, issued by a standing device — and no answer to the request.
    const [rehand] = await A2.db.runInTransaction(tx => A2.doors.takeFromPool(tx as never, 1));
    await A2.db.runInTransaction(async tx => {
      const c = (await readContact(tx as never, B.userId))!;
      await A2.records.put(
        "contact",
        B.userId,
        {
          ...c,
          doors_to_peer: [...c.doors_to_peer, handedEntry(rehand, A2.deviceId, A2.clock.now, c)],
        },
        tx,
      );
    });
    const { finder } = noLookup();
    // MUTATION (any live door handed counts as the reply): the requester never asks again.
    expect(await A2.doors.reaskUnansweredRequests(finder, expireWith(A2))).toEqual({
      reasked: 1,
      expired: 0,
    });
    await deliver(A2, B);
    await deliver(B, A2);
    expect(contactState(A2, B.userId)).toEqual({
      state: "active",
      conversation_id: conversationId,
    });
    await deliver(A2, B);
    expect(contactState(B, A.userId)).toEqual({ state: "active", conversation_id: conversationId });
    // Confirmed by the recovered phone's activation, which names the re-answer's door.
    expect((await record(B, A.userId)).accept_unconfirmed?.cleared_at).toBeDefined();
  });

  it("day 30 on the receiver: its request closes too, silently; on day 31 it cannot be accepted", async () => {
    const conversationId = await ask();
    await deliver(A, B);
    B.clock.now += REQUEST_UNANSWERED_CLOSE_MS - DAY;
    await expect(
      B.doors.reaskUnansweredRequests(noLookup().finder, expireWith(B)),
    ).resolves.toEqual({ reasked: 0, expired: 0 });
    B.clock.now += 2 * DAY;
    // Before the pass ran: refused, never a friendship the requester closed.
    // MUTATION (accepted on day 31): "Waiting for this contact's device" for good.
    await expect(acceptDm({ conversationId }, B.deps)).rejects.toThrow("DM_NOTHING_TO_ACCEPT");
    // MUTATION (`requested_in` not listed): the receiver holds the request for good.
    expect(await B.doors.reaskUnansweredRequests(noLookup().finder, expireWith(B))).toEqual({
      reasked: 0,
      expired: 1,
    });
    expect(contactState(B, A.userId)?.state).toBe("closed");
    expect(wiped(B, conversationId)).toBe(true);
    expect(B.ops("dm.close")).toEqual([]);
  });

  it("an accept on day 29 the requester expired on day 30: its late hand-over is answered with the cancel", async () => {
    const conversationId = await ask();
    await deliver(A, B);
    B.clock.now += REQUEST_UNANSWERED_CLOSE_MS - DAY;
    await B.doors.ensurePool();
    await acceptDm({ conversationId }, B.deps);
    A.clock.now += REQUEST_UNANSWERED_CLOSE_MS;
    expect(await A.doors.reaskUnansweredRequests(noLookup().finder, expireWith(A))).toEqual({
      reasked: 0,
      expired: 1,
    });
    // Only the hand-over reaches Alice (the accept behind it is lost).
    for (const q of B.ops("dm.accept")) markSent(B, q);
    await deliver(B, A);
    // MUTATION (merged in silence): Bob holds a friendship Alice erased, waiting for good.
    const answers = A.ops("dm.close");
    expect(answers).toHaveLength(1);
    expect((answers[0].payload as { body: Record<string, unknown> }).body).toMatchObject({
      conversation_id: conversationId,
      reason: "cancelled",
    });
    await deliver(A, B);
    expect(contactState(B, A.userId)?.state).toBe("closed");
    expect(wiped(B, conversationId)).toBe(true);
  });

  it("thirty days on the server's clock: a device clock 40 days ahead closes nothing", async () => {
    await ask();
    A.clock.now += 42 * DAY;
    A.clock.serverAheadMs = -40 * DAY;
    // MUTATION (the device clock): the 2-day-old request is erased as expired.
    const { expired } = await A.doors.reaskUnansweredRequests(
      finderOf(async () => null).finder,
      expireWith(A),
    );
    expect(expired).toBe(0);
    expect(contactState(A, B.userId)?.state).toBe("requested_out");
  });

  it("asked on the server's clock: a device clock 40 days behind does not date the request back", async () => {
    A.clock.serverAheadMs = 40 * DAY;
    await ask();
    // MUTATION (`asked_at` on the device clock): the new request closes at once.
    const { expired } = await A.doors.reaskUnansweredRequests(noLookup().finder, expireWith(A));
    expect(expired).toBe(0);
    expect(requestsOf(A)[0].created_at).toBe(new Date(A.clock.now + 40 * DAY).toISOString());
  });

  it("two doorless reaches and a re-ask queue one accept", async () => {
    knowsVerified(B, A.userId, "alice", KEY_OF(0x41));
    const conversationId = await ask();
    const reply = (requestsOf(A)[0].reply_door as HandedDoor).door_id;
    await deliver(A, B);
    await acceptDm({ conversationId }, B.deps);
    lose(B);
    await B.db.runInTransaction(tx => B.doors.markClosed(A.userId, reply, tx as never));
    const accepts = B.ops("dm.accept").length;
    const { finder } = finderOf(async () => ({ userId: A.userId, introDoor: introOf(A) }));
    expect(await B.doors.reachDoorlessContacts(finder)).toEqual({ reached: 1 });
    expect(B.ops("dm.accept")).toHaveLength(accepts + 1);
    // Alice's intro door closes, a day passes: reached again.
    await B.db.runInTransaction(tx =>
      B.doors.markClosed(A.userId, introOf(A).door_id, tx as never),
    );
    A.clock.now += 8 * DAY;
    await A.doors.rotateIntroIfDue();
    B.clock.now += DOORLESS_LOOKUP_EVERY_MS;
    expect(await B.doors.reachDoorlessContacts(finder)).toEqual({ reached: 1 });
    expect(await reaskOn(B, "d")).toBe("reask-answered");
    // MUTATION (no check of an unsent accept): three accepts, each of them sent.
    expect(B.ops("dm.accept")).toHaveLength(accepts + 1);
  });

  it("a re-answer leaves the chat where it is; a re-ask after the accept was confirmed is a duplicate", async () => {
    const conversationId = await ask();
    await deliver(A, B);
    await acceptDm({ conversationId }, B.deps);
    lose(B);
    const row = () =>
      B.db.raw
        .prepare(
          `SELECT created_at, updated_at, status FROM conversations WHERE conversation_id = ?`,
        )
        .get(conversationId);
    const before = row();
    B.clock.now += DAY;
    expect(await reaskOn(B, "e")).toBe("reask-answered");
    expect(row()).toEqual(before);
    // A device that holds the friendship and has not laid its chat yet (its record's own
    // projection lays it): the re-answer lays none dated now.
    B.db.raw.prepare(`DELETE FROM conversations WHERE conversation_id = ?`).run(conversationId);
    expect(await reaskOn(B, "9")).toBe("reask-answered");
    // MUTATION (projected again on a re-answer): a chat appears at the top, activated now.
    expect(row()).toBeUndefined();
    // The requester takes the accept: confirmed.
    await deliver(B, A);
    await deliver(A, B);
    expect((await record(B, A.userId)).accept_unconfirmed?.cleared_at).toBeDefined();
    const accepts = B.ops("dm.accept").length;
    // MUTATION (answered whatever the confirmation says): the accept again, to a friend who has it.
    expect(await reaskOn(B, "f")).toBe("duplicate");
    expect(B.ops("dm.accept")).toHaveLength(accepts);
  });

  it("the reply door of a request written before the field is the door handed at its moment", () => {
    const handed = (id: string, at: number) => ({
      door_id: id.repeat(32),
      token: "t",
      expires_min: 9,
      issued_by_device: "d",
      handed_at: at,
    });
    const c = {
      conversation_id: "c1",
      generation: 1,
      state: "requested_out",
      state_at: 50,
      doors_from_peer: [],
      doors_to_peer: [handed("a", 10), handed("b", 50)],
      exempt: { ghost_trail: false, wallet_cloak: false, voice_mask: false, set_at: 0 },
    } as ContactBody;
    expect(requestReplyDoorId(c)).toBe("b".repeat(32));
    expect(requestReplyDoorId({ ...c, reply_door: { door_id: "a".repeat(32), at: 60 } })).toBe(
      "a".repeat(32),
    );
  });

  it("the waiting label changes by itself only when the last open door of the peer's expires", () => {
    const door = (id: string, exp: number) => ({
      door_id: id.repeat(32),
      token: "t",
      expires_min: exp,
      issuer_device: "d",
    });
    const c = {
      conversation_id: "c1",
      generation: 1,
      state: "active",
      state_at: 0,
      doors_from_peer: [door("a", 100), door("b", 200)],
      doors_to_peer: [],
      accept_unconfirmed: { at: 1, door_ids: [D] },
      exempt: { ghost_trail: false, wallet_cloak: false, voice_mask: false, set_at: 0 },
    } as ContactBody;
    // MUTATION (the earliest expiry): the label is re-read while a door still stands.
    expect(peerDeviceWaitChangesAtMin(c, 50)).toBe(200);
    expect(awaitsPeerDevice(c, 200)).toBe(true);
    expect(peerDeviceWaitChangesAtMin({ ...c, doors_from_peer: [] }, 50)).toBeNull();
    expect(
      peerDeviceWaitChangesAtMin(
        { ...c, accept_unconfirmed: { at: 1, door_ids: [D], cleared_at: 2 } },
        50,
      ),
    ).toBeNull();
  });
});
