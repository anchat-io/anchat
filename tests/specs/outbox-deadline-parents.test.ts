/**
 * A row with parents (`parent_ids`) and a deadline: it goes
 * when every parent has settled — landed, or refused for good — or when its
 * deadline passes, whichever first. `account.vanish` waits for the
 * `account.vanishing` deposits to the contacts, and never more than 120 s.
 *
 * The REAL repository over SQLite: the selector, the ops selector and the
 * drain's count read one statement of the rule.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { DepositJobRepository } from "@/data/repositories/DepositJobRepository";

let f: LocalDbFixture;
let outbox: OutboxRepository;
let jobs: DepositJobRepository;
beforeEach(async () => {
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, "me");
  jobs = new DepositJobRepository(f.db as never);
});
afterEach(async () => {
  await f.close();
});
beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
});

async function queue(op: string, key: string, parents?: string[], deadlineMs?: number) {
  const { outbox_id } = await f.db.runInTransaction(tx =>
    outbox.enqueue(tx, {
      op,
      idempotency_key: key,
      payload: { type: "account.vanishing", peer_user_id: key },
      ...(parents ? { parent_ids: parents } : {}),
      ...(deadlineMs !== undefined
        ? { parent_deadline_at: new Date(Date.now() + deadlineMs).toISOString() }
        : {}),
    }),
  );
  return outbox_id;
}
const due = async () => (await outbox.peekDue(50)).map(r => r.idempotency_key).sort();
const dueOfVanish = async () =>
  (await outbox.peekDueOfOps(["account.vanish"], 50)).map(r => r.idempotency_key);

describe("parents and a deadline", () => {
  it("waits while a parent is unsettled, and goes when every parent has", async () => {
    const a = await queue("dm.control", "a");
    const b = await queue("dm.control", "b");
    await queue("account.vanish", "vanish", [a, b], 120_000);
    // MUTATION: the rule left out of the selector — the vanish goes before the
    // contacts were told, and the deposits through its revoked doors are refused.
    expect(await due()).toEqual(["a", "b"]);
    expect(await dueOfVanish()).toEqual([]);
    expect(await outbox.countDueOrInflight()).toBe(2);
    await outbox.markSynced(a);
    expect(await due()).toEqual(["b"]);
    await outbox.markSynced(b);
    expect(await due()).toEqual(["vanish"]);
  });

  it("a parent refused for good does not hold it; one parked until the boot does", async () => {
    const a = await queue("dm.control", "a");
    const b = await queue("dm.control", "b");
    await queue("account.vanish", "vanish", [a, b], 120_000);
    await outbox.markFailed(a, "DOOR_CLOSED");
    await outbox.markParked(b, "MAX_ATTEMPTS_EXCEEDED");
    // MUTATION: terminal not read — a parked parent releases the child early.
    expect(await due()).toEqual([]);
    await outbox.markFailed(b, "DOOR_CLOSED");
    expect(await due()).toEqual(["vanish"]);
  });

  it("goes at its deadline, whatever its parents", async () => {
    const a = await queue("dm.control", "a");
    await queue("account.vanish", "vanish", [a], -1);
    // MUTATION: the deadline not read — a contact whose door never answers keeps
    // the account from leaving.
    expect(await due()).toEqual(["a", "vanish"]);
    expect(await dueOfVanish()).toEqual(["vanish"]);
    expect(await outbox.countDueOrInflight()).toBe(2);
  });

  it("a deadline with no parents is refused at the enqueue", async () => {
    await expect(
      f.db.runInTransaction(tx =>
        outbox.enqueue(tx, {
          op: "account.vanish",
          idempotency_key: "v",
          payload: {},
          parent_deadline_at: new Date().toISOString(),
        }),
      ),
    ).rejects.toThrow(/no parents/);
  });
});

/**
 * A duress vanish took about 3 minutes. One contact had no door
 * yet (`delivery.awaits_handover`), its `account.vanishing` copy could not go, and
 * the vanish waited its whole 120 s for it. A parent with nothing to do but wait
 * for a door holds nothing: the account it ends can never deliver it once ended.
 * A parent still sealing or sending still holds it, to the deadline.
 */
