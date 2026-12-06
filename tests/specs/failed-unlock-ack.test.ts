/**
 * The wrong-recovery-words warning is told from one the owner has seen by its
 * seq on the account topic, and the owner's dismissal is an account event
 * (migration 0166), on REAL SQLite with the real migrations,
 * the real apply handlers and the real outbox.
 *
 * The failure it closes: a phone approved after the owner
 * dismissed the warning on another phone read the topic from seq 0, met the old
 * `recovery.unlock_failed` and warned again — "a new attempt" and "an old
 * attempt the owner has seen" were the same row.
 *
 * MUTATIONS (each makes a case below fail):
 *   - `<=` → `<` in `unacknowledgedFailure`: the failure the owner just
 *     acknowledged shows again ("replaying the failure then its acknowledgement").
 *   - the MAX in `recordAcknowledgedThrough` replaced by a plain assignment: an
 *     older acknowledgement arriving late lowers the mark ("two acknowledgements
 *     merge by max, in either order").
 *   - the `WHERE` of `recordFailedUnlocks` dropped: a failure replayed out of
 *     order moves the newest attempt back.
 *   - the outbox enqueue taken out of the dismissal's transaction: "a dismissal
 *     that cannot queue its job leaves nothing acknowledged".
 */
import { registerDeviceAdmissionApplyHandlers } from "@/infrastructure/sync/applyHandlers/deviceAdmission";
import type { ApplyHandler, SyncEngine } from "@/infrastructure/sync/SyncEngine";
import {
  AccountRecoveryStateRepository,
  unacknowledgedFailure,
} from "@/data/repositories/AccountRecoveryStateRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { dismissFailedUnlocks } from "@/core/use-cases/deviceAdmission/dismissFailedUnlocks";
import { ORDERED_OPS } from "@/infrastructure/sync/outboxOrder";
import { failedUnlockMessage } from "@/features/deviceAdmission/failedUnlockText";
import { makeTestDb, type TestDb, type TestTx } from "../helpers/sqlite";

const USER = "11111111-1111-4111-8111-111111111111";
const RECOVERY_TOPIC = `account_recovery_changed:${USER}`;
const T0 = Date.parse("2026-11-01T09:30:00.000Z");

let db: TestDb;
let repo: AccountRecoveryStateRepository;
let outbox: OutboxRepository;
let handlers: Map<string, ApplyHandler>;

beforeEach(() => {
  db = makeTestDb();
  repo = new AccountRecoveryStateRepository(db);
  outbox = new OutboxRepository(db as never, USER);
  handlers = new Map();
  registerDeviceAdmissionApplyHandlers(
    {
      registerHandler: (type: string, h: ApplyHandler) => handlers.set(type, h),
    } as unknown as SyncEngine,
    {
      selfUserId: () => USER,
      joinRequests: {} as never,
      recoveryState: repo,
    },
  );
});
afterEach(() => db.close());

/** An event of the account topic as the sync engine hands it to its handler. */
async function apply(
  type: string,
  seq: number,
  data: Record<string, unknown>,
  atMs = T0 + seq * 1000,
): Promise<void> {
  const h = handlers.get(type);
  if (!h) throw new Error(`no handler for ${type}`);
  await db.runInTransaction(tx => h(data, tx as never, { seq, server_timestamp: atMs } as never));
}
const failed = (seq: number, failures: number) =>
  apply("recovery.unlock_failed", seq, { failures });
const acknowledged = (seq: number, through: number) =>
  apply("recovery.unlock_acknowledged", seq, { through_seq: through });
const warning = async () => unacknowledgedFailure(await repo.find(USER));

const deps = () => ({ db, accountRecoveryState: repo, outbox });

