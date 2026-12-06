/**
 * A superseded relation settles its own unsent rows, and no stuck row walls the account's
 * deliveries (seen on a phone).
 *
 * The phone that showed a friend QR accepted every scan, and none of its hand-overs and accepts
 * ever left it: an older unsettled row of the same order key (`control:door.handover:<peer>`,
 * `dm:<peer>`) held each new one, and a profile grant whose parent accept was stuck walled the
 * whole `GLOBAL_DELIVERY` lane — every peer's hand-overs, accepts and grants — with nothing said.
 *
 *   - the relation that ends or is replaced closes, in its own transaction, the rows it still
 *     had to send (`dm.accept` / `dm.request` / `dm.close` of its conversation, its hand-overs),
 *     terminal and named `RELATION_SUPERSEDED`; another peer's rows are untouched;
 *   - a child whose parent is unsettled is passed over in the deliveries' lane, never a wall;
 *   - every hold is named once per state: `outbox.row_held {op, by, holder_op, holder_status}`.
 */
import { requestDm } from "@/core/use-cases/dm/requestDm";
import { acceptDm } from "@/core/use-cases/dm/acceptDm";
import { closeDm } from "@/core/use-cases/dm/closeDm";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { readContact, type HandedDoor } from "@/infrastructure/delivery/doorKeeper";
import { logger } from "@/infrastructure/logger";
import { deliver, goLive, makeParty, type Party } from "../helpers/w1Party";
import { makeDeps, makeOutbox, makeRow } from "../helpers/outbox";
import { makeTestDb } from "../helpers/sqlite";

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

let serial = 0;
const eventId = () => (++serial).toString(16).padStart(32, "0");

/** Rows of `p`'s account in its real outbox table, as a relation of the past left them. */
async function seed(
  p: Party,
  rows: Array<{
    op: "dm.control" | "dm.accept" | "dm.request";
    peer: string;
    type?: string;
    conversationId?: string;
    parent?: string;
  }>,
): Promise<string[]> {
  const repo = new OutboxRepository(p.db as never, p.userId);
  const ids: string[] = [];
  for (const r of rows) {
    const { outbox_id } = await p.db.runInTransaction(tx =>
      repo.enqueue(tx as never, {
        op: r.op,
        idempotency_key: eventId(),
        conversation_id: r.conversationId,
        parent_outbox_id: r.parent ? ids[Number(r.parent)] : undefined,
        payload: {
          ...(r.type ? { type: r.type } : {}),
          peer_user_id: r.peer,
          event_id: eventId(),
          own_copy: r.op !== "dm.control",
          body: {},
        },
      }),
    );
    ids.push(outbox_id);
  }
  return ids;
}

const rowOf = (p: Party, id: string) =>
  p.db.raw
    .prepare(`SELECT status, terminal, failed_reason FROM outbox WHERE outbox_id = ?`)
    .get(id) as { status: string; terminal: number; failed_reason: string | null };

