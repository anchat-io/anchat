/**
 * An enqueue that finds the op already queued under its key hands back THAT
 * row's id: a chain link waits on the id of its membership
 * op, and an id no row has would fail the link as PARENT_MISSING.
 */
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

let f: LocalDbFixture;
beforeEach(async () => {
  f = await makeLocalDb();
});
afterEach(async () => {
  await f.close();
});

it("returns the queued row's id when the insert is ignored", async () => {
  const outbox = new OutboxRepository(f.db as never, "me");
  const op = { op: "participant.add", idempotency_key: "g1:add:t", payload: { a: 1 } };
  const first = await f.db.runInTransaction(tx => outbox.enqueue(tx, op));
  const again = await f.db.runInTransaction(tx => outbox.enqueue(tx, op));
  expect(again.outbox_id).toBe(first.outbox_id);
  const ids = f.raw.prepare(`SELECT outbox_id FROM outbox`).all() as { outbox_id: string }[];
  expect(ids.map(r => r.outbox_id)).toEqual([first.outbox_id]);
});
