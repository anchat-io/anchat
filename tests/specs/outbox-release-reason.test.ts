/**
 * Writes refused because the account's signup never finished wait in the
 * outbox; once finalize lands they are due at once, not when their
 * 30-second wait runs out — and nothing else is released with them.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";

let f: LocalDbFixture;
let outbox: OutboxRepository;
beforeEach(async () => {
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, "me");
});
afterEach(() => f.close());

const later = () => new Date(Date.now() + 30_000).toISOString();
const due = (id: string) =>
  (
    f.raw.prepare(`SELECT next_attempt_at FROM outbox WHERE outbox_id = ?`).get(id) as {
      next_attempt_at: string | null;
    }
  ).next_attempt_at;

it("releases only the rows held for that reason", async () => {
  const ids: string[] = [];
  for (const op of ["message.create", "reaction.add", "conversation.create-group"]) {
    const { outbox_id } = await f.db.runInTransaction(tx =>
      outbox.enqueue(tx, {
        op,
        idempotency_key: `k-${op}`,
        payload: { x: 1, message_id: "m-1", conversation_id: "c-1" },
      }),
    );
    ids.push(outbox_id);
  }
  await outbox.deferRetry(ids[0], later(), "ACCOUNT_UNFINISHED");
  await outbox.deferRetry(ids[1], later(), "ACCOUNT_UNFINISHED");
  await outbox.deferRetry(ids[2], later(), "DEVICE_PENDING");
  // MUTATION: no release — what finalize unblocked still waits its 30 seconds.
  expect(await outbox.releaseWaiting({ reason: "ACCOUNT_UNFINISHED" })).toEqual({ updated: 2 });
  expect(due(ids[0])).toBeNull();
  expect(due(ids[1])).toBeNull();
  // MUTATION: released by anything but the reason — a device still waiting
  // for its admission is sent and refused again.
  expect(due(ids[2])).not.toBeNull();
});

it("a payload filter releases only the rows of that reason that name the value", async () => {
  const mk = async (key: string, to: string) =>
    (
      await f.db.runInTransaction(tx =>
        outbox.enqueue(tx, {
          op: "device-mail.send",
          idempotency_key: key,
          payload: { recipient_user_id: to },
        }),
      )
    ).outbox_id;
  const a = await mk("a", "peer");
  const b = await mk("b", "other");
  const c = await mk("c", "peer");
  await outbox.deferRetry(a, later(), "recipient-not-published");
  await outbox.deferRetry(b, later(), "recipient-not-published");
  // Same op, same recipient, another cause: backing off for something else.
  await outbox.deferRetry(c, later(), "DEVICE_PENDING");
  expect(
    await outbox.releaseWaiting({
      reason: "recipient-not-published",
      op: "device-mail.send",
      payloadPath: "$.recipient_user_id",
      value: "peer",
    }),
  ).toEqual({ updated: 1 });
  expect(due(a)).toBeNull();
  expect(due(b)).not.toBeNull();
  // MUTATION: the old releaseWaitingByPayload ignored the reason and freed this one.
  expect(due(c)).not.toBeNull();
});
