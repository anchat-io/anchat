/**
 * "Is a change of this account's own roster still on its way?" —
 * on real SQLite, through the production repository.
 *
 * Maintenance builds no link beside one in flight: a link built on a head
 * about to move loses, and two renewals queued at once once made a device's
 * own landed renewal read as someone else's. So the answer
 * must be "yes" for exactly the rows that will still be sent, and "no" for the
 * ones that never will — or a refused row would block renewal for good.
 */
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { makeTestDb } from "../helpers/sqlite";

const USER = "11111111-1111-4111-8111-111111111111";

async function withRow(op: string, status: string, terminal: number, userId = USER) {
  const db = makeTestDb();
  const outbox = new OutboxRepository(db, userId);
  await outbox.enqueue(db.tx() as never, {
    op,
    idempotency_key: `${op}:1`,
    payload: { roster_version: 2 },
  });
  db.raw.prepare(`UPDATE outbox SET status = ?, terminal = ?`).run(status, terminal);
  return new OutboxRepository(db, USER).rosterOpInFlight(USER, db.tx() as never);
}

describe("OutboxRepository.rosterOpInFlight", () => {
  it.each([
    ["roster.publish", "PENDING", 0],
    ["device.revoke", "INFLIGHT", 0],
    ["device.approve", "FAILED", 0],
  ])(
    "is in flight for %s %s (terminal %i): it will still be sent",
    async (op, status, terminal) => {
      expect(await withRow(op, status, terminal)).toBe(true);
    },
  );

  it.each([
    ["roster.publish", "SYNCED", 0],
    ["roster.publish", "FAILED", 1],
  ])("is not for %s %s (terminal %i): it never will be", async (op, status, terminal) => {
    // MUTATION: counting a terminal failure blocks every renewal after one refusal.
    expect(await withRow(op, status, terminal)).toBe(false);
  });

  it("asks about roster ops only, and this account's only", async () => {
    expect(await withRow("message.create", "PENDING", 0)).toBe(false);
    expect(await withRow("roster.publish", "PENDING", 0, "someone-else")).toBe(false);
  });
});
