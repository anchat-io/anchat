/**
 * An account record never seals past its bound by design, and one that still does fails once, by
 * name (`account-record.put` of the door pool, "record-too-large ... 36928
 * base64 characters, past 32768", retried for ever).
 *
 * Cause: a pool refill triggered by the OLDEST door's age kept every younger door and added a
 * batch of 32 on top, so after a few days of hand-overs the record held two or three batches.
 * Rule: a refill happens only below the low-water mark of USABLE doors (enough life left to be
 * handed), never keeps more than leaves room for the batch, and a record already over the bound
 * is trimmed. Rule for the outbox: a put that seals too large is terminal, said once.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { AccountRecordError } from "@/data/crypto/v2/accountRecord";
import { POOL_MAX_DOORS, POOL_PENDING_CAP } from "@/infrastructure/delivery/doorKeeper";
import { makeParty, type Party } from "../helpers/w1Party";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  serializeError: (e: unknown) => String(e),
}));

const DAY = 24 * 3600 * 1000;
const poolOf = (A: Party) =>
  A.records.puts.filter(p => p.kind === "door-pool").at(-1)!.body as {
    doors: Array<{ door_id: string; expires_min: number }>;
  };

describe("the pool record stays under its bound", () => {
  it("a refill triggered by the oldest door's age adds no batch while enough usable doors remain", async () => {
    const A = makeParty("alice");
    await A.doors.ensurePool(); // 32 doors, 7 days
    A.clock.now += 2 * DAY;
    await A.db.runInTransaction(tx => A.doors.takeFromPool(tx as never, 25)); // 7 left
    expect(await A.doors.ensurePool()).toBe("minted"); // 7 + 32
    A.clock.now += 1.5 * DAY; // the 7 old doors now have < 4 days, the 32 have 5.5
    // MUTATION: count every unexpired door, not the usable ones, in `ensurePool` → "minted",
    // 32 + 32 = 64 doors (the growth seen on phones).
    expect(await A.doors.ensurePool()).toBe("full");
    expect(poolOf(A).doors.length).toBeLessThanOrEqual(POOL_MAX_DOORS);
  });

  it("holds the bound through a month of hand-overs and refills, every put", async () => {
    const A = makeParty("alice");
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let step = 0; step < 120; step++) {
      A.clock.now += 6 * 3600 * 1000;
      const free = A.records.puts.some(p => p.kind === "door-pool") ? poolOf(A).doors.length : 0;
      const take = Math.min(free, Math.floor(rnd() * 14));
      if (take > 0) await A.db.runInTransaction(tx => A.doors.takeFromPool(tx as never, take));
      await A.doors.ensurePool({ pending: Math.floor(rnd() * 20) });
      // MUTATION: `POOL_MAX_DOORS` raised or the trigger counted unusable doors → some put holds more.
      for (const p of A.records.puts.filter(p => p.kind === "door-pool")) {
        expect((p.body as { doors: unknown[] }).doors.length).toBeLessThanOrEqual(POOL_MAX_DOORS);
      }
    }
    expect(POOL_MAX_DOORS).toBe(POOL_PENDING_CAP - 1 + 32);
  });

  it("trims a record that already holds more, keeping the longest-lived", async () => {
    const A = makeParty("alice");
    const nowMin = Math.floor(A.clock.now / 60_000);
    const doors = Array.from({ length: 86 }, (_, i) => ({
      door_id: i.toString(16).padStart(32, "0"),
      token: `tok-${i}`,
      kind: "contact" as const,
      expires_min: nowMin + 6 * 24 * 60 + i,
    }));
    await A.db.runInTransaction(tx =>
      A.records.put("door-pool", A.deviceId, { doors, qr: [] }, tx as never),
    );
    // MUTATION: the trim removed from the "full" path → the oversize record stays as it is.
    expect(await A.doors.ensurePool()).toBe("full");
    const after = poolOf(A);
    expect(after.doors).toHaveLength(POOL_MAX_DOORS);
    // MUTATION: the trim keeps the first doors instead of the longest-lived.
    expect(Math.min(...after.doors.map(d => d.expires_min))).toBe(
      nowMin + 6 * 24 * 60 + (86 - POOL_MAX_DOORS),
    );
  });
});

describe("a put that seals too large is closed once, by name", () => {
  let f: LocalDbFixture;
  let flusher: OutboxFlusher | null = null;
  beforeEach(async () => {
    f = await makeLocalDb();
  });
  afterEach(async () => {
    await flusher?.stop();
    flusher = null;
    await f.close();
  });
  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

  async function run(error: Error) {
    const outbox = new OutboxRepository(f.db as never, "me");
    const { outbox_id } = await f.db.runInTransaction(tx =>
      outbox.enqueue(tx, {
        op: "account-record.put",
        idempotency_key: "k1",
        payload: { record_id: "a".repeat(32) },
      }),
    );
    const { deps, emitted } = makeDeps(makeOutbox([]), async () => ({}));
    let sends = 0;
    flusher = OutboxFlusher.create(
      {
        ...deps,
        outbox,
        db: f.db,
        messageRepo: new MessageRepository(f.db as never),
        accountRecords: {
          send: async () => {
            sends++;
            throw error;
          },
        },
      } as never,
      { maxAttempts: 8, kickDebounceMs: 1 },
    );
    const read = () =>
      f.raw
        .prepare(`SELECT status, attempts, terminal, failed_reason FROM outbox WHERE outbox_id = ?`)
        .get(outbox_id) as {
        status: string;
        attempts: number;
        terminal: number;
        failed_reason: string;
      };
    await flusher.start();
    // Waited for the try's end, never for the send: the row is closed (then said) or backed off
    // after it. Whichever end the code picks, the assertions read it whole.
    const ended = () => {
      const r = read();
      return (
        (r.status === "FAILED" && emitted.some(e => e.topic === "outbox_op_failed")) ||
        (r.status === "PENDING" && r.attempts > 0)
      );
    };
    const deadline = Date.now() + 3_000;
    while (!ended() && Date.now() < deadline) await sleep(5);
    // A beat for a second try that must not come to show.
    await sleep(50);
    return { row: read(), sends, emitted };
  }

  it("is FAILED and terminal on the first try, and said as RECORD_TOO_LARGE", async () => {
    const { row, sends, emitted } = await run(
      new AccountRecordError("record-too-large", "a door-pool record seals to 36928 characters"),
    );
    // MUTATION: the branch removed → the row backs off and is tried again (terminal 0).
    expect(row.status).toBe("FAILED");
    expect(row.terminal).toBe(1);
    expect(row.failed_reason).toMatch(/^RECORD_TOO_LARGE/);
    expect(sends).toBe(1);
    const failed = emitted.filter(e => e.topic === "outbox_op_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0].payload).toMatchObject({ code: "RECORD_TOO_LARGE", op: "account-record.put" });
  });

  it("another record error is not closed by this rule", async () => {
    const { row } = await run(new AccountRecordError("record-malformed", "x"));
    // MUTATION: the branch matches every AccountRecordError → terminal here too.
    expect(row.terminal).toBe(0);
  });
});
