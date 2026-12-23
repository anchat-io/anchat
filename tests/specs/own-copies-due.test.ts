/**
 * Which of this account's own copies, apart from their rows, may be stepped now
 * (`DepositJobRepository.ownCopiesDue`, `OWN_COPY_APART`), on the real outbox and job tables.
 *
 * What this pins:
 *   - only the own copies of a pairwise act that has a recipient's copy are the runner's: a group
 *     row's own copies and a row with no recipient's copy stay their row's;
 *   - a copy for own device D waits while an older act it depends on (the same order key, or its
 *     parent) has an own copy for D still open, or a placeholder not yet read into devices;
 *   - a copy for another own device does not wait; acts with no key and no parent do not wait
 *     for each other; a placeholder never waits;
 *   - the copies come in the order the acts were made;
 *   - the next due time is judged by the same rule: a copy held behind an older one is never
 *     "due now".
 *
 * MUTATIONS (each fails the named case):
 *   - the order rule dropped                → "an older act of the same key holds the newer one's copy for that device"
 *   - whole-device blocking (no device match) → "…, not its copy for another device"
 *   - the parent not asked                  → "a child's copy waits for its parent's to the same device"
 *   - the next due time read without the rule → "the next due time leaves out a copy held behind an older one"
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { DepositJobRepository, OWN_COPIES_DUE_SQL } from "@/data/repositories/DepositJobRepository";
import {
  OutboxRepository,
  eraseSettledBodiesOfMessage,
} from "@/data/repositories/OutboxRepository";
import { OWN_COPIES_ENDED } from "@/data/repositories/DepositJobRepository";
import { keepSendCapsule, sendCapsuleOf } from "@/shared/sendCapsules";

const ME = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const MAX = 3;

let f: LocalDbFixture;
let outbox: OutboxRepository;
let jobs: DepositJobRepository;
let n = 0;

beforeEach(async () => {
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, ME);
  jobs = new DepositJobRepository(f.db as never);
  n = 0;
});
afterEach(async () => {
  await f.close();
});
beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
});

/** An act queued and planned, with its jobs: a recipient's copy unless `peer` is false. */
async function act(
  op: string,
  payload: Record<string, unknown>,
  own: Array<{ device: string; state?: string }>,
  opts: { type?: string; parent?: string; peer?: boolean } = {},
): Promise<{ outboxId: string; own: string[] }> {
  n += 1;
  const { outbox_id } = await f.db.runInTransaction(tx =>
    outbox.enqueue(tx, {
      op,
      // A DM's send is keyed by its message's id (`pendingCreateJobOf`); anything else, uniquely.
      idempotency_key: op === "dm.send" ? String(payload.message_id) : `k${n}`,
      payload: {
        ...payload,
        planned: {
          type: opts.type ?? "reaction.set",
          event_id: `e${n}`,
          conversation_id: "c1",
          body_sealed: `sealed-${n}`,
          peers: [BOB],
          own_copy: true,
          to_device: null,
        },
      },
      conversation_id: "c1",
      ...(opts.parent ? { parent_outbox_id: opts.parent } : {}),
    }),
  );
  const ids = own.map((_, i) => `own-${n}-${i}`);
  await f.db.runInTransaction(tx =>
    jobs.insertPlanned(tx, [
      ...(opts.peer === false
        ? []
        : [
            {
              jobId: `peer-${n}`,
              outboxId: outbox_id,
              recipientUserId: BOB,
              recipientDevice: "bob-1",
              mailboxId: "m",
              ownCopy: false,
              notBeforeMs: 0,
            },
          ]),
      ...own.map((o, i) => ({
        jobId: ids[i],
        outboxId: outbox_id,
        recipientUserId: ME,
        recipientDevice: o.device,
        mailboxId: "m",
        ownCopy: true,
        notBeforeMs: 0,
      })),
    ]),
  );
  for (const [i, o] of own.entries()) {
    if (!o.state) continue;
    f.raw
      .prepare(
        `UPDATE deposit_jobs SET state = ?, awaiting_since_ms = CASE WHEN ? = 'AWAITING_DOOR' THEN 1 END
          WHERE job_id = ?`,
      )
      .run(o.state, o.state, ids[i]);
  }
  return { outboxId: outbox_id, own: ids };
}

const react = (message: string) => ({ message_id: message, conversation_id: "c1" });
const react_ = react;
const due = async () => (await jobs.ownCopiesDue(ME, Date.now(), MAX)).map(j => j.job_id);