describe("a device that reads the account topic from seq 0", () => {
  it("applies the failure and then its acknowledgement, and warns of nothing", async () => {
    await failed(3, 1);
    expect(await warning()).not.toBeNull();

    await acknowledged(5, 3);

    expect(await warning()).toBeNull();
  });

  it("warns of a failure numbered after the acknowledgement, with its count and its time", async () => {
    await failed(3, 1);
    await acknowledged(5, 3);

    await failed(8, 4);

    expect(await warning()).toEqual({ count: 4, at: new Date(T0 + 8000).toISOString() });
  });

  it("the failure the acknowledgement names is acknowledged, the next seq is not", async () => {
    await failed(4, 1);
    await acknowledged(5, 3);
    expect(await warning()).not.toBeNull();

    await acknowledged(6, 4);
    expect(await warning()).toBeNull();
  });

  it("does not warn when the acknowledgement is the only thing left of the failure", async () => {
    // The 7-day log ring dropped the failure, not the acknowledgement. A later
    // failure still shows; an older one replayed cannot.
    await acknowledged(9, 6);
    expect(await warning()).toBeNull();

    await failed(5, 2);
    expect(await warning()).toBeNull();

    await failed(10, 3);
    expect(await warning()).toMatchObject({ count: 3 });
  });

  it("keeps an acknowledgement and a warning on one row without losing either", async () => {
    await failed(3, 1);
    await acknowledged(4, 3);
    await failed(7, 2);
    expect(await repo.find(USER)).toMatchObject({
      failed_unlock_seq: 7,
      failed_unlock_acked_seq: 3,
      failed_unlocks: 2,
    });
  });
});

describe("the high-water marks", () => {
  it.each([
    ["an older acknowledgement after a newer one", [7, 3]],
    ["a newer one after an older one", [3, 7]],
    ["the same one twice", [7, 7]],
  ])("two acknowledgements merge by max: %s", async (_name, order) => {
    for (const [i, through] of order.entries()) await acknowledged(20 + i, through);
    expect((await repo.find(USER))?.failed_unlock_acked_seq).toBe(7);
  });

  it("a failure replayed out of order does not move the newest attempt back", async () => {
    await failed(8, 4);
    await failed(3, 1);
    expect(await repo.find(USER)).toMatchObject({
      failed_unlock_seq: 8,
      failed_unlocks: 4,
      failed_unlock_at: new Date(T0 + 8000).toISOString(),
    });
  });

  it("the same failure applied twice (live, then replayed) is one failure", async () => {
    await failed(8, 4);
    await failed(8, 4);
    expect(await repo.find(USER)).toMatchObject({ failed_unlock_seq: 8, failed_unlocks: 4 });
  });

  it("an unknown count stays NULL beside a seq, and an unacknowledged mark is NULL, not 0", async () => {
    await apply("recovery.unlock_failed", 2, { failures: null });
    expect(await repo.find(USER)).toMatchObject({
      failed_unlocks: null,
      failed_unlock_seq: 2,
      failed_unlock_acked_seq: null,
    });
    expect(await warning()).toEqual({ count: null, at: new Date(T0 + 2000).toISOString() });
  });
});