describe("a superseded relation settles its own unsent rows", () => {
  let A: Party;
  let B: Party;
  let first: string;

  beforeEach(async () => {
    jest.clearAllMocks();
    A = makeParty("alice");
    B = makeParty("bob");
    await goLive(A);
    await goLive(B);
    ({ conversationId: first } = await requestDm(
      { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
      A.deps,
    ));
    await deliver(A, B);
    await acceptDm({ conversationId: first }, B.deps);
    await deliver(B, A);
  });

  /** B's stuck rows of the relation with A, and one hand-over to someone else. */
  const seedStuck = () =>
    seed(B, [
      { op: "dm.control", type: "door.handover", peer: A.userId },
      { op: "dm.accept", peer: A.userId, conversationId: first, parent: "0" },
      { op: "dm.control", type: "profile.grant", peer: A.userId, parent: "1" },
      { op: "dm.control", type: "door.handover", peer: "carol" },
    ]);

  it("when the peer starts over while active", async () => {
    const [handover, accept, grant, carol] = await seedStuck();
    await closeDm({ conversationId: first, reason: "deleted" }, A.deps);
    for (const q of A.queued) q.delivered = true;
    await requestDm(
      { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
      A.deps,
    );
    await deliver(A, B);

    // MUTATION: not settled in `while_active` — the stuck hand-over and accept hold the next
    //   relation's behind their keys for good.
    for (const id of [handover, accept]) {
      expect(rowOf(B, id)).toEqual({
        status: "FAILED",
        terminal: 1,
        failed_reason: "RELATION_SUPERSEDED: peer_started_over",
      });
    }
    // The grant follows its parent by the flusher's own rule (PARENT_FAILED, with its
    // compensation); another peer's hand-over is untouched.
    expect(rowOf(B, grant).status).toBe("PENDING");
    expect(rowOf(B, carol).status).toBe("PENDING");
    expect(logger.info).toHaveBeenCalledWith("dm.relation_rows_closed", {
      end: "peer_started_over",
      closed: 2,
      in_flight: 0,
      ops: { "door.handover": 1, "dm.accept": 1 },
    });
  });

  it("a parked row is closed; a row in flight is marked and closed at its hand-back", async () => {
    const [handover, accept] = await seedStuck();
    const set = (id: string, sql: string) =>
      B.db.raw.prepare(`UPDATE outbox SET ${sql} WHERE outbox_id = ?`).run(id);
    set(handover, "status = 'INFLIGHT'");
    set(accept, "status = 'FAILED', terminal = 0");
    await closeDm({ conversationId: first, reason: "deleted" }, B.deps);

    expect(rowOf(B, accept)).toMatchObject({ status: "FAILED", terminal: 1 });
    // The scheduler still holds the hand-over: marked, not taken from under it.
    expect(rowOf(B, handover)).toEqual({
      status: "INFLIGHT",
      terminal: 0,
      failed_reason: "RELATION_SUPERSEDED: closed_here",
    });
    // It hands the row back (waiting for a door): closed for good instead of PENDING again.
    // MUTATION: the hand-back unguarded — the dead hand-over holds the key once more.
    const repo = new OutboxRepository(B.db as never, B.userId);
    await repo.deferRetry(handover, new Date().toISOString(), "awaiting_door");
    expect(rowOf(B, handover)).toEqual({
      status: "FAILED",
      terminal: 1,
      failed_reason: "RELATION_SUPERSEDED: closed_here",
    });
  });

  it("a row in flight at a kill is closed at boot, never revived", async () => {
    const [handover] = await seedStuck();
    B.db.raw.prepare(`UPDATE outbox SET status = 'INFLIGHT' WHERE outbox_id = ?`).run(handover);
    await closeDm({ conversationId: first, reason: "deleted" }, B.deps);
    await new OutboxRepository(B.db as never, B.userId).rehydrateInflightOnBoot();
    expect(rowOf(B, handover)).toMatchObject({ status: "FAILED", terminal: 1 });
  });

  it("a co-member's end keeps its hand-overs: the group still goes through those doors", async () => {
    const [handover, accept] = await seedStuck();
    await B.db.runInTransaction(async tx => {
      const c = await readContact(tx as never, A.userId);
      await B.records.put("contact", A.userId, { ...c!, via_groups: ["group-1"] }, tx as never);
    });
    await closeDm({ conversationId: first, reason: "deleted" }, B.deps);
    expect(rowOf(B, accept).failed_reason).toBe("RELATION_SUPERSEDED: closed_here");
    // MUTATION: `handovers: true` for a co-member — the group's pair doors never reach them.
    expect(rowOf(B, handover).status).toBe("PENDING");
  });

  it("when this account closes it", async () => {
    const [handover, accept, , carol] = await seedStuck();
    await closeDm({ conversationId: first, reason: "deleted" }, B.deps);
    // MUTATION: not settled in `closeWithin` — the close waits behind the stuck accept.
    expect(rowOf(B, accept).failed_reason).toBe("RELATION_SUPERSEDED: closed_here");
    expect(rowOf(B, handover).failed_reason).toBe("RELATION_SUPERSEDED: closed_here");
    expect(rowOf(B, carol).status).toBe("PENDING");
    // The close itself is queued after, and is not touched.
    expect(B.ops("dm.close")).toHaveLength(1);
  });
});

describe("crossed requests: the side that takes theirs settles its own request", () => {
  it("our unsent request of the erased conversation is closed before the accept is queued", async () => {
    jest.clearAllMocks();
    const A = makeParty("alice");
    const B = makeParty("bob");
    await goLive(A);
    await goLive(B);
    const ask = (from: Party, to: Party) =>
      requestDm(
        { peerUserId: to.userId, door: { via: "intro", door: introOf(to), peerTier: "FREE" } },
        from.deps,
      );
    const a = await ask(A, B);
    const b = await ask(B, A);
    // The lower conversation id survives on both sides: the other side takes theirs.
    const [taker, giver, ours] =
      a.conversationId > b.conversationId ? [A, B, a.conversationId] : [B, A, b.conversationId];
    // The taker's request row as the app's outbox holds it (the party's outbox is a list).
    const [request] = await seed(taker, [
      { op: "dm.request", peer: giver.userId, conversationId: ours },
    ]);
    await deliver(giver, taker);
    // MUTATION: not settled — our dead request holds the accept behind `dm:<peer>`.
    expect(rowOf(taker, request)).toMatchObject({
      status: "FAILED",
      terminal: 1,
      failed_reason: "RELATION_SUPERSEDED: crossed_took_theirs",
    });
  });
});

describe("the deliveries' lane is never walled by a stuck parent", () => {
  let flusher: OutboxFlusher | null = null;
  afterEach(async () => {
    await flusher?.stop();
    flusher = null;
  });

  it("passes over a grant whose accept is stuck, and starts the hand-over behind it", async () => {
    const accept = makeRow({
      outbox_id: "ob-accept",
      op: "dm.accept",
      conversation_id: "c-old",
      payload: JSON.stringify({ peer_user_id: "bob" }),
    });
    const grant = makeRow({
      outbox_id: "ob-grant",
      op: "dm.control",
      idempotency_key: "k-grant",
      conversation_id: null,
      parent_outbox_id: "ob-accept",
      payload: JSON.stringify({ type: "profile.grant", peer_user_id: "bob" }),
    });
    const handover = makeRow({
      outbox_id: "ob-handover",
      op: "dm.control",
      idempotency_key: "k-handover",
      conversation_id: null,
      payload: JSON.stringify({ type: "door.handover", peer_user_id: "carol" }),
    });
    // The selector hands the lane the grant and the hand-over; the accept waits for a door.
    const outbox = makeOutbox([grant, handover]);
    outbox.findById = async (id: string) =>
      id === accept.outbox_id ? accept : ([grant, handover].find(r => r.outbox_id === id) ?? null);
    const started: string[] = [];
    const { deps } = makeDeps(outbox, async () => ({}));
    flusher = OutboxFlusher.create(
      {
        ...deps,
        deliveries: {
          run: async (row: { outbox_id: string }) => {
            started.push(row.outbox_id);
          },
          stop: async () => {},
        },
      } as never,
      { kickDebounceMs: 1 },
    );
    await flusher.start();
    for (let i = 0; i < 200 && started.length === 0; i++) await new Promise(r => setTimeout(r, 5));

    // MUTATION: the lane walled at the grant — no peer's hand-over leaves the phone.
    expect(started).toEqual(["ob-handover"]);
    expect(logger.info).toHaveBeenCalledWith("outbox.row_held", {
      outbox_id: "ob-grant",
      op: "dm.control",
      by: "parent",
      holder_op: "dm.accept",
      holder_status: "PENDING",
      lane: "pass-over",
    });
  });
});

describe("a row held behind an older row of its key is named, once per state", () => {
  it("outbox.row_held by key, said again only when the hold changes", async () => {
    jest.clearAllMocks();
    const db = makeTestDb();
    const repo = new OutboxRepository(db as never, "me");
    const handover = (peer: string) =>
      db.runInTransaction(tx =>
        repo.enqueue(tx as never, {
          op: "dm.control",
          idempotency_key: eventId(),
          payload: { type: "door.handover", peer_user_id: peer, event_id: eventId(), body: {} },
        }),
      );
    const older = await handover("bob");
    const newer = await handover("bob");
    // The older one waits in backoff: it is not selected, and it holds the newer.
    db.raw
      .prepare(`UPDATE outbox SET next_attempt_at = '2999-01-01T00:00:00.000Z' WHERE outbox_id = ?`)
      .run(older.outbox_id);

    expect(await repo.peekDue(50)).toEqual([]);
    const held = () =>
      (logger.info as jest.Mock).mock.calls.filter(c => c[0] === "outbox.row_held");
    // MUTATION: not said — the hold is invisible and the proof must be read out of the table.
    expect(held()).toEqual([
      [
        "outbox.row_held",
        {
          outbox_id: newer.outbox_id,
          op: "dm.control",
          by: "key",
          holder_op: "dm.control",
          holder_status: "PENDING",
        },
      ],
    ]);
    await repo.peekDue(50);
    expect(held()).toHaveLength(1);

    // The holder parks: a new state of the hold, said once more.
    db.raw
      .prepare(`UPDATE outbox SET status = 'FAILED', terminal = 0 WHERE outbox_id = ?`)
      .run(older.outbox_id);
    await repo.peekDue(50);
    expect(held()).toHaveLength(2);
    expect(held()[1][1]).toMatchObject({ by: "key", holder_status: "PARKED" });
  });
});
