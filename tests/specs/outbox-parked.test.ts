/**
 * "Parked" is a state of its own: in the row, in the log and on screen.
 *
 * A send that was TRIED the whole of its budget without an answer is not on its
 * way (a clock) and was not refused (red). The row is FAILED with terminal = 0,
 * which only the next boot sends again; the message is PARKED; the log says
 * `outbox.parked`. Until now the message of a parked row kept its clock for
 * good, so "sending" and "parked until restart" were the same bubble.
 *
 * The REAL flusher and the REAL repositories over SQLite; only the transport is
 * scripted. What counts as an attempt (a request that never left the device
 * spends none) is held by outbox-not-sent.test.ts.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { logger } from "@/infrastructure/logger";
import { RequestNeverSentError, RpcError, isParkedRow } from "@/infrastructure/sync/types";
import { messageParkedNote } from "@/shared/errorMessages";
import { receiptStatusOf } from "@/shared/messageHelpers";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
/**
 * Waits for `check` up to `ms` of wall time: a deadline, not a count of 5 ms sleeps, which ran out
 * under the full suite's load (as in outbox-wait.test.ts).
 */
async function until(check: () => boolean, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await sleep(5);
}

let f: LocalDbFixture;
let outbox: OutboxRepository;
let flusher: OutboxFlusher | null = null;
beforeEach(async () => {
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, "me");
});
afterEach(async () => {
  await flusher?.stop();
  flusher = null;
  await f.close();
  jest.restoreAllMocks();
});
beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

type Row = { status: string; attempts: number; failed_reason: string | null; terminal: number };
const rowOf = (id: string) =>
  f.raw
    .prepare(`SELECT status, attempts, failed_reason, terminal FROM outbox WHERE outbox_id = ?`)
    .get(id) as Row;
const messageOf = (id: string) =>
  f.raw
    .prepare(
      `SELECT client_status AS s, client_failed_reason AS r FROM messages WHERE message_id = ?`,
    )
    .get(id) as { s: string; r: string | null };