describe("a parent that only waits for a door does not hold the vanish", () => {
  // One copy of `outboxId` to the peer's one device, in the state the scheduler left it.
  async function jobOf(outboxId: string, jobId: string) {
    await f.db.runInTransaction(tx =>
      jobs.insertPlanned(tx, [
        {
          jobId,
          outboxId,
          recipientUserId: "peer",
          recipientDevice: "dev",
          mailboxId: "mb",
          ownCopy: false,
          notBeforeMs: 0,
        },
      ]),
    );
    return jobId;
  }

  it("goes at once when its only unsettled parent waits for a door", async () => {
    const told = await queue("dm.control", "told");
    const doorless = await queue("dm.control", "doorless");
    await queue("account.vanish", "vanish", [told, doorless], 120_000);
    await outbox.markSynced(told);
    // The scheduler: no door for the peer, so the copy waits and the row goes back to PENDING.
    const job = await jobOf(doorless, "j1");
    await jobs.markAwaitingDoor(job, Date.now());
    await outbox.resetToPending(doorless, "AWAITING_DOOR");
    // MUTATION (verified): the door-wait term removed from AWAITS_DEADLINE_PARENTS — the
    // vanish is not due ([]) and the duress vanish waits its whole 120 s.
    expect(await dueOfVanish()).toEqual(["vanish"]);
    expect(await due()).toEqual(["vanish"]);
    expect(await outbox.countDueOrInflight()).toBe(1);
  });

  it("is held again when the door arrives and the copy is to be sealed", async () => {
    const doorless = await queue("dm.control", "doorless");
    await queue("account.vanish", "vanish", [doorless], 120_000);
    const job = await jobOf(doorless, "j1");
    await jobs.markAwaitingDoor(job, Date.now());
    await outbox.resetToPending(doorless, "AWAITING_DOOR");
    expect(await dueOfVanish()).toEqual(["vanish"]);
    // A hand-over: the copy goes back to PLANNED, to be sealed now.
    await jobs.wakeAwaiting("peer");
    expect(await dueOfVanish()).toEqual([]);
  });

  it("a parent still sealing or in flight holds it until the deadline", async () => {
    const sealing = await queue("dm.control", "sealing");
    await queue("account.vanish", "vanish", [sealing], 120_000);
    // A copy planned (to be sealed) beside one waiting for a door: not only a door-wait.
    await jobOf(sealing, "j-planned");
    const waiting = await jobOf(sealing, "j-door");
    await jobs.markAwaitingDoor(waiting, Date.now());
    // MUTATION (verified): the PLANNED/SEALED exclusion dropped from WAITS_ONLY_FOR_DOOR —
    // the vanish goes before a contact with a door was told.
    expect(await dueOfVanish()).toEqual([]);

    // In flight: claimed by the scheduler, its jobs all waiting for a door, not yet handed back.
    const inflight = await queue("dm.control", "inflight");
    await queue("account.vanish", "vanish2", [inflight], 120_000);
    const j = await jobOf(inflight, "j-inflight");
    await jobs.markAwaitingDoor(j, Date.now());
    expect((await outbox.claimForStart(inflight)).kind).toBe("claimed");
    // MUTATION (verified): the `status = 'PENDING'` term dropped — an INFLIGHT parent
    // releases the vanish while its run may still seal and send.
    expect(await dueOfVanish()).toEqual([]);
  });

  it("the deadline still bounds a parent that is slow for other reasons", async () => {
    const sealing = await queue("dm.control", "sealing");
    await queue("account.vanish", "vanish", [sealing], -1);
    await jobOf(sealing, "j-planned");
    expect(await dueOfVanish()).toEqual(["vanish"]);
  });
});
