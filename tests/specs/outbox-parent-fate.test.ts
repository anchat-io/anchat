/**
 * A child follows its parent's fate.
 *
 * A `parent_outbox_id` says "I am only meaningful if my parent succeeded". The
 * parent has four ends and the child must follow each of them:
 *   - on its way (PENDING / INFLIGHT): the child waits;
 *   - PARKED (FAILED, terminal 0 — out of attempts, sent again at the next boot):
 *     the child waits WITH it, and the message of a job that waits is drawn
 *     parked too, not as a clock;
 *   - REFUSED (FAILED, terminal 1): the child fails with its own named outcome —
 *     its row (PARENT_FAILED / PARENT_MISSING) and, for a message, its mark;
 *   - landed: the child goes.
 *
 * The REAL flusher and the REAL repositories over SQLite; only the transport is
 * scripted. What a child does when its parent was parked is the case that
 * lost data: a parent that ran out of attempts had its child killed for good
 * while the parent came back at the next boot (the first case was a friend
 * request and its cancel — withdrawn on this phone, delivered on the other one).
 * The pair that stands for it here is a call's record and its end.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { RpcError } from "@/infrastructure/sync/types";
import { QUEUED_UPLOAD_OP } from "@/core/use-cases/attachments/queuedUploadJob";
import { SEND_REFUSED } from "@/shared/sendFailure";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(check: () => boolean, ms = 2_000) {
  for (let i = 0; i < ms / 5 && !check(); i++) await sleep(5);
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

type Row = {
  status: string;
  attempts: number;
  failed_reason: string | null;
  terminal: number;
};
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

function seedMessage(messageId: string, conversationId = "c1") {
  f.raw
    .prepare(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content,
         content_type, encryption_version, sent_at, client_status)
       VALUES (?, ?, 'me', 'x', 'TEXT', 4, '2026-10-31T10:00:00.000Z', 'PENDING')`,
    )
    .run(messageId, conversationId);
}

type Enqueue = {
  op: string;
  key: string;
  payload?: Record<string, unknown>;
  parent?: string;
  conversation?: string;
};
async function enqueue(e: Enqueue): Promise<string> {
  const { outbox_id } = await f.db.runInTransaction(tx =>
    outbox.enqueue(tx, {
      op: e.op,
      idempotency_key: e.key,
      payload: e.payload ?? {},
      parent_outbox_id: e.parent,
      conversation_id: e.conversation,
    }),
  );
  return outbox_id;
}

/** `invoke` records each call; `script` answers it (throw to fail). */
function startFlusher(
  script: (op: string) => Promise<unknown>,
  maxAttempts: number,
  extra: Record<string, unknown> = {},
) {
  const calls: string[] = [];
  const sent: Array<{ op: string; payload: Record<string, unknown> }> = [];
  const { deps, emitted } = makeDeps(makeOutbox([]), async () => ({}));
  flusher = OutboxFlusher.create(
    {
      ...deps,
      outbox,
      db: f.db,
      messageRepo: new MessageRepository(f.db as never),
      rpc: {
        invoke: async (op: string, payload: Record<string, unknown>) => {
          calls.push(op);
          sent.push({ op, payload });
          return script(op);
        },
        subscribe: () => () => {},
        onStateChange: () => () => {},
        getConnectionState: () => "connected",
      },
      // Every attempt reached the wire: a request that never left spends none.
      sentCallCount: (() => {
        let n = 0;
        return () => n++;
      })(),
      ...extra,
    } as never,
    { maxAttempts, kickDebounceMs: 1 },
  );
  return { started: flusher.start(), emitted, calls, sent };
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

/** Run the flusher until `id` is parked (out of its attempts). */
async function untilParked(id: string, maxAttempts: number) {
  for (let n = 1; n < maxAttempts; n++) {
    await until(() => rowOf(id).attempts === n);
    elapse(id);
    flusher!.kick();
  }
  await until(() => rowOf(id).status === "FAILED");
}

describe("a child of a PARKED parent waits with it and lands after it", () => {
  it("a call record that ran out of attempts, ended: the end is not killed; both land at the next boot, in order", async () => {
    const create = await enqueue({
      op: "call.start",
      key: "call-1",
      payload: { call_id: "call-1" },
    });
    // The end is parent-linked to a start that has not landed (recordCall).
    const cancel = await enqueue({
      op: "call.end",
      key: "call-1:end",
      payload: { call_id: "call-1" },
      parent: create,
    });

    const first = startFlusher(async () => {
      throw lostAnswer();
    }, 2);
    await first.started;
    await untilParked(create, 2);

    expect(rowOf(create)).toMatchObject({ status: "FAILED", terminal: 0 });
    // MUTATION: the cascade kills the child whatever the parent's `terminal`
    // (the isParkedRow branch removed): the end is FAILED PARENT_FAILED and
    // the start is delivered at the next boot after being ended here.
    flusher!.kick();
    await sleep(60);
    expect(rowOf(cancel)).toMatchObject({ status: "PENDING", terminal: 0, failed_reason: null });
    expect(first.calls).not.toContain("call.end");
    // Nothing the drain could wait for: both wait for the boot.
    // MUTATION: the drain counts a child whose parent is parked — it holds the
    // iOS background task to its deadline sending nothing.
    expect(await outbox.countDueOrInflight()).toBe(0);
    await flusher!.stop();
    flusher = null;

    // The next boot: the parked create is revived and the child goes behind it.
    await outbox.rehydrateInflightOnBoot();
    const second = startFlusher(async () => ({}), 8);
    await second.started;
    await until(() => rowOf(cancel).status === "SYNCED");
    expect(second.calls).toEqual(["call.start", "call.end"]);
    expect(rowOf(create).status).toBe("SYNCED");
  });

  it("a grandchild waits behind a parked grandparent (a chain is one fate)", async () => {
    const a = await enqueue({
      op: "call.start",
      key: "a",
      payload: { call_id: "x" },
    });
    const b = await enqueue({ op: "call.end", key: "b", parent: a });
    const c = await enqueue({ op: "call.end", key: "c", parent: b });
    const run = startFlusher(async () => {
      throw lostAnswer();
    }, 1);
    await run.started;
    await until(() => rowOf(a).status === "FAILED");
    flusher!.kick();
    await sleep(60);
    expect(rowOf(b)).toMatchObject({ status: "PENDING", terminal: 0 });
    expect(rowOf(c)).toMatchObject({ status: "PENDING", terminal: 0 });
    expect(run.calls).toEqual(["call.start"]);
    expect(await outbox.countDueOrInflight()).toBe(0);
  });

  it("the message of a parked UPLOAD is drawn parked, and the boot puts it back to a clock", async () => {
    seedMessage("m1");
    seedMessage("m-other-lane", "c2");
    const upload = await enqueue({
      op: QUEUED_UPLOAD_OP,
      key: "m1",
      conversation: "c1",
      payload: { message_id: "m1", conversation_id: "c1", files: [] },
    });
    await enqueue({
      op: "message.create",
      key: "m1",
      conversation: "c1",
      parent: upload,
      payload: { message_id: "m1" },
    });
    // A message in another conversation, hanging off nothing parked.
    await enqueue({
      op: "message.create",
      key: "m-other-lane",
      conversation: "c2",
      payload: { message_id: "m-other-lane" },
    });

    const run = startFlusher(
      async () => ({ server_seq: 1, created_seq: 1, server_timestamp: 1 }),
      1,
      {
        // The upload cannot be completed (a gateway that would not take it).
        runQueuedUpload: async () => {
          throw new Error("storage gateway unreachable");
        },
      },
    );
    await run.started;
    await until(() => rowOf(upload).status === "FAILED");
    await until(() => messageOf("m1").s === "PARKED");

    expect(rowOf(upload)).toMatchObject({ status: "FAILED", terminal: 0 });
    // MUTATION: parkExhausted does not reach the jobs hanging off the parked
    // row (messageIdsWaitingOn dropped): the bubble keeps its clock for a job
    // nothing will run before the next boot.
    expect(messageOf("m1")).toEqual({ s: "PARKED", r: null });
    // Not a message that waits on nothing parked.
    await until(() => messageOf("m-other-lane").s === "SENT");
    expect(messageOf("m-other-lane").s).toBe("SENT");
    // The parked message's create was never sent: it waits for its upload.
    expect(run.sent.map(s => s.payload.message_id)).toEqual(["m-other-lane"]);

    await flusher!.stop();
    flusher = null;
    await outbox.rehydrateInflightOnBoot();
    expect(rowOf(upload)).toMatchObject({ status: "PENDING", terminal: 0, attempts: 0 });
    expect(messageOf("m1").s).toBe("PENDING");
  });
});

describe("messageIdsWaitingOn: who a parked row takes with it", () => {
  it("names the pending messages hanging off it at any depth, and only this account's", async () => {
    const upload = await enqueue({ op: QUEUED_UPLOAD_OP, key: "u", conversation: "c1" });
    await enqueue({
      op: "message.create",
      key: "m1",
      conversation: "c1",
      parent: upload,
      payload: { message_id: "m1" },
    });
    // A message of another account under the same row id space is not named.
    const other = new OutboxRepository(f.db as never, "other");
    await f.db.runInTransaction(tx =>
      other.enqueue(tx, {
        op: "message.create",
        idempotency_key: "m-theirs",
        payload: { message_id: "m-theirs" },
        conversation_id: "c1",
        parent_outbox_id: upload,
      }),
    );
    // A message already settled is not waiting on anything.
    const done = await enqueue({
      op: "message.create",
      key: "m-done",
      conversation: "c1",
      parent: upload,
      payload: { message_id: "m-done" },
    });
    await outbox.markSynced(done);

    const row = (await outbox.findById(upload))!;
    expect(await outbox.messageIdsWaitingOn(row)).toEqual(["m1"]);
  });
});

describe("a child of a REFUSED parent fails with its own named outcome", () => {
  it("the child's row says PARENT_FAILED, the event says so, and the message is FAILED — not a clock for ever", async () => {
    seedMessage("m1");
    const upload = await enqueue({ op: QUEUED_UPLOAD_OP, key: "m1", conversation: "c1" });
    const create = await enqueue({
      op: "message.create",
      key: "m1",
      conversation: "c1",
      parent: upload,
      payload: { message_id: "m1" },
    });
    // The parent was answered no for good.
    await outbox.markFailed(upload, "UPLOAD_REFUSED: rejected:TIER_GATE");

    const run = startFlusher(async () => ({}), 8);
    await run.started;
    await until(() => rowOf(create).status === "FAILED");

    expect(rowOf(create)).toMatchObject({ terminal: 1 });
    expect(rowOf(create).failed_reason).toMatch(/^PARENT_FAILED/);
    // MUTATION: the cascade marks the row and not its message (markMessageFailed
    // dropped from the branch): the outbox says dead, the bubble says "sending".
    expect(messageOf("m1")).toEqual({ s: "FAILED", r: SEND_REFUSED.parentFailed });
    // The event is emitted after the commit that marks the row: wait for it, not for the status.
    await until(() => run.emitted.some(e => e.topic === "outbox_op_failed"));
    const failed = run.emitted.filter(e => e.topic === "outbox_op_failed");
    expect(failed[0].payload).toMatchObject({ code: "PARENT_FAILED", exhausted: false });
    expect(run.calls).toEqual([]);
  });

  it("a parent that is GONE names it too (PARENT_MISSING), on the row and on the message", async () => {
    seedMessage("m1");
    const upload = await enqueue({ op: QUEUED_UPLOAD_OP, key: "m1", conversation: "c1" });
    const create = await enqueue({
      op: "message.create",
      key: "m1",
      conversation: "c1",
      parent: upload,
      payload: { message_id: "m1" },
    });
    f.raw.prepare(`DELETE FROM outbox WHERE outbox_id = ?`).run(upload);

    const run = startFlusher(async () => ({}), 8);
    await run.started;
    await until(() => rowOf(create).status === "FAILED");

    expect(rowOf(create).failed_reason).toMatch(/^PARENT_MISSING/);
    expect(messageOf("m1")).toEqual({ s: "FAILED", r: SEND_REFUSED.parentGone });
    await until(() => run.emitted.some(e => e.topic === "outbox_op_failed"));
    expect(run.emitted.filter(e => e.topic === "outbox_op_failed")[0]?.payload).toMatchObject({
      code: "PARENT_MISSING",
    });
  });

  it("the drain counts it: the flusher has a row to fail, and a boot must not leave it", async () => {
    const parent = await enqueue({ op: "call.start", key: "a" });
    await enqueue({ op: "call.end", key: "b", parent });
    await outbox.markFailed(parent, "TIER_GATE");
    // The refused parent is not on its way; its child is due (to be failed).
    expect(await outbox.countDueOrInflight()).toBe(1);
  });
});

describe("a claim its parent clause refused is a wall, as the selector's branch is", () => {
  it("the parent put back between the select and the claim: the row behind it is not sent ahead of it", async () => {
    const parent = await enqueue({
      op: "call.start",
      key: "call-1",
      payload: { call_id: "call-1" },
      conversation: "c1",
    });
    await outbox.markSynced(parent);
    const child = await enqueue({
      op: "call.end",
      key: "call-1:end",
      payload: { call_id: "call-1" },
      parent,
      conversation: "c1",
    });
    await enqueue({
      op: "call.start",
      key: "call-2",
      payload: { call_id: "call-2" },
      conversation: "c1",
    });

    // The pass reads the parent SYNCED; before the child's claim it is PENDING again (a revive).
    const realClaim = outbox.claimForStart.bind(outbox);
    let raced = false;
    const claims: string[] = [];
    jest.spyOn(outbox, "claimForStart").mockImplementation(async id => {
      if (id === child && !raced) {
        raced = true;
        f.raw
          .prepare(`UPDATE outbox SET status = 'PENDING', synced_at = NULL WHERE outbox_id = ?`)
          .run(parent);
      }
      const claim = await realClaim(id);
      claims.push(claim.kind);
      return claim;
    });

    const run = startFlusher(async () => ({}), 8);
    await run.started;
    // The claim's answer, not the race being set up: the claim is a transaction still running.
    await until(() => claims.length > 0);
    await sleep(60);
    // Named, not a null that also means "settled".
    expect(claims[0]).toBe("parent-unsettled");
    // MUTATION: `parent-unsettled` handed back as "next" — call-2 is sent in this pass, ahead
    // of the end of call-1 that was queued before it.
    expect(run.sent.map(s => s.payload.call_id)).not.toContain("call-2");

    // The next pass sends the lane in its order: the parent again, its child, then call-2.
    flusher!.kick();
    await until(() => run.sent.some(s => s.payload.call_id === "call-2"));
    expect(run.sent.map(s => `${s.op}:${String(s.payload.call_id)}`)).toEqual([
      "call.start:call-1",
      "call.end:call-1",
      "call.start:call-2",
    ]);
  });
});
