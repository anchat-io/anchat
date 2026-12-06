/**
 * A friendship made on one device of an account is the friendship on every device of it
 * (account i13b: the XR listed pox3, the Seeker i13, a Pixel linked
 * that day neither; its listing laid two contacts `active` and skipped two `co_member`).
 *
 *   1. The generation (`receivedGeneration`). A contact record's copies merge by generation
 *      first. The RECEIVER of a request laid the new relation at the requester's number, so
 *      under a higher generation it already held of the peer (a co-member's record, its own
 *      earlier request) the friendship LOST the merge to any sibling's older put of that
 *      record. Each way a receiver makes a friend: an ordinary request accepted, a friend QR on
 *      the showing device, a crossed request taken over ours. The requester's number rides on
 *      as `wire_gen`, which the accept names, so the requester still takes it.
 *   2. The sibling's lay (`layDmFromRecord`). A peer who shares a group and closes the DM
 *      leaves `co_member` (a new generation, no conversation): a sibling that laid it kept the
 *      chat, and the peer's own close, arriving after, was refused `no_such_conversation`
 *      (seen in a phone's log). A co-member record from BEFORE the chat erases nothing.
 *   3. The lines a device test reads: device, record, generation, which side a conflict kept.
 *
 * STANDING IN (stated): the w1Party delivery double and its records double for the relation
 * flows (as dm-request-flow.test.ts); the records server as a map with compare-and-set (as
 * new-own-device-relations.test.ts) for the siblings' real AccountRecordSync.
 */
import { requestDm } from "@/core/use-cases/dm/requestDm";
import { acceptDm } from "@/core/use-cases/dm/acceptDm";
import { closeDm } from "@/core/use-cases/dm/closeDm";
import { closedRecord, projectDm } from "@/core/use-cases/dm/dmRelation";
import {
  mergeRecord,
  validateRecordBody,
  type ContactBody,
  type PlainRecord,
} from "@/data/crypto/v2/accountRecord";
import {
  coMemberConversationId,
  receivedGeneration,
  type HandedDoor,
} from "@/infrastructure/delivery/doorKeeper";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { RpcError, type OutboxRow, type RpcClient } from "@/infrastructure/sync/types";
import { contactState, deliver, goLive, makeParty, wiped, type Party } from "../helpers/w1Party";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeRecords, type RecordsHarness } from "../helpers/accountRecords";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const info = logger.info as jest.Mock;
const linesOf = (msg: string) =>
  info.mock.calls.filter(c => c[0] === msg).map(c => c[1] as Record<string, unknown>);

const introOf = (p: Party): HandedDoor =>
  JSON.parse(
    (
      p.db.raw.prepare(`SELECT body FROM account_records_local WHERE kind = 'intro'`).get() as {
        body: string;
      }
    ).body,
  );

const recordOf = (p: Party, peer: string): ContactBody =>
  JSON.parse(
    (
      p.db.raw
        .prepare(`SELECT body FROM account_records_local WHERE kind = 'contact' AND key = ?`)
        .get(peer) as { body: string }
    ).body,
  );

const EXEMPT = { ghost_trail: false, wallet_cloak: false, voice_mask: false, set_at: 1 };

/** What a co-member's record looks like on every device of the account: generation `gen`. */
const coMember = (peer: string, gen: number, at: number): ContactBody =>
  ({
    conversation_id: coMemberConversationId(peer),
    generation: gen,
    state: "co_member",
    state_at: at,
    doors_from_peer: [],
    doors_to_peer: [],
    exempt: EXEMPT,
    via_groups: ["group-1"],
  }) as ContactBody;

async function hold(p: Party, peer: string, body: ContactBody): Promise<void> {
  await p.db.runInTransaction(tx => p.records.put("contact", peer, body, tx as never));
}

/**
 * The merge a sibling's put meets: its older copy of the record (written later, `setAt` ahead)
 * against this device's. Whichever the server holds first, the other merges into it.
 */
function mergedWithSibling(own: ContactBody, sibling: ContactBody, peer: string): ContactBody {
  const plain = (body: ContactBody, setAt: number): PlainRecord => ({
    kind: "contact",
    key: peer,
    setAt,
    body,
  });
  const nowMs = Date.UTC(2026, 10, 8, 12);
  const a = mergeRecord(plain(own, 1_000), plain(sibling, 2_000), { nowMs, ownDeviceId: "d1" });
  const b = mergeRecord(plain(sibling, 2_000), plain(own, 1_000), { nowMs, ownDeviceId: "d2" });
  // Both sides of the merge agree, whichever device runs it.
  expect(b.body).toEqual(a.body);
  return a.body as ContactBody;
}