describe("dismissing the warning", () => {
  it("acknowledges every failure this device has heard of and queues the account's acknowledgement, in one transaction", async () => {
    await failed(3, 1);
    await failed(8, 4);

    const through = await dismissFailedUnlocks({ userId: USER }, deps());

    expect(through).toBe(8);
    expect((await repo.find(USER))?.failed_unlock_acked_seq).toBe(8);
    expect(await warning()).toBeNull();
    const rows = await db.getAll<{ op: string; idempotency_key: string; payload: string }>(
      `SELECT op, idempotency_key, payload FROM outbox`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].op).toBe("recovery.unlock-ack");
    expect(rows[0].idempotency_key).toBe(`${USER}:recovery-unlock-ack:8`);
    expect(JSON.parse(rows[0].payload)).toEqual({ through_seq: 8 });
    expect(db.emitted.map(e => e.topic)).toContain(RECOVERY_TOPIC);
  });

  it("a dismissal that cannot queue its job leaves nothing acknowledged", async () => {
    await failed(3, 1);
    const broken = {
      enqueue: async (_tx: TestTx) => {
        throw new Error("outbox is gone");
      },
    };

    await expect(
      dismissFailedUnlocks({ userId: USER }, { ...deps(), outbox: broken as never }),
    ).rejects.toThrow("outbox is gone");

    expect((await repo.find(USER))?.failed_unlock_acked_seq).toBeNull();
    expect(await warning()).not.toBeNull();
  });

  it("is not an ordered write: it is a max-merge, so one that lands late changes nothing", () => {
    // outboxOrder.ts orders writes whose LAST applied value wins. This one's
    // value is the highest seq ever sent, in any order (see "the high-water
    // marks"), so no key holds one behind another and the router runs it async.
    expect(ORDERED_OPS.has("recovery.unlock-ack")).toBe(false);
  });

  it("a second tap queues no second job", async () => {
    await failed(3, 1);
    await dismissFailedUnlocks({ userId: USER }, deps());
    await dismissFailedUnlocks({ userId: USER }, deps());
    expect(await db.getAll(`SELECT 1 FROM outbox`)).toHaveLength(1);
  });

  it("a failure after the dismissal warns again, and its dismissal is a new job", async () => {
    await failed(3, 1);
    await dismissFailedUnlocks({ userId: USER }, deps());

    await failed(9, 2);
    expect(await warning()).toMatchObject({ count: 2 });

    await dismissFailedUnlocks({ userId: USER }, deps());
    expect(await warning()).toBeNull();
    const keys = (
      await db.getAll<{ idempotency_key: string }>(
        `SELECT idempotency_key FROM outbox ORDER BY enqueued_at, idempotency_key`,
      )
    ).map(r => r.idempotency_key);
    expect(keys.sort()).toEqual([`${USER}:recovery-unlock-ack:3`, `${USER}:recovery-unlock-ack:9`]);
  });

  it("says so when this device has heard of no failed attempt, and writes nothing", async () => {
    await expect(dismissFailedUnlocks({ userId: USER }, deps())).rejects.toThrow(
      "no failed unlock attempt",
    );
    expect(await db.getAll(`SELECT 1 FROM outbox`)).toHaveLength(0);
    expect(await repo.find(USER)).toBeNull();
  });

  it("the owner's dismissal on another device, applied here, silences this device too", async () => {
    await failed(3, 1);
    expect(await warning()).not.toBeNull();

    // This device never dismissed: the account event arrives from the topic.
    await acknowledged(4, 3);

    expect(await warning()).toBeNull();
    expect(await db.getAll(`SELECT 1 FROM outbox`)).toHaveLength(0);
  });
});

describe("the warning's words", () => {
  it("names the count and the moment of the newest attempt, in the reader's own time", () => {
    const at = "2026-11-01T09:30:00.000Z";
    const text = failedUnlockMessage({ count: 2, at });
    expect(text).toContain("2 times");
    expect(text).toContain("The latest was");
    expect(text).toContain(
      new Date(at).toLocaleString(undefined, {
        weekday: "short",
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      }),
    );
  });

  it("says one attempt as one, and an unknown count without one", () => {
    expect(failedUnlockMessage({ count: 1, at: "2026-11-01T09:30:00.000Z" })).toContain("1 time.");
    const unknown = failedUnlockMessage({ count: null, at: "2026-11-01T09:30:00.000Z" });
    expect(unknown).toContain("with the wrong words.");
    expect(unknown).not.toContain("null");
  });

  it("leaves out a time it does not have, instead of drawing Invalid Date", () => {
    expect(failedUnlockMessage({ count: 3, at: null })).toBe(
      "Someone tried to open your recovery words 3 times.",
    );
    expect(failedUnlockMessage({ count: 3, at: "not a time" })).not.toContain("Invalid");
  });
});
