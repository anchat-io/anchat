/**
 * `creationUnsettled`: has this account's creation of a conversation settled
 * with the server?
 *
 * Until it has, the server holds nothing of the conversation, so there is no
 * history to ask it for. The answer is the "unsettled" `AWAITS_CREATE` already
 * waits on (PENDING, INFLIGHT, parked), read from one shared statement; a settled
 * or refused creation is not it.
 *
 * The REAL repository over real SQLite.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";

let f: LocalDbFixture;
let outbox: OutboxRepository;
beforeEach(async () => {
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, "me");
});
afterEach(async () => {
  await f.close();
});

async function queueCreate(
  conversationId: string,
  op = "conversation.create-group",
): Promise<string> {
  const { outbox_id } = await f.db.runInTransaction(tx =>
    outbox.enqueue(tx, {
      op,
      idempotency_key: `${op}:${conversationId}`,
      payload: { conversation_id: conversationId },
      conversation_id: conversationId,
    }),
  );
  return outbox_id;
}

describe("creationUnsettled", () => {
  it("a creation waiting to be sent is unsettled", async () => {
    await queueCreate("c1");
    expect(await outbox.creationUnsettled("c1")).toBe(true);
  });

  it("a DM has no server creation, so a DM request settles nothing here", async () => {
    // A DM is a request deposited to the peer; the server holds no conversation
    // to wait for, and a history page of it is refused by name elsewhere.
    // MUTATION: `dm.request` added to the creation ops — a DM reads as a
    // conversation the server has yet to create.
    await f.db.runInTransaction(tx =>
      outbox.enqueue(tx, {
        op: "dm.request",
        idempotency_key: "dm.request:c1",
        payload: { conversation_id: "c1", peer_user_id: "bob" },
        conversation_id: "c1",
      }),
    );
    expect(await outbox.creationUnsettled("c1")).toBe(false);
  });

  it("a creation in flight is unsettled", async () => {
    const id = await queueCreate("c1");
    expect((await outbox.claimForStart(id)).kind).toBe("claimed");
    expect(await outbox.creationUnsettled("c1")).toBe(true);
  });

  it("a creation parked until the next boot is unsettled", async () => {
    const id = await queueCreate("c1");
    await outbox.markParked(id, "ran out of attempts");
    expect(await outbox.creationUnsettled("c1")).toBe(true);
  });

  it("a creation the server took is settled", async () => {
    const id = await queueCreate("c1");
    await outbox.markSynced(id);
    expect(await outbox.creationUnsettled("c1")).toBe(false);
  });

  it("a creation the server refused for good is settled (its rollback takes the room)", async () => {
    const id = await queueCreate("c1");
    await outbox.markFailed(id, "TIER_GATE");
    expect(await outbox.creationUnsettled("c1")).toBe(false);
  });

  it("a conversation with no creation row (made elsewhere, or joined) is settled", async () => {
    expect(await outbox.creationUnsettled("c1")).toBe(false);
  });

  it("only THIS conversation's creation counts", async () => {
    await queueCreate("c1");
    expect(await outbox.creationUnsettled("c2")).toBe(false);
  });

  it("another account's unsettled creation is not this account's", async () => {
    await queueCreate("c1");
    const other = new OutboxRepository(f.db as never, "someone-else");
    expect(await other.creationUnsettled("c1")).toBe(false);
  });

  it("a repository with no account holds no rows", async () => {
    await queueCreate("c1");
    expect(await new OutboxRepository(f.db as never, null).creationUnsettled("c1")).toBe(false);
  });

  it("the answer follows the row through its states, fresh each time", async () => {
    const id = await queueCreate("c1");
    expect(await outbox.creationUnsettled("c1")).toBe(true);
    await outbox.markSynced(id);
    expect(await outbox.creationUnsettled("c1")).toBe(false);
  });
});
