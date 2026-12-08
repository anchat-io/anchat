/**
 * Handing a group over, and the ways it failed on phones:
 *
 *   - The owner promoted the successor, the socket dropped, and the
 *     promotion waited to retry. The transfer then purged the conversation's
 *     queue — the promotion with it — and went out alone, refused: "new owner
 *     must be an existing admin".
 *   - The refused transfer was compensated for the participants
 *     but not for the owner, so the owner read as a member and their next leave
 *     went out as a member's, leaving the group without its owner.
 *
 *   - The membership reconcile re-sends a leave it finds
 *     unconverged — and a transfer still in the outbox looks exactly like one,
 *     so it would send the OWNER's self-leave, which the server now refuses.
 *
 * RULE FOR THIS FILE: every case traces to one of those scars.
 */
jest.mock("@/state/stores/authStore", () => ({
  authStore: { getState: () => ({ userId: "me" }) },
}));

import { transferGroupOwnership } from "@/core/use-cases/groups";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import {
  reconcileConversationParticipants,
  reconcileMembership,
} from "@/infrastructure/sync/reconcileConversations";
import type { OutboxRow } from "@/infrastructure/sync/types";
import { makeDeps, makeOutbox, makeRow } from "../helpers/outbox";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

describe("a transfer and the promotion it rests on (3116)", () => {
  let db: TestDb;
  let outbox: OutboxRepository;

  beforeEach(() => {
    db = makeTestDb();
    outbox = new OutboxRepository(db as never, "me");
  });
  afterEach(() => db.close());

  const transfer = () =>
    transferGroupOwnership({ conversationId: "g1", ownerUserId: "me", newOwnerUserId: "bob" }, {
      db: { runInTransaction: <T>(fn: (tx: unknown) => Promise<T>) => fn(db.tx()) },
      conversationRepo: { updateOwnerLocal: async () => undefined },
      participantRepo: {
        getAcceptedRole: async () => "OWNER",
        find: async () => ({ participant_id: "p-bob", role: "ADMIN" }),
        updateRoleLocal: async () => undefined,
        markLeftLocal: async () => undefined,
      },
      outbox,
    } as never);

  const enqueue = (op: string, payload: Record<string, unknown>, key: string) =>
    outbox.enqueue(db.tx() as never, { op, idempotency_key: key, conversation_id: "g1", payload });

  const transferRow = () =>
    db.get<{ parent_outbox_id: string | null }>(
      `SELECT parent_outbox_id FROM outbox WHERE op = 'conversation.transfer-owner'`,
    );

  it("waits on the successor's promotion while it has not landed", async () => {
    const { outbox_id } = await enqueue(
      "participant.promote",
      { conversation_id: "g1", target_user_id: "bob" },
      "p-bob:role:ADMIN:t",
    );
    await transfer();
    expect((await transferRow())?.parent_outbox_id).toBe(outbox_id);
  });

  it("drops nothing the leaver queued — the promotion least of all", async () => {
    await enqueue("participant.promote", { conversation_id: "g1", target_user_id: "bob" }, "k1");
    await enqueue("message.create", { conversation_id: "g1" }, "k2");
    await transfer();
    const ops = (await db.getAll<{ op: string }>(`SELECT op FROM outbox ORDER BY enqueued_at`)).map(
      r => r.op,
    );
    expect(ops).toEqual(["participant.promote", "message.create", "conversation.transfer-owner"]);
  });

  it("waits on nothing when the promotion has landed, or was someone else's", async () => {
    const { outbox_id } = await enqueue(
      "participant.promote",
      { conversation_id: "g1", target_user_id: "bob" },
      "k1",
    );
    await outbox.markSynced(outbox_id);
    await enqueue("participant.promote", { conversation_id: "g1", target_user_id: "carol" }, "k2");
    await transfer();
    expect((await transferRow())?.parent_outbox_id).toBeNull();
  });
});

describe("a transfer waiting on its promotion, as the outbox sends it (3116)", () => {
  const transferRow = makeRow({
    outbox_id: "ob-transfer",
    op: "conversation.transfer-owner",
    conversation_id: "g1",
    parent_outbox_id: "ob-promote",
    payload: JSON.stringify({ conversation_id: "g1", new_owner_user_id: "bob", nonce: "n" }),
  });

  async function flush(parent: OutboxRow | null) {
    const rows = [transferRow];
    const fake = makeOutbox(rows);
    fake.findById = async (id: string) =>
      id === "ob-promote" ? parent : (rows.find(r => r.outbox_id === id) ?? null);
    const sent: string[] = [];
    const { deps, emitted } = makeDeps(fake, async op => {
      sent.push(op);
      return { ok: true };
    });
    const flusher = OutboxFlusher.create(deps as never, { maxAttempts: 8, kickDebounceMs: 1 });
    await flusher.start();
    await sleep(30);
    await flusher.stop();
    return { fake, sent, emitted };
  }

  it("is not sent while the promotion waits out its backoff", async () => {
    const { sent, fake } = await flush(
      makeRow({ outbox_id: "ob-promote", op: "participant.promote", status: "PENDING" }),
    );
    expect(sent).toHaveLength(0);
    expect(fake.named("markFailed")).toHaveLength(0);
  });

  it("waits, unfailed, for a promotion parked after running out of attempts", async () => {
    // Boot revives a FAILED row that is not terminal; the transfer is still
    // owed then. MUTATION: failing the child of any FAILED parent loses it.
    const { sent, fake, emitted } = await flush(
      makeRow({
        outbox_id: "ob-promote",
        op: "participant.promote",
        status: "FAILED",
        terminal: 0,
      }),
    );
    expect(sent).toHaveLength(0);
    expect(fake.named("markFailed")).toHaveLength(0);
    expect(emitted.filter(e => e.topic === "outbox_op_failed")).toHaveLength(0);
  });

  it("fails with the promotion, said, so the transfer is compensated", async () => {
    // The promotion was refused for good (terminal).
    const { sent, fake, emitted } = await flush(
      makeRow({
        outbox_id: "ob-promote",
        op: "participant.promote",
        status: "FAILED",
        terminal: 1,
      }),
    );
    expect(sent).toHaveLength(0);
    expect(fake.named("markFailed")).toHaveLength(1);
    const ev = emitted.filter(e => e.topic === "outbox_op_failed");
    expect(ev[0].payload).toMatchObject({
      op: "conversation.transfer-owner",
      code: "PARENT_FAILED",
      conversationId: "g1",
    });
  });

  it("fails, said, when the promotion is gone", async () => {
    const { emitted } = await flush(null);
    const ev = emitted.filter(e => e.topic === "outbox_op_failed");
    expect(ev[0].payload).toMatchObject({ code: "PARENT_MISSING" });
  });
});