describe("the own copies the runner may step now", () => {
  it("an older act of the same key holds the newer one's copy for that device, not its copy for another device", async () => {
    const on = await act("dm.react", react("m1"), [{ device: "D" }]);
    const off = await act("dm.react", react("m1"), [{ device: "D" }, { device: "D2" }]);
    expect(await due()).toEqual([on.own[0], off.own[1]]);
    // The older one's copy to D answered: the newer one's goes.
    f.raw.prepare(`UPDATE deposit_jobs SET state = 'DEPOSITED' WHERE job_id = ?`).run(on.own[0]);
    expect(await due()).toEqual([off.own[0], off.own[1]]);
  });

  it("an older copy waiting for an own door, or an older placeholder, holds the newer copy to that device", async () => {
    const waiting = await act("dm.react", react("m1"), [{ device: "D", state: "AWAITING_DOOR" }]);
    const newer = await act("dm.react", react("m1"), [{ device: "D" }]);
    expect(await due()).toEqual([]);
    f.raw.prepare(`DELETE FROM deposit_jobs WHERE job_id = ?`).run(waiting.own[0]);
    // An older placeholder may be for D: the newer copy waits for its read.
    const placeholder = await act("dm.react", react("m2"), [{ device: "" }]);
    const behind = await act("dm.react", react("m2"), [{ device: "D" }, { device: "" }]);
    // A placeholder never waits: reading the own list delivers nothing.
    expect(await due()).toEqual([newer.own[0], placeholder.own[0], behind.own[1]]);
  });

  it("a child's copy waits for its parent's to the same device", async () => {
    const message = await act("dm.send", { message_id: "m1" }, [{ device: "D" }], {
      type: "message.new",
    });
    const edit = await act("dm.edit", { message_id: "m9" }, [{ device: "D" }], {
      type: "message.edited",
      parent: message.outboxId,
    });
    expect(await due()).toEqual([message.own[0]]);
    f.raw
      .prepare(`UPDATE deposit_jobs SET state = 'DEPOSITED' WHERE job_id = ?`)
      .run(message.own[0]);
    expect(await due()).toEqual([edit.own[0]]);
  });

  it("two acts with no key and no parent do not wait for each other; each device gets its earliest", async () => {
    const a = await act("dm.send", { message_id: "m1" }, [{ device: "D" }], {
      type: "message.new",
    });
    const b = await act("dm.send", { message_id: "m2" }, [{ device: "D" }, { device: "D2" }], {
      type: "message.new",
    });
    // D's earliest, and D2's (b's copy to D2 passes nothing it depends on).
    // MUTATION (every due copy answered): b's copy to D comes back with a's.
    expect(await due()).toEqual([a.own[0], b.own[1]]);
    // a's copy held back (backoff): b's copy to D is not behind it, and goes.
    f.raw
      .prepare(`UPDATE deposit_jobs SET next_attempt_ms = ? WHERE job_id = ?`)
      .run(Date.now() + 60_000, a.own[0]);
    expect(await due()).toEqual([b.own[0], b.own[1]]);
  });

  it("an edit, a delete, a pin and a reaction of a message wait for the message's own copy to that device, its send SYNCED and unlinked", async () => {
    const send = await act("dm.send", { message_id: "m1" }, [{ device: "D" }], {
      type: "message.new",
    });
    // The send is SYNCED at its recipient's copy: a later act on the message has no parent.
    f.raw.prepare(`UPDATE outbox SET status = 'SYNCED' WHERE outbox_id = ?`).run(send.outboxId);
    // Its own copy to D is in its backoff (or out of attempts, or waits for the unlock).
    const backoffEnds = Date.now() + 60_000;
    f.raw
      .prepare(`UPDATE deposit_jobs SET next_attempt_ms = ? WHERE job_id = ?`)
      .run(backoffEnds, send.own[0]);
    const edit = await act("dm.edit", { message_id: "m1" }, [{ device: "D" }, { device: "D2" }], {
      type: "message.edited",
    });
    const del = await act("dm.delete", { message_ids: ["m0", "m1"] }, [{ device: "D" }], {
      type: "message.deleted",
    });
    const react = await act("dm.react", react_("m1"), [{ device: "D" }], { type: "reaction.set" });
    const pin = await act("dm.pin", { message_id: "m1" }, [{ device: "D" }], { type: "pin.set" });
    // MUTATION (the message's send not asked): the edit's copy passes the send's, and the own
    //   device drops an edit of a message it does not hold.
    expect(await due()).toEqual([edit.own[1]]);
    // What comes due after now: the send's copy at its backoff's end (the acts behind it wait).
    expect(await jobs.ownCopiesNextDueMs(ME, MAX, Date.now())).toBe(backoffEnds);
    // The message's own copy answered: the acts on it go, in their order.
    f.raw.prepare(`UPDATE deposit_jobs SET state = 'DEPOSITED' WHERE job_id = ?`).run(send.own[0]);
    expect(await due()).toEqual([edit.own[0], edit.own[1]]);
    void del;
    void react;
    void pin;
    // Each of them, alone behind the send: the delete (by its list), the reaction, the pin.
    f.raw
      .prepare(`UPDATE deposit_jobs SET state = 'PLANNED', next_attempt_ms = ? WHERE job_id = ?`)
      .run(Date.now() + 60_000, send.own[0]);
    f.raw.prepare(`DELETE FROM deposit_jobs WHERE outbox_id = ?`).run(edit.outboxId);
    expect(await due()).toEqual([]);
  });

  it("is read from this account's open jobs, never by walking the outbox", async () => {
    const plan = (
      f.raw.prepare(`EXPLAIN QUERY PLAN ${OWN_COPIES_DUE_SQL}`).all(ME, MAX, Date.now()) as Array<{
        detail: string;
      }>
    ).map(r => r.detail);
    // No table is scanned: the open own jobs by `idx_deposit_jobs_awaiting`, each row by its key.
    // MUTATION (driven from the outbox's rows, or the index lost): a scan of every row per copy.
    const tablesScanned = plan.filter(
      d => /^SCAN /.test(d) && !/^SCAN (json_each|CONSTANT ROW|\(subquery)/.test(d),
    );
    expect(tablesScanned).toEqual([]);
    expect(plan.some(d => /SEARCH j USING INDEX idx_deposit_jobs_awaiting/.test(d))).toBe(true);
    expect(plan.some(d => /SEARCH older_job USING INDEX idx_deposit_jobs_awaiting/.test(d))).toBe(
      true,
    );
  });

  it("a group row's own copies and a row with no recipient's copy are their rows', never the runner's", async () => {
    await act("grp.send", { message_id: "g1" }, [{ device: "D" }], { type: "group.message.new" });
    await act("dm.control", { type: "calls.seen" }, [{ device: "D" }], {
      type: "calls.seen",
      peer: false,
    });
    expect(await due()).toEqual([]);
  });

  it("the next due time is strictly after the instant read: a copy due now is the due read's", async () => {
    const now = Date.now();
    await act("dm.send", { message_id: "m1" }, [{ device: "D" }], { type: "message.new" });
    // MUTATION (copies due now counted): a copy in flight arms a wake at once, again and again.
    expect(await jobs.ownCopiesNextDueMs(ME, MAX, now)).toBeNull();
  });

  it("a copy out of attempts waits for the next stack, which tries it afresh", async () => {
    const a = await act("dm.send", { message_id: "m1" }, [{ device: "D" }], {
      type: "message.new",
    });
    f.raw.prepare(`UPDATE deposit_jobs SET attempts = ? WHERE job_id = ?`).run(MAX, a.own[0]);
    expect(await due()).toEqual([]);
    expect(await jobs.restartExhaustedOwn(MAX)).toBe(1);
    expect(await due()).toEqual([a.own[0]]);
  });

  it("the next due time leaves out a copy held behind an older one", async () => {
    const later = Date.now() + 60_000;
    const older = await act("dm.react", react("m1"), [{ device: "D" }]);
    f.raw
      .prepare(`UPDATE deposit_jobs SET next_attempt_ms = ? WHERE job_id = ?`)
      .run(later, older.own[0]);
    // Due now by its own time, held behind the older one: not "due now".
    await act("dm.react", react("m1"), [{ device: "D" }]);
    expect(await due()).toEqual([]);
    expect(await jobs.ownCopiesNextDueMs(ME, MAX, Date.now())).toBe(later);
  });

  it("a door that wakes own copies apart from their rows revives no row", async () => {
    const a = await act(
      "dm.send",
      { message_id: "m1" },
      [{ device: "D", state: "AWAITING_DOOR" }],
      {
        type: "message.new",
      },
    );
    const g = await act(
      "grp.send",
      { message_id: "g1" },
      [{ device: "D", state: "AWAITING_DOOR" }],
      {
        type: "group.message.new",
      },
    );
    // MUTATION (every row answered): the settled pairwise message is selected again.
    expect(await jobs.wakeAwaiting(ME)).toEqual([g.outboxId]);
    expect((await jobs.ofOutbox(a.outboxId, "fresh")).find(j => j.own_copy === 1)?.state).toBe(
      "PLANNED",
    );
  });

  it("a deleted message's erase ends its own copies, forgets what its send kept, and says so", async () => {
    const send = await act("dm.send", { message_id: "m1" }, [{ device: "D" }], {
      type: "message.new",
    });
    keepSendCapsule(`sealed-${n}`, new Uint8Array([1, 2, 3]));
    // SYNCED at its recipient's copy, its own copy still to go: body and capsule kept.
    await outbox.markSynced(send.outboxId);
    expect(sendCapsuleOf(`sealed-${n}`)).toBeDefined();
    const said: string[] = [];
    const off = f.emitter.on(OWN_COPIES_ENDED, () => void said.push(OWN_COPIES_ENDED));
    await f.db.runInTransaction(tx => eraseSettledBodiesOfMessage(tx, "m1"));
    off();
    expect(await jobs.ofOutbox(send.outboxId, "fresh")).toEqual([]);
    // MUTATION (not forgotten): the deleted message's text stays in memory.
    expect(sendCapsuleOf(`sealed-${n}`)).toBeUndefined();
    // MUTATION (not said): a later act's own copy behind the erased one waits for another wake.
    expect(said).toEqual([OWN_COPIES_ENDED]);
  });
});
