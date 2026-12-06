/**
 * Ticket 3290 on the records: a person's block is the account's
 * own `block` record, so "an unblock this account still carries" is the put of
 * that record, saying not-blocked, that has not landed — never a
 * `block.user-remove` row (the op left with its server function).
 *
 * A call to someone this device just unblocked waits for it, as it waited for
 * the old op (`P2PCallHandler`, `CallUnblockPendingError`).
 */
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const ME = "me";
let db: TestDb;
let outbox: OutboxRepository;

beforeEach(() => {
  db = makeTestDb();
  outbox = new OutboxRepository(db as never, ME);
});
afterEach(() => db.close());

async function holdBlockRecord(peer: string, recordId: string, body: unknown, deleted = 0) {
  await db.execute(
    `INSERT INTO account_records_local (record_id, kind, key, epoch, version, set_at, body, deleted)
     VALUES (?, 'block', ?, 1, 1, 1, ?, ?)`,
    [recordId, peer, JSON.stringify(body), deleted],
  );
}

async function queuePut(recordId: string): Promise<string> {
  const { outbox_id } = await db.runInTransaction(tx =>
    outbox.enqueue(tx as never, {
      op: "account-record.put",
      idempotency_key: `${ME}:record:${recordId}:1`,
      payload: { record_id: recordId },
    }),
  );
  return outbox_id;
}

describe("an unblock in flight, from the block record", () => {
  it("is the not-blocked record's put that has not landed", async () => {
    await holdBlockRecord("bob", "r-bob", { blocked: false });
    const id = await queuePut("r-bob");
    // MUTATION: still reading `block.user-remove` rows — nothing is ever in flight.
    expect(await outbox.unblockInFlightFor("bob")).toBe("sending");
    await outbox.markSynced(id);
    expect(await outbox.unblockInFlightFor("bob")).toBeNull();
  });

  it("is parked when the put ran out of attempts, and not one refused for good", async () => {
    await holdBlockRecord("bob", "r-bob", { blocked: false });
    const id = await queuePut("r-bob");
    await outbox.markParked(id, "exhausted");
    expect(await outbox.unblockInFlightFor("bob")).toBe("parked");
    await db.execute(`UPDATE outbox SET terminal = 1 WHERE outbox_id = ?`, [id]);
    expect(await outbox.unblockInFlightFor("bob")).toBeNull();
  });

  it("is not a BLOCK on its way, nor another person's unblock", async () => {
    await holdBlockRecord("bob", "r-bob", { blocked: true });
    await holdBlockRecord("carol", "r-carol", { blocked: false });
    await queuePut("r-bob");
    await queuePut("r-carol");
    // MUTATION: the body's `blocked` not read — a block being sent reads as an unblock.
    expect(await outbox.unblockInFlightFor("bob")).toBeNull();
    // MUTATION: the record's key not matched — every unblock holds every call.
    expect(await outbox.unblockInFlightFor("carol")).toBe("sending");
    expect(await outbox.unblockInFlightFor("dave")).toBeNull();
  });
});