describe("a reconcile restores the owner with the participants (3117)", () => {
  function infra(createdBy: unknown, localOwner: string) {
    const ownerWrites: string[] = [];
    // The reconcile records the seq its whole list was read at (`members_stated_seq`).
    const tx = { emit: () => undefined, execute: async () => ({ rowsAffected: 1 }) };
    return {
      ownerWrites,
      infra: {
        rpc: {
          invoke: async () => ({
            participants: [
              {
                participant_id: "p-me",
                user_id: "me",
                role: "OWNER",
                acceptance_status: "ACCEPTED",
                joined_at: "t",
                left_at: null,
                invited_by: null,
                requested_by: null,
                ghost_trail_exempt: 0,
                server_seq: 1,
              },
            ],
            ...(createdBy === undefined ? {} : { created_by: createdBy, owner_seq: 41 }),
          }),
        },
        participantRepo: {
          listActive: async () => [{ user_id: "me" }],
          // The own row as it stood before the question: read by the
          // reconcile before it asks; these cases never see a refusal.
          findFresh: async () => null,
          reconcileFromServer: async () => undefined,
          markLeftLocal: async () => undefined,
        },
        conversationRepo: {
          findById: async () => ({ conversation_id: "g1", created_by: localOwner }),
          updateOwnerLocal: async (_id: string, owner: string, seq: number | null) => {
            ownerWrites.push(`${owner}@${seq}`);
            return true;
          },
        },
        db: {
          runInTransaction: <T>(fn: (t: unknown) => Promise<T>) => fn(tx),
          // The device-only guard asks the write connection; a server conversation here.
          getFresh: async () => ({ conversation_id: "g1", seq_domain: "server" }),
        },
        emitter: { emit: () => undefined },
      },
    };
  }

  it("writes the server's owner over the one a refused transfer left", async () => {
    const { infra: i, ownerWrites } = infra("me", "bob");
    await reconcileConversationParticipants(i as never, "g1");
    // MUTATION: the owner written with no version — a hand-over this device
    // applied after the server's read is put back.
    expect(ownerWrites).toEqual(["me@41"]);
  });

  it("writes nothing when the owner already agrees", async () => {
    const { infra: i, ownerWrites } = infra("me", "me");
    await reconcileConversationParticipants(i as never, "g1");
    expect(ownerWrites).toEqual([]);
  });

  it.each([undefined, null, ""])(
    "does not guess an owner the server did not name (%p)",
    async v => {
      const { infra: i, ownerWrites } = infra(v, "bob");
      await reconcileConversationParticipants(i as never, "g1");
      expect(ownerWrites).toEqual([]);
    },
  );
});

describe("the membership reconcile and a leave still on its way (3123 review)", () => {
  let db: TestDb;
  let outbox: OutboxRepository;

  beforeEach(() => {
    db = makeTestDb();
    outbox = new OutboxRepository(db as never, "me");
    // After a transfer to bob, locally: bob owns the group and this user left —
    // while the server, which has not seen the transfer, still lists them.
    db.raw.exec(
      `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
       VALUES ('g1', 'GROUP', 'bob', 't', 't')`,
    );
    db.raw.exec(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, left_at)
       VALUES ('p-me', 'g1', 'me', 'OWNER', 't', '2026-10-05T10:00:00.000Z')`,
    );
  });
  afterEach(() => db.close());

  const reconcile = () =>
    reconcileMembership({
      rpc: { invoke: async () => ({ conversation_ids: ["g1"] }) },
      db: {
        getAll: db.getAll,
        runInTransaction: <T>(fn: (tx: unknown) => Promise<T>) => fn(db.tx()),
      },
      outboxRepo: outbox,
      participantRepo: { markLeftLocal: async () => undefined },
      emitter: { emit: () => undefined },
    } as never);

  const leaves = () =>
    db.getAll<{ op: string }>(`SELECT op FROM outbox WHERE op = 'participant.remove'`);

  it("sends no leave while the transfer is still in the outbox", async () => {
    await outbox.enqueue(db.tx() as never, {
      op: "conversation.transfer-owner",
      idempotency_key: "g1:transfer-owner:bob:n",
      conversation_id: "g1",
      payload: { conversation_id: "g1", new_owner_user_id: "bob", nonce: "n" },
    });
    await reconcile();
    expect(await leaves()).toHaveLength(0);
  });

  it("still converges a leave that was lost", async () => {
    await reconcile();
    expect(await leaves()).toHaveLength(1);
  });
});