let A: Party;
let B: Party;

beforeEach(async () => {
  info.mockClear();
  A = makeParty("alice");
  B = makeParty("bob");
  await goLive(A);
  await goLive(B);
});

// ─────────────────────────────────────────────────────────────────────────────
// 1. the generation
// ─────────────────────────────────────────────────────────────────────────────

describe("a friendship a receiver makes outranks every older copy a sibling may put", () => {
  it("an accepted request over a co-member's record (search): laid above it, the accept names the asked one", async () => {
    // B's account knows A as a co-member, at generation 3 (two closes and a group behind it).
    await hold(B, A.userId, coMember(A.userId, 3, Date.UTC(2026, 10, 1)));
    // A asks from a lookup, holding nothing of B: generation 1.
    const { conversationId } = await requestDm(
      { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
      A.deps,
    );
    await deliver(A, B);
    // MUTATION (`asked` alone): generation 1, below the co-member record B's siblings hold.
    expect(recordOf(B, A.userId)).toMatchObject({ generation: 4, wire_gen: 1 });
    await acceptDm({ conversationId }, B.deps);
    expect(recordOf(B, A.userId)).toMatchObject({
      state: "active",
      generation: 4,
      wire_gen: 1,
      conversation_id: conversationId,
    });
    // The accept carries the generation A asked under, and A takes it.
    // MUTATION (accept names `generation`): A drops it `no_such_request`, still requested_out.
    await deliver(B, A);
    expect(contactState(A, B.userId)).toEqual({ state: "active", conversation_id: conversationId });
    // The race seen on phones: a sibling of B still puts its older co-member copy.
    // MUTATION (`asked` alone): co_member gen 3 beats active gen 1 — the friend is gone on
    //   every device of B's account, the one that accepted keeping a chat nothing backs.
    const merged = mergedWithSibling(recordOf(B, A.userId), coMember(A.userId, 3, 5), A.userId);
    expect(merged).toMatchObject({ state: "active", conversation_id: conversationId });
    // And the wire generation stays with the relation through the merge.
    // MUTATION (merge drops `wire_gen`): a sibling's close names generation 4, unknown to A.
    expect(merged.wire_gen).toBe(1);
  });

  it("a friend QR on the device that showed it, over a co-member's record", async () => {
    await hold(B, A.userId, coMember(A.userId, 3, Date.UTC(2026, 10, 1)));
    const qr = await B.doors.mintQrDoor();
    const { conversationId } = await requestDm(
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
    await deliver(A, B);
    // Accepted at once, above the co-member record.
    expect(recordOf(B, A.userId)).toMatchObject({ state: "active", generation: 4, wire_gen: 1 });
    await deliver(B, A);
    expect(contactState(A, B.userId)).toEqual({ state: "active", conversation_id: conversationId });
    const merged = mergedWithSibling(recordOf(B, A.userId), coMember(A.userId, 3, 5), A.userId);
    // MUTATION (`asked` alone): the scan's friendship merges back to co_member.
    expect(merged).toMatchObject({ state: "active", conversation_id: conversationId });
  });

  it("a crossed request taken over ours: laid above the request we had sent", async () => {
    // B asked A first, at generation 4, in a conversation whose id sorts above any A draws.
    const ours: ContactBody = {
      conversation_id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
      generation: 4,
      state: "requested_out",
      state_at: Date.UTC(2026, 10, 1),
      doors_from_peer: [],
      doors_to_peer: [],
      exempt: EXEMPT,
    } as ContactBody;
    await hold(B, A.userId, ours);
    const { conversationId } = await requestDm(
      { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
      A.deps,
    );
    await deliver(A, B);
    // B took A's conversation (the lower id) and accepted it.
    expect(recordOf(B, A.userId)).toMatchObject({
      state: "active",
      conversation_id: conversationId,
      generation: 5,
      wire_gen: 1,
    });
    await deliver(B, A);
    expect(contactState(A, B.userId)).toEqual({ state: "active", conversation_id: conversationId });
    // MUTATION (`generation: body.generation`): B's own requested_out at 4, still unsent on a
    //   sibling, outranks the active relation at 1 and turns it back into a request.
    const merged = mergedWithSibling(recordOf(B, A.userId), ours, A.userId);
    expect(merged).toMatchObject({ state: "active", conversation_id: conversationId });
  });

  it("with nothing held, the receiver keeps the requester's number and writes no wire_gen", async () => {
    await requestDm(
      { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
      A.deps,
    );
    await deliver(A, B);
    const held = recordOf(B, A.userId);
    expect(held.generation).toBe(1);
    expect(held).not.toHaveProperty("wire_gen");
  });

  it("receivedGeneration: above what was held, never below what was asked", () => {
    expect(receivedGeneration(1, null)).toEqual({ generation: 1 });
    expect(receivedGeneration(5, { generation: 2 })).toEqual({ generation: 5 });
    expect(receivedGeneration(1, { generation: 3 })).toEqual({ generation: 4, wire_gen: 1 });
    expect(receivedGeneration(4, { generation: 4 })).toEqual({ generation: 5, wire_gen: 4 });
  });

  it("the relation lines name the device, the record and the generations, no user id", async () => {
    await hold(B, A.userId, coMember(A.userId, 3, Date.UTC(2026, 10, 1)));
    await requestDm(
      { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
      A.deps,
    );
    await deliver(A, B);
    const [line] = linesOf("dm_request.applied");
    expect(line).toEqual({
      outcome: "requested-in",
      own: false,
      event_gen: 1,
      dev: expect.any(String),
      record: expect.any(String),
      held_state: "co_member",
      held_gen: 3,
      state: "requested_in",
      gen: 4,
    });
    expect(JSON.stringify(line)).not.toContain(A.userId);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. the sibling's lay, and the peer's close after it
// ─────────────────────────────────────────────────────────────────────────────

const ME = "user-a-0000000000000000000000000001";
const PEER = "user-b-0000000000000000000000000002";
const DM = "dm-ab-0000-4000-8000-000000000001";
const T_DM = Date.UTC(2026, 10, 23, 10);

/** The server's `account-records.*`: one row per record id, compare-and-set on its version. */
function recordServer(): Pick<RpcClient, "invoke"> & {
  rows: Map<string, { version: number; blob: string }>;
} {
  const rows = new Map<string, { version: number; blob: string }>();
  return {
    rows,
    invoke: (async (op: string, p: Record<string, unknown>) => {
      if (op === "account-record.put") {
        const id = p.record_id as string;
        const cur = rows.get(id);
        if ((cur?.version ?? 0) !== p.expected_version) {
          throw new RpcError({
            code: "RECORD_VERSION_CONFLICT" as never,
            message: "version",
            retryable: false,
            details: cur ? { version: cur.version, blob: cur.blob } : { version: 0 },
          });
        }
        const version = (cur?.version ?? 0) + 1;
        rows.set(id, { version, blob: p.blob as string });
        return { version };
      }
      if (op === "account-records.list") {
        const after = (p.after_record_id as string | undefined) ?? "";
        const ids = [...rows.keys()].filter(id => id > after).sort();
        const page = ids.slice(0, p.limit as number);
        return {
          records: page.map(id => ({ record_id: id, ...rows.get(id)! })),
          more: ids.length > page.length,
        };
      }
      throw new Error(`unexpected ${op}`);
    }) as unknown as RpcClient["invoke"],
  };
}

async function flushRecords(f: LocalDbFixture, h: RecordsHarness): Promise<void> {
  const rows = f.raw
    .prepare(`SELECT * FROM outbox WHERE op = 'account-record.put' AND status = 'PENDING'`)
    .all() as unknown as OutboxRow[];
  for (const row of rows) {
    await h.sync.send(row);
    f.raw.prepare(`UPDATE outbox SET status = 'SYNCED' WHERE outbox_id = ?`).run(row.outbox_id);
  }
}

const wipeOf = (f: LocalDbFixture) =>
  f.raw.prepare(`SELECT conversation_id, reason FROM conversation_wipes`).get();

/** Two devices of one account: the Pixel and the XR, the XR holding the DM with PEER. */
async function siblings(state: "active" | "requested_out" | "requested_in" = "active") {
  const server = recordServer();
  const fP = await makeLocalDb();
  const pixel = makeRecords(fP, { userId: ME, deviceId: "android-pixel1", rpc: server });
  const fX = await makeLocalDb();
  const xr = makeRecords(fX, { userId: ME, deviceId: "ios-xr0001", rpc: server });
  await fX.db.runInTransaction(tx =>
    projectDm(tx as Tx, {
      selfUserId: ME,
      peerUserId: PEER,
      conversationId: DM,
      state,
      at: new Date(T_DM).toISOString(),
    }),
  );
  return { server, fP, pixel, fX, xr };
}

async function pixelPutsAndXrLays(
  s: Awaited<ReturnType<typeof siblings>>,
  body: ContactBody,
): Promise<void> {
  await s.fP.db.runInTransaction(tx => s.pixel.sync.put("contact", PEER, body, tx));
  await flushRecords(s.fP, s.pixel);
  s.xr.sync.start();
  await s.xr.settle();
}

describe("a sibling lays what a close left of a co-member", () => {
  it("erases the DM the record says it ended, by name", async () => {
    const s = await siblings();
    // The peer deleted the chat on its phone; the Pixel applied the close: co_member, later,
    // naming the DM it ended (`closedRecord`).
    await pixelPutsAndXrLays(s, { ...coMember(PEER, 2, T_DM + 60_000), ended_conv: DM });
    // MUTATION (`skipped:co_member` as before): the XR keeps the chat the peer deleted.
    expect(wipeOf(s.fX)).toEqual({ conversation_id: DM, reason: "deleted" });
    expect(linesOf("dm.record_laid")).toContainEqual(
      expect.objectContaining({
        outcome: "erased:co_member",
        state: "co_member",
        gen: 2,
        dev: "xr0001",
        record: expect.stringMatching(/^[0-9a-f]{8}$/),
      }),
    );
    for (const f of [s.fP, s.fX]) await f.close();
  });

  it("a co-member record that ended no DM erases nothing, even one set after the DM", async () => {
    const s = await siblings();
    // A group the Pixel joined with the peer, from a base that never saw this friendship.
    await pixelPutsAndXrLays(s, coMember(PEER, 2, T_DM + 60_000));
    // MUTATION (every held DM erased): the live friendship is erased by a group's record.
    expect(wipeOf(s.fX)).toBeUndefined();
    expect(linesOf("dm.record_laid")).toContainEqual(
      expect.objectContaining({ outcome: "skipped:co_member_other_dm" }),
    );
    for (const f of [s.fP, s.fX]) await f.close();
  });

  it("a conflict says which side it kept: the new friendship over a sibling's older co-member put", async () => {
    const s = await siblings();
    // Both devices hold the co-member record at the server's version 1.
    await pixelPutsAndXrLays(s, coMember(PEER, 3, T_DM - 600_000));
    // The XR accepts a request from PEER (asked at generation 1), laid by the rule.
    const active: ContactBody = {
      ...coMember(PEER, 3, T_DM - 600_000),
      conversation_id: DM,
      state: "active",
      state_at: T_DM,
      ...receivedGeneration(1, { generation: 3 }),
    };
    await s.fX.db.runInTransaction(tx => s.xr.sync.put("contact", PEER, active, tx));
    // Meanwhile the Pixel puts ITS copy (a door it adopted for the group): co_member, gen 3.
    await s.fP.db.runInTransaction(tx =>
      s.pixel.sync.put("contact", PEER, { ...coMember(PEER, 3, T_DM - 600_000), to_gen: 1 }, tx),
    );
    await flushRecords(s.fP, s.pixel);
    // The XR's put meets the Pixel's version: it merges and keeps its own state.
    await flushRecords(s.fX, s.xr);
    // MUTATION (`asked` alone in the rule): the merge keeps co_member and the friend is gone.
    expect(await s.xr.sync.read("contact", PEER)).toMatchObject({ state: "active" });
    expect(linesOf("account_record.version_conflict")).toContainEqual(
      expect.objectContaining({
        dev: "xr0001",
        kind: "contact",
        local: { state: "active", gen: 4 },
        remote: { state: "co_member", gen: 3 },
        kept: { state: "active", gen: 4 },
        won: "local",
      }),
    );
    // A device linked after it lists the friendship.
    const fN = await makeLocalDb();
    const pixel2 = makeRecords(fN, { userId: ME, deviceId: "android-new001", rpc: s.server });
    pixel2.sync.start();
    await pixel2.settle();
    expect(await pixel2.sync.read("contact", PEER)).toMatchObject({ state: "active" });
    for (const f of [s.fP, s.fX, fN]) await f.close();
  });
});

describe("the peer's close after a sibling's record already ended the relation", () => {
  it("is settled by name and erases the chat this device still held", async () => {
    // A and B are friends.
    const { conversationId } = await requestDm(
      { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
      A.deps,
    );
    await deliver(A, B);
    await acceptDm({ conversationId }, B.deps);
    await deliver(B, A);
    // A sibling of B applied A's close first: B's record is co_member (it shares a group with
    // A), laid here before the close reached this device; the chat is still held.
    const held = recordOf(B, A.userId);
    await hold(B, A.userId, {
      ...held,
      state: "co_member",
      generation: held.generation + 1,
      conversation_id: coMemberConversationId(A.userId),
      via_groups: ["group-1"],
    });
    expect(wiped(B, conversationId)).toBe(false);
    info.mockClear();
    await closeDm({ conversationId, reason: "deleted" }, A.deps);
    await deliver(A, B);
    // MUTATION (refused `no_such_conversation`): B keeps the chat A deleted, for good.
    expect(wiped(B, conversationId)).toBe(true);
    expect(linesOf("dm_close.applied")).toContainEqual(
      expect.objectContaining({ outcome: "settled-erased", held_state: "co_member" }),
    );
    // A's own close, said with its device and record.
    expect(linesOf("dm_close.local")).toContainEqual(
      expect.objectContaining({ reason: "deleted", held_state: "active", state: "closed" }),
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. review fixes 5 and 6: one DM is ordered by its phase, a request above a co-member
// ─────────────────────────────────────────────────────────────────────────────

const OTHER_DM = "dm-ab-0000-4000-8000-000000000009";

/** A copy of the DM with PEER, as one device of the account laid it. */
const dmCopy = (state: ContactBody["state"], gen: number, at: number, wire?: number): ContactBody =>
  ({
    conversation_id: DM,
    generation: gen,
    ...(wire !== undefined ? { wire_gen: wire } : {}),
    state,
    state_at: at,
    doors_from_peer: [],
    doors_to_peer: [],
    exempt: EXEMPT,
  }) as ContactBody;

describe("fix 5: a request two siblings laid at two generations never undoes the friendship", () => {
  it("the merge keeps the accept made at 2 over the sibling's request at 3, at generation 3", () => {
    // PEER asked at 1. The XR held generation 1 of PEER (lays at 2), the Pixel 2 (lays at 3).
    const accepted = dmCopy("active", 2, T_DM + 60_000, 1);
    const siblingRequest = dmCopy("requested_in", 3, T_DM, 1);
    // MUTATION (generation first for one DM): requested_in gen 3 wins on every device, for good.
    expect(mergedWithSibling(accepted, siblingRequest, PEER)).toMatchObject({
      state: "active",
      conversation_id: DM,
      generation: 3,
      wire_gen: 1,
    });
  });

  it("the requester's number stays on the relation when the kept generation is the loser's", () => {
    // PEER asked at 2; the XR laid it at 2 (no wire_gen), the Pixel at 3 (wire_gen 2).
    const merged = mergedWithSibling(
      dmCopy("active", 2, T_DM + 60_000),
      dmCopy("requested_in", 3, T_DM, 2),
      PEER,
    );
    // MUTATION (wire_gen from the winner alone): the accept and the close name 3, unknown to PEER.
    expect(merged).toMatchObject({ state: "active", generation: 3, wire_gen: 2 });
  });

  it("a close made on the device that held the lower generation is never undone by the other", () => {
    const merged = mergedWithSibling(
      dmCopy("closed", 2, T_DM + 120_000, 1),
      dmCopy("active", 3, T_DM + 60_000, 1),
      PEER,
    );
    // MUTATION (generation first for one DM): active gen 3 reopens what was closed.
    expect(merged).toMatchObject({ state: "closed", conversation_id: DM, generation: 3 });
  });

  it("a close that left a co-member record is that DM's end, over a sibling's copy laid higher", () => {
    const end = closedRecord(
      PEER,
      { ...dmCopy("active", 2, T_DM, 1), via_groups: ["group-1"] },
      T_DM + 120_000,
    ).next;
    expect(end).toMatchObject({ state: "co_member", generation: 3, ended_conv: DM });
    expect(end).not.toHaveProperty("wire_gen");
    // The Pixel's copy of the same request, laid at 4.
    const merged = mergedWithSibling(end, dmCopy("requested_in", 4, T_DM, 1), PEER);
    // MUTATION (closedRecord names no DM): requested_in gen 4 beats co_member gen 3 by generation,
    //   and the declined request is back on every device.
    expect(merged).toMatchObject({
      state: "co_member",
      conversation_id: coMemberConversationId(PEER),
      ended_conv: DM,
      generation: 5,
    });
    expect(merged).not.toHaveProperty("wire_gen");
  });

  it("a new relation after an end still wins by its generation", () => {
    const end = { ...coMember(PEER, 3, T_DM + 120_000), ended_conv: DM };
    const next = { ...dmCopy("requested_in", 4, T_DM + 180_000, 1), conversation_id: OTHER_DM };
    expect(mergedWithSibling(end, next, PEER)).toMatchObject({
      state: "requested_in",
      conversation_id: OTHER_DM,
      generation: 4,
    });
    expect(mergedWithSibling(end, next, PEER)).not.toHaveProperty("ended_conv");
  });

  it("through the records server: the sibling's delayed put of the request keeps the friendship", async () => {
    const s = await siblings();
    // The XR accepted at 2 and its put landed.
    await s.fX.db.runInTransaction(tx =>
      s.xr.sync.put("contact", PEER, dmCopy("active", 2, T_DM + 60_000, 1), tx),
    );
    await flushRecords(s.fX, s.xr);
    // The Pixel's put of its own lay of the request, at 3, arrives after: it conflicts and merges.
    await s.fP.db.runInTransaction(tx =>
      s.pixel.sync.put("contact", PEER, dmCopy("requested_in", 3, T_DM, 1), tx),
    );
    await flushRecords(s.fP, s.pixel);
    // MUTATION (generation first for one DM): every device now holds the request.
    expect(await s.pixel.sync.read("contact", PEER)).toMatchObject({
      state: "active",
      generation: 3,
    });
    // A device linked after it lists the friendship.
    const fN = await makeLocalDb();
    const linked = makeRecords(fN, { userId: ME, deviceId: "android-new001", rpc: s.server });
    linked.sync.start();
    await linked.settle();
    expect(await linked.sync.read("contact", PEER)).toMatchObject({
      state: "active",
      generation: 3,
      wire_gen: 1,
    });
    await fN.close();
    for (const f of [s.fP, s.fX]) await f.close();
  });
});

describe("fix 6: a co-member record never ends a pending request", () => {
  it("the merge keeps the request over a sibling's co-member put of the same generation", () => {
    // The XR asked PEER at 4; the Pixel, from generation 3, joined a group with PEER and laid
    // co_member at 4, later.
    const request = dmCopy("requested_out", 4, T_DM);
    const group = coMember(PEER, 4, T_DM + 60_000);
    // MUTATION (requests ranked with co_member): the later co_member wins the tie.
    const merged = mergedWithSibling(request, group, PEER);
    expect(merged).toMatchObject({ state: "requested_out", conversation_id: DM, generation: 4 });
    // The group is a fact of both copies.
    expect(merged.via_groups).toEqual(["group-1"]);
  });

  it("a received request too", () => {
    const merged = mergedWithSibling(
      dmCopy("requested_in", 4, T_DM, 1),
      coMember(PEER, 4, T_DM + 60_000),
      PEER,
    );
    expect(merged).toMatchObject({ state: "requested_in", conversation_id: DM });
  });

  it("a sibling that lays a group's co-member record keeps the pending request it does not name", async () => {
    const s = await siblings("requested_out");
    await pixelPutsAndXrLays(s, coMember(PEER, 4, T_DM + 60_000));
    // MUTATION (every held DM erased): the requester erases the conversation and the peer's
    //   accept is refused `no_such_request`.
    expect(wipeOf(s.fX)).toBeUndefined();
    expect(linesOf("dm.record_laid")).toContainEqual(
      expect.objectContaining({ outcome: "skipped:co_member_other_dm" }),
    );
    for (const f of [s.fP, s.fX]) await f.close();
  });

  it("only a record that names no conversation may name the DM it ended", () => {
    expect(() =>
      validateRecordBody("contact", { ...dmCopy("closed", 2, T_DM), ended_conv: OTHER_DM }),
    ).toThrow(/ended_conv/);
    expect(() =>
      validateRecordBody("contact", {
        ...coMember(PEER, 3, T_DM),
        ended_conv: coMemberConversationId(PEER),
      }),
    ).toThrow(/ended_conv/);
    expect(() =>
      validateRecordBody("contact", { ...coMember(PEER, 3, T_DM), ended_conv: DM }),
    ).not.toThrow();
  });
});
