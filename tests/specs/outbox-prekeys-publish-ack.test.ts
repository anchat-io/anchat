/**
 * A `prekeys.publish` ack starts the grace of the pair it replaced.
 *
 * The server's own moment of acceptance comes back in the ack. It is recorded in
 * the same transaction that marks the row SYNCED — so a failure leaves the row to
 * be sent again (the server repeats the original moment), never half-recorded —
 * and an ack that does not say when is not marked done.
 */
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { makeDeps, makeOutbox, makeRow } from "../helpers/outbox";

const publishRow = (payload: Record<string, unknown>) =>
  makeRow({
    op: "prekeys.publish",
    conversation_id: null,
    user_id: "user-1",
    payload: JSON.stringify(payload),
  } as never);

async function runOne(
  payload: Record<string, unknown>,
  ack: unknown,
  settle: (input: unknown, tx: unknown) => Promise<unknown>,
) {
  const outbox = makeOutbox([publishRow(payload)]);
  const { deps } = makeDeps(outbox, async () => ack);
  const order: string[] = [];
  const tx = { execute: async () => ({ rowsAffected: 0 }), emit: () => {} };
  (deps.db as unknown as { runInTransaction: unknown }).runInTransaction = async (
    fn: (t: unknown) => Promise<unknown>,
  ) => {
    order.push("begin");
    const out = await fn(tx);
    order.push("commit");
    return out;
  };
  (outbox as unknown as { markSynced: unknown }).markSynced = async () => {
    order.push("markSynced");
  };
  const flusher = OutboxFlusher.create(
    {
      ...deps,
      settlePrekeysPublished: async (input: unknown, t: unknown) => {
        order.push("settle");
        return settle(input, t);
      },
    } as never,
    { maxAttempts: 8, kickDebounceMs: 1 },
  );
  await flusher.start();
  await new Promise(r => setTimeout(r, 30));
  await flusher.stop();
  return { order, outbox, tx };
}

describe("the ack of a signed prekey's publish", () => {
  const payload = { device_id: "ios-a", signed_prekey: { spk_id: "spk-2", spk_seq: 2 } };
  const ack = { ok: true, spk_published: true, spk_accepted_at: "2026-10-30T09:15:42.123Z" };

  it("settles inside the transaction that marks the row SYNCED", async () => {
    const seen: unknown[] = [];
    const { order, tx } = await runOne(payload, ack, async (input, t) => {
      seen.push([input, t]);
    });

    // MUTATION: settling after (or outside) the transaction can lose the moment
    // while the row is already marked done — the older pair is then never retired.
    expect(order).toEqual(["begin", "markSynced", "settle", "commit"]);
    const [input, usedTx] = seen[0] as [{ payload: unknown; ack: unknown }, unknown];
    expect(input.payload).toMatchObject(payload);
    expect(input.ack).toEqual(ack);
    expect(usedTx).toBe(tx);
  });

  it("leaves the row unsynced when the settle throws, so it is sent again", async () => {
    const { outbox } = await runOne(payload, { ok: true }, async () => {
      throw new Error("does not say when");
    });
    // The transaction threw: nothing past it ran for this row.
    expect(outbox.named("markFailed")).toHaveLength(0);
    expect(outbox.named("scheduleRetry")).toHaveLength(0);
  });
});
