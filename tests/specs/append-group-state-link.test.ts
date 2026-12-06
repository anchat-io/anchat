/**
 * A chain link that records a membership op waits for that op, on its group's
 * own lane: sent first, the link could
 * reach the server before the membership, and a member closing a departure
 * would read "gone" against a head that lists them.
 */
import nacl from "tweetnacl";

import {
  REBASE_GENERATION_KEY,
  appendGroupStateLink,
} from "@/core/use-cases/groupState/appendGroupStateLink";

const k = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0x11));
const identity = { publicKey: k.publicKey, secretKey: k.secretKey };

async function append(extra: {
  parentOutboxId?: string | null;
  rebaseGeneration?: number;
  seq?: number;
  prevStateHash?: Uint8Array | null;
}) {
  const enqueued: Array<Record<string, unknown>> = [];
  await appendGroupStateLink(
    {
      conversationId: "g-1",
      seq: 2,
      prevStateHash: new Uint8Array(32).fill(7),
      members: [{ userId: "me", accountPublicKey: k.publicKey, role: "OWNER" }],
      authorUserId: "me",
      nowIso: "2026-10-02T10:00:00.000Z",
      ...extra,
    },
    {
      db: { runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn({} as never) },
      outbox: {
        enqueue: async (_tx: unknown, op: Record<string, unknown>) => {
          enqueued.push(op);
          return { outbox_id: "x" };
        },
      } as never,
      accountIdentity: identity as never,
    },
  );
  return enqueued[0];
}

describe("appendGroupStateLink", () => {
  it("queues on the group's lane, after the membership op it records", async () => {
    const op = await append({ parentOutboxId: "ob-add" });
    expect(op.conversation_id).toBe("g-1");
    expect(op.parent_outbox_id).toBe("ob-add");
    expect(op.idempotency_key).toBe("g-1:group-state:2");
  });

  it("records nothing of the rebase for a first signature, and the generation for a re-signature", async () => {
    const first = await append({});
    expect(REBASE_GENERATION_KEY in (first.payload as object)).toBe(false);
    expect(first.parent_outbox_id).toBeUndefined();
    const again = await append({ rebaseGeneration: 2 });
    expect((again.payload as Record<string, unknown>)[REBASE_GENERATION_KEY]).toBe(2);
  });

  it("never queues a genesis: it rides only in the group's creation", async () => {
    // MUTATION: a genesis queued here — a member of a group with an empty chain
    // publishes one naming itself the owner.
    await expect(append({ seq: 0, prevStateHash: null })).rejects.toThrow(/genesis/);
  });
});