function seedMessage(messageId: string, status = "PENDING", sender = "me") {
  f.raw
    .prepare(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content,
         content_type, encryption_version, sent_at, client_status)
       VALUES (?, 'c1', ?, 'x', 'TEXT', 4, '2026-10-31T10:00:00.000Z', ?)`,
    )
    .run(messageId, sender, status);
}

/** The send of a message, as the tap queues it: keyed by the message id. */
async function enqueueSend(messageId: string, repo: OutboxRepository = outbox): Promise<string> {
  const { outbox_id } = await f.db.runInTransaction(tx =>
    repo.enqueue(tx, {
      op: "message.create",
      idempotency_key: messageId,
      payload: { message_id: messageId },
    }),
  );
  return outbox_id;
}

/**
 * `sent`: whether the scripted failure happened AFTER the request was written
 * (the flusher differences `sentCallCount` around the attempt).
 */
function startFlusher(invoke: () => Promise<unknown>, maxAttempts: number, sent = true) {
  const { deps, emitted } = makeDeps(makeOutbox([]), async () => ({}));
  flusher = OutboxFlusher.create(
    {
      ...deps,
      outbox,
      db: f.db,
      messageRepo: new MessageRepository(f.db as never),
      rpc: {
        invoke,
        subscribe: () => () => {},
        onStateChange: () => () => {},
        getConnectionState: () => "connected",
      },
      sentCallCount: (() => {
        let n = 0;
        return () => (sent ? n++ : 0);
      })(),
    } as never,
    { maxAttempts, kickDebounceMs: 1 },
  );
  return { started: flusher.start(), emitted };
}

const elapse = (id: string) =>
  f.raw.prepare(`UPDATE outbox SET next_attempt_at = NULL WHERE outbox_id = ?`).run(id);

const lostAnswer = () =>
  new RpcError({
    code: "NOT_CONNECTED",
    message: "lost its answer",
    retryable: true,
    details: { answerLost: true },
  });

describe("a send tried its whole budget is PARKED, in all three places", () => {
  it("parks the row, the message and the log, and says it was not refused", async () => {
    seedMessage("m1");
    const id = await enqueueSend("m1");
    const warn = jest.spyOn(logger, "warn");
    const maxAttempts = 3;
    const { started, emitted } = startFlusher(async () => {
      throw lostAnswer();
    }, maxAttempts);
    await started;

    for (let n = 1; n < maxAttempts; n++) {
      await until(() => rowOf(id).attempts === n);
      elapse(id);
      flusher!.kick();
    }
    // The row is parked, then the log is written and the failure said (after the log): wait for
    // the last, never for the row alone.
    await until(
      () => rowOf(id).status === "FAILED" && emitted.some(e => e.topic === "outbox_op_failed"),
    );

    // The row: FAILED with terminal 0, the one shape boot sends again.
    const row = rowOf(id);
    expect(row.status).toBe("FAILED");
    // MUTATION: parkExhausted marks the row terminal (markFailed) — boot would
    // leave a message that only waited for the network dead for ever.
    expect(row.terminal).toBe(0);
    expect(isParkedRow({ status: "FAILED", terminal: row.terminal })).toBe(true);
    expect(row.failed_reason).toMatch(/^MAX_ATTEMPTS_EXCEEDED/);

    // The message: PARKED. Not PENDING (a clock) and not FAILED (a refusal).
    // MUTATION: parkExhausted does not touch the message — it keeps its clock.
    expect(messageOf("m1")).toEqual({ s: "PARKED", r: null });

    // The log: one line, with what was spent and the last code.
    // MUTATION: the log line removed — a parked send is only a silence.
    const parked = warn.mock.calls.filter(c => c[0] === "outbox.parked");
    expect(parked).toHaveLength(1);
    expect(parked[0][1]).toMatchObject({
      outbox_id: id,
      op: "message.create",
      attempts: maxAttempts,
      code: "NOT_CONNECTED",
    });

    // Said like every write that dies, as EXHAUSTED: nothing refused it, so a
    // handler must not undo what the server may hold.
    await until(() => emitted.some(e => e.topic === "outbox_op_failed"));
    const failed = emitted.filter(e => e.topic === "outbox_op_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0].payload).toMatchObject({ code: "NOT_CONNECTED", exhausted: true });
  });

  it("a send the server refused for good is FAILED, and never PARKED", async () => {
    seedMessage("m1");
    const id = await enqueueSend("m1");
    const warn = jest.spyOn(logger, "warn");
    const { started, emitted } = startFlusher(async () => {
      throw new RpcError({ code: "VALIDATION_FAILED", message: "no", retryable: false });
    }, 8);
    await started;
    await until(() => rowOf(id).status === "FAILED");

    expect(rowOf(id).terminal).toBe(1);
    expect(isParkedRow({ status: "FAILED", terminal: rowOf(id).terminal })).toBe(false);
    expect(messageOf("m1")).toEqual({ s: "FAILED", r: "rejected:VALIDATION_FAILED" });
    expect(warn.mock.calls.filter(c => c[0] === "outbox.parked")).toHaveLength(0);
    // The failure is emitted after the row's commit: wait for that fact too, not for the status.
    await until(() => emitted.some(e => e.topic === "outbox_op_failed"));
    const failed = emitted.filter(e => e.topic === "outbox_op_failed");
    expect(failed[0].payload).toMatchObject({ exhausted: false });
  });

  it("a send that never left the device is never parked, however long the outage: the message keeps its clock", async () => {
    seedMessage("m1");
    const id = await enqueueSend("m1");
    const warn = jest.spyOn(logger, "warn");
    // A request that never left is told by the CLASS and by nothing having been
    // sent (`sent` false); outbox-not-sent.test.ts holds the rest of that rule.
    const { started } = startFlusher(
      async () => {
        throw new RequestNeverSentError("not sent — no connection after 20000ms", true, "offline");
      },
      2,
      false,
    );
    await started;
    flusher!.kick();
    await sleep(80);
    expect(rowOf(id).status).not.toBe("FAILED");
    expect(messageOf("m1").s).toBe("PENDING");
    expect(warn.mock.calls.filter(c => c[0] === "outbox.parked")).toHaveLength(0);
  });
});

describe("the park is the repository's own call", () => {
  it("markFailed is terminal, markParked is not, and the two are told apart", async () => {
    const a = await enqueueSend("a");
    const b = await enqueueSend("b");
    await outbox.markFailed(a, "AUTH_FORBIDDEN");
    await outbox.markParked(b, "MAX_ATTEMPTS_EXCEEDED: TIMEOUT");
    // MUTATION: markParked writes terminal = 1 (or markFailed terminal = 0).
    expect(rowOf(a)).toMatchObject({ status: "FAILED", terminal: 1 });
    expect(rowOf(b)).toMatchObject({ status: "FAILED", terminal: 0 });
    expect(isParkedRow(rowOf(b) as never)).toBe(true);
    expect(isParkedRow(rowOf(a) as never)).toBe(false);
    expect(isParkedRow({ status: "PENDING", terminal: 0 })).toBe(false);
    expect(isParkedRow({ status: "INFLIGHT", terminal: 0 })).toBe(false);
  });
});

describe("boot puts a parked message back to a clock with its row", () => {
  it("revives the row and its message together, and only this account's", async () => {
    seedMessage("mine");
    seedMessage("theirs", "PARKED", "other");
    seedMessage("refused", "FAILED");
    f.raw
      .prepare(`UPDATE messages SET client_failed_reason = 'blocked' WHERE message_id = 'refused'`)
      .run();
    const mine = await enqueueSend("mine");
    const refused = await enqueueSend("refused");
    const other = new OutboxRepository(f.db as never, "other");
    const theirs = await enqueueSend("theirs", other);
    await f.db.runInTransaction(async tx => {
      await tx.execute(`UPDATE messages SET client_status = 'PARKED' WHERE message_id = 'mine'`);
    });
    await outbox.markParked(mine, "MAX_ATTEMPTS_EXCEEDED: TIMEOUT");
    await outbox.markFailed(refused, "rejected");
    await other.markParked(theirs, "MAX_ATTEMPTS_EXCEEDED: TIMEOUT");

    await outbox.rehydrateInflightOnBoot();

    expect(rowOf(mine)).toMatchObject({ status: "PENDING", attempts: 0, terminal: 0 });
    // MUTATION: the message statement removed — the revived send keeps the pause
    // mark while it is on its way again.
    expect(messageOf("mine").s).toBe("PENDING");
    // A refusal stays a refusal: boot does not revive it.
    expect(rowOf(refused).terminal).toBe(1);
    expect(messageOf("refused")).toEqual({ s: "FAILED", r: "blocked" });
    // Another account's row is still parked, so its message still is. (MUTATION:
    // the sender scope dropped — it would be put back with a row nothing revived.)
    expect(rowOf(theirs)).toMatchObject({ status: "FAILED", terminal: 0 });
    expect(messageOf("theirs").s).toBe("PARKED");
  });

  it("heals a kill between the two writes of a park: a PARKED message whose row went on", async () => {
    seedMessage("m1", "PARKED");
    const id = await enqueueSend("m1");
    f.raw.prepare(`UPDATE outbox SET status = 'INFLIGHT' WHERE outbox_id = ?`).run(id);
    await outbox.rehydrateInflightOnBoot();
    expect(rowOf(id).status).toBe("PENDING");
    expect(messageOf("m1").s).toBe("PENDING");
  });
});

describe("MessageRepository.markParked", () => {
  const repo = () => new MessageRepository(f.db as never);
  const heard = () => {
    const topics: string[] = [];
    for (const t of ["messages_changed:c1", "messages_changed_global"]) {
      f.emitter.on(t, () => void topics.push(t));
    }
    return topics;
  };
  const park = async (id: string) => {
    await f.db.runInTransaction(tx => repo().markParked(id, tx as never));
  };

  it("parks a PENDING message and says so", async () => {
    seedMessage("m1");
    const topics = heard();
    await park("m1");
    await sleep(10);
    expect(messageOf("m1").s).toBe("PARKED");
    expect(topics).toEqual(
      expect.arrayContaining(["messages_changed:c1", "messages_changed_global"]),
    );
  });

  it.each(["SENT", "FAILED"])("leaves a %s message alone and emits nothing", async status => {
    seedMessage("m1", status);
    const topics = heard();
    await park("m1");
    await sleep(10);
    // MUTATION: the PENDING guard dropped — a late park turns a delivered
    // message into a pause, or a refused one into a retry.
    expect(messageOf("m1").s).toBe(status);
    expect(topics).toHaveLength(0);
  });

  it("the ack settles a parked message like any other (the answer was lost, not the message)", async () => {
    seedMessage("m1", "PARKED");
    await f.db.runInTransaction(tx => repo().markSent("m1", 7, 7, 1_000, tx as never));
    expect(messageOf("m1")).toEqual({ s: "SENT", r: null });
  });

  it("a delivery of it from the server settles it too", async () => {
    seedMessage("m1", "PARKED");
    await f.db.runInTransaction(tx =>
      repo().upsertFromSync(
        {
          message_id: "m1",
          conversation_id: "c1",
          sender_id: "me",
          encrypted_content: "cipher",
          content_type: "TEXT",
          encryption_version: 4,
          sent_at: "2026-10-31T10:00:00.000Z",
          server_seq: 9,
          server_timestamp: "2026-10-31T10:00:01.000Z",
          is_forwarded: false,
          is_edited: false,
        } as never,
        tx as never,
      ),
    );
    // MUTATION: PARKED left out of the CASE in upsertFromSync — a message the
    // server has stays paused for good.
    expect(messageOf("m1")).toEqual({ s: "SENT", r: null });
  });
});

describe("what the user sees", () => {
  it("three states that have not landed are three marks; the outbox state beats the read cursor", () => {
    expect(receiptStatusOf("PENDING", true)).toBe("SENDING");
    expect(receiptStatusOf("PARKED", true)).toBe("PARKED");
    expect(receiptStatusOf("FAILED", true)).toBe("FAILED");
    // MUTATION: PARKED falls through to the last line — a pause reads as SENT.
    expect(receiptStatusOf("SENT", true)).toBe("READ");
    expect(receiptStatusOf("SENT", false)).toBe("SENT");
    expect(new Set(["PENDING", "PARKED", "FAILED"].map(s => receiptStatusOf(s, false))).size).toBe(
      3,
    );
  });

  it("a parked message carries a note that says it was not refused", () => {
    const note = messageParkedNote();
    expect(note).toMatch(/Not sent yet/);
    expect(note).toMatch(/MSG-015/);
  });
});
