/**
 * A conversation whose creation ran out of attempts is PARKED, and keeps what
 * the user wrote in it.
 *
 * The failure: `OutboxFlusher.emitOpFailed` said `exhausted: true` and the
 * failure handler never read it, so a `conversation.create-group` /
 * (until DMs left the server) `create-direct` that merely had no answer (an hour offline, a gateway down)
 * was compensated as if the server had REFUSED it: the conversation, its
 * participants and every message the user typed in it deleted — and, when the
 * server had in fact committed the create and only the ack was lost, the
 * conversation reappearing without them.
 *
 * The end state, each held here on the REAL flusher over real SQLite:
 *   - a write behind an unsettled creation is not sent (the server refuses it
 *     "not a participant", and that refusal makes the device LEAVE the
 *     conversation): the creation goes alone, the rest after it;
 *   - a creation that ran out of attempts is parked, its messages are drawn
 *     parked, and the boot sends it again, then the messages behind it;
 *   - compensation runs only for a REFUSAL; an exhausted event of ANY op
 *     compensates nothing (the whole failure dispatch, not only the creates);
 *   - a refused creation is taken back, and the user is told how many of their
 *     messages went with it.
 */
const mockAlert = jest.fn();
const mockReconcile = jest.fn(async () => undefined);
const mockRefusedBlock = jest.fn(async () => undefined);
const mockInfraReads = jest.fn();
let mockInfra: unknown;

jest.mock("@/shared/alert", () => ({ showAlert: (...args: unknown[]) => mockAlert(...args) }));
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => {
    mockInfraReads();
    return mockInfra;
  },
}));
jest.mock("@/infrastructure/sync/reconcileConversations", () => ({
  reconcileConversationParticipants: (...args: unknown[]) => mockReconcile(...(args as [])),
}));
jest.mock("@/state/stores/authStore", () => ({
  authStore: { getState: () => ({ userId: "me" }) },
}));
jest.mock("@/features/subscription", () => ({}));
jest.mock("@/features/subscription/components/upgradeCopy", () => ({}));
jest.mock("@/features/settings/services/clockAheadNotice", () => ({
  tellClockAheadOnce: jest.fn(),
}));
jest.mock("@/features/settings/services/rosterRefusalNotice", () => ({
  tellRosterRefusalOnce: () => false,
}));
jest.mock("@/presentation/hooks/useInfraReactivity", () => ({}));
jest.mock("@/features/chats/services/createInvitationsNotice", () => ({}));
jest.mock("@/presentation/hooks/handleRefusedBlock", () => ({
  handleRefusedBlock: (...args: unknown[]) => mockRefusedBlock(...(args as [])),
  onGroupBlockKeptMembership: () => () => {},
}));

import { handleOutboxOpFailed } from "@/presentation/hooks/useOutboxFailureHandler";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { GroupLogStore } from "@/infrastructure/grouplog/GroupLogStore";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { RpcError } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";
import { unsentMessagesNote } from "@/shared/errorMessages";

const DRAIN_MS = 2_000;
const FAILED_EVENT_MS = 5_000;

let f: LocalDbFixture;
let outbox: OutboxRepository;
let flusher: OutboxFlusher | null = null;
beforeEach(async () => {
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, "me");
  mockInfra = { db: f.db, outboxRepo: outbox, groupLogStore: new GroupLogStore() };
  mockAlert.mockClear();
  mockReconcile.mockClear();
  mockRefusedBlock.mockClear();
  mockInfraReads.mockClear();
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

const GROUP = "g1";
const count = (table: string, where = "1=1", ...args: unknown[]) =>
  (
    f.raw
      .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)
      .get(...(args as never[])) as {
      n: number;
    }
  ).n;
const rowOf = (id: string) =>
  f.raw.prepare(`SELECT status, attempts, terminal FROM outbox WHERE outbox_id = ?`).get(id) as {
    status: string;
    attempts: number;
    terminal: number;
  };
const messageOf = (id: string) =>
  f.raw.prepare(`SELECT client_status AS s FROM messages WHERE message_id = ?`).get(id) as {
    s: string;
  };

/** A group the creator just made, with a message typed into it while it waited. */
async function seedNewGroup(): Promise<{ create: string; send: string }> {
  const now = "2026-10-31T10:00:00.000Z";
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, name, created_by,
         created_at, updated_at, status) VALUES (?, 'GROUP', 'Trip', 'me', ?, ?, 'ACTIVE')`,
    )
    .run(GROUP, now, now);
  for (const [user, role] of [
    ["me", "OWNER"],
    ["friend", "MEMBER"],
  ]) {
    f.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(`p-${user}`, GROUP, user, role, now);
  }
  f.raw
    .prepare(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content,
         content_type, encryption_version, sent_at, client_status)
       VALUES ('m1', ?, 'me', 'x', 'TEXT', 4, ?, 'PENDING')`,
    )
    .run(GROUP, now);
  const enq = (op: string, key: string, payload: Record<string, unknown>) =>
    f.db.runInTransaction(tx =>
      outbox.enqueue(tx, {
        op,
        idempotency_key: key,
        payload,
        conversation_id: GROUP,
      }),
    );
  const create = (await enq("conversation.create-group", GROUP, { conversation_id: GROUP }))
    .outbox_id;
  const send = (await enq("message.create", "m1", { message_id: "m1" })).outbox_id;
  return { create, send };
}

/** The server as it is for a conversation it has not been told about. */
const NOT_A_PARTICIPANT = () =>
  new RpcError({
    code: "AUTH_FORBIDDEN",
    message: "not a participant of this conversation",
    retryable: false,
  });
const lostAnswer = () =>
  new RpcError({
    code: "NOT_CONNECTED",
    message: "lost its answer",
    retryable: true,
    details: { answerLost: true },
  });

function startFlusher(script: (op: string) => Promise<unknown>, maxAttempts: number) {
  const calls: string[] = [];
  const { deps, emitted } = makeDeps(makeOutbox([]), async () => ({}));
  flusher = OutboxFlusher.create(
    {
      ...deps,
      outbox,
      db: f.db,
      messageRepo: new MessageRepository(f.db as never),
      rpc: {
        invoke: async (op: string) => {
          calls.push(op);
          return script(op);
        },
        subscribe: () => () => {},
        onStateChange: () => () => {},
        getConnectionState: () => "connected",
      },
      sentCallCount: (() => {
        let n = 0;
        return () => n++;
      })(),
    } as never,
    { maxAttempts, kickDebounceMs: 1 },
  );
  // The flusher says a write died by emitting `outbox_op_failed`: a spec waits
  // for that emission itself, never for the row's status or a clock.
  const failedEvents = () => emitted.filter(e => e.topic === "outbox_op_failed");
  const waiters: Array<() => void> = [];
  const emitImmediate = deps.emitter.emitImmediate;
  deps.emitter.emitImmediate = (topic: string, payload?: unknown) => {
    const recorded = emitImmediate(topic, payload);
    if (topic === "outbox_op_failed") waiters.splice(0).forEach(wake => wake());
    return recorded;
  };
  const failed = (count = 1) =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`no ${count} outbox_op_failed event in ${FAILED_EVENT_MS} ms`)),
        FAILED_EVENT_MS,
      );
      const check = () => {
        if (failedEvents().length < count) return void waiters.push(check);
        clearTimeout(timer);
        resolve();
      };
      check();
    });
  return { started: flusher.start(), emitted, calls, failed, failedEvents };
}
const elapse = (id: string) =>
  f.raw.prepare(`UPDATE outbox SET next_attempt_at = NULL WHERE outbox_id = ?`).run(id);

describe("a creation that ran out of attempts keeps the conversation and its messages", () => {
  it("nothing behind the creation is sent, whether it backs off or is parked; the messages are drawn parked", async () => {
    const { create, send } = await seedNewGroup();
    const run = startFlusher(async op => {
      if (op === "conversation.create-group") throw lostAnswer();
      throw NOT_A_PARTICIPANT();
    }, 2);
    await run.started;

    // First attempt: the creation backs off. The message behind it is due, and
    // must not be sent ahead of it.
    await flusher!.drainDue(DRAIN_MS);
    expect(rowOf(create).attempts).toBe(1);
    await flusher!.drainDue(DRAIN_MS);
    // MUTATION: AWAITS_CREATE dropped from the selector — the message goes
    // ahead of its conversation, is refused "not a participant" for good, and
    // the device leaves a group that only waited for its creation.
    expect(run.calls).toEqual(["conversation.create-group"]);
    expect(rowOf(send)).toMatchObject({ status: "PENDING", terminal: 0 });
    // And the drain does not count it as work it can do.
    expect(await outbox.countDueOrInflight()).toBe(0);

    // Second attempt: out of attempts. Parked, and everything behind it with it.
    elapse(create);
    await flusher!.drainDue(DRAIN_MS);
    await run.failed();
    expect(rowOf(create)).toMatchObject({ status: "FAILED", terminal: 0 });
    expect(run.calls).toEqual(["conversation.create-group", "conversation.create-group"]);
    // MUTATION: parkExhausted does not take the conversation's messages with it
    // — the bubble keeps a clock for a send nothing will make before the boot.
    expect(messageOf("m1")).toEqual({ s: "PARKED" });
    expect(rowOf(send)).toMatchObject({ status: "PENDING", terminal: 0 });
    expect(await outbox.countDueOrInflight()).toBe(0);

    const exhausted = run.failedEvents();
    expect(exhausted).toHaveLength(1);
    expect(exhausted[0].payload).toMatchObject({
      op: "conversation.create-group",
      exhausted: true,
      conversationId: GROUP,
    });

    // The handler gets that very event — and compensates nothing.
    await handleOutboxOpFailed(exhausted[0].payload as never);
    // MUTATION: the `exhausted` gate removed from handleOutboxOpFailed — the
    // rollback deletes the group, its participants and the message the user wrote.
    expect(count("conversations", "conversation_id = ?", GROUP)).toBe(1);
    expect(count("conversation_participants", "conversation_id = ?", GROUP)).toBe(2);
    expect(count("messages", "conversation_id = ?", GROUP)).toBe(1);
    expect(count("outbox", "conversation_id = ?", GROUP)).toBe(2);
    expect(mockAlert).not.toHaveBeenCalled();
    expect(mockInfraReads).not.toHaveBeenCalled();
  });

  it("the boot sends the creation again, then the messages behind it, in order", async () => {
    const { create, send } = await seedNewGroup();
    const first = startFlusher(async () => {
      throw lostAnswer();
    }, 1);
    await first.started;
    await first.failed();
    expect(messageOf("m1").s).toBe("PARKED");
    await flusher!.stop();
    flusher = null;

    await outbox.rehydrateInflightOnBoot();
    expect(rowOf(create)).toMatchObject({ status: "PENDING", terminal: 0, attempts: 0 });
    expect(messageOf("m1").s).toBe("PENDING");

    const second = startFlusher(
      async op =>
        op === "message.create"
          ? { server_seq: 1, created_seq: 1, server_timestamp: 1 }
          : { server_seq: 1 },
      8,
    );
    await second.started;
    await flusher!.drainDue(DRAIN_MS);
    expect(rowOf(send).status).toBe("SYNCED");
    // The creation ALONE first, the message after it: in this order or not at all.
    expect(second.calls).toEqual(["conversation.create-group", "message.create"]);
    expect(messageOf("m1").s).toBe("SENT");
  });

  it("a creation the server already holds (only the answer was lost) lands without ever being undone", async () => {
    const { create, send } = await seedNewGroup();
    // Out of attempts, handed to the handler, the boot, and the server answers
    // as it answers a replay of a write it committed.
    const first = startFlusher(async () => {
      throw lostAnswer();
    }, 1);
    await first.started;
    await first.failed();
    await handleOutboxOpFailed(first.failedEvents()[0].payload as never);
    await flusher!.stop();
    flusher = null;
    await outbox.rehydrateInflightOnBoot();

    const second = startFlusher(
      async () => ({ server_seq: 1, created_seq: 1, server_timestamp: 1 }),
      8,
    );
    await second.started;
    await flusher!.drainDue(DRAIN_MS);
    expect(rowOf(send).status).toBe("SYNCED");
    // The conversation reappears WITH its messages because it was never removed.
    expect(count("conversations", "conversation_id = ?", GROUP)).toBe(1);
    expect(count("messages", "conversation_id = ?", GROUP)).toBe(1);
  });
});

describe("only a REFUSAL takes a conversation back, and says what went with it", () => {
  it("a refused creation is rolled back with its messages — and the user is told how many", async () => {
    const { create } = await seedNewGroup();
    const run = startFlusher(async () => {
      throw new RpcError({
        code: "VALIDATION_FAILED",
        message: "the group cannot be created",
        retryable: false,
      });
    }, 8);
    await run.started;
    await run.failed();
    const refused = run.failedEvents()[0];
    expect(refused.payload).toMatchObject({ code: "VALIDATION_FAILED", exhausted: false });
    // Taken back at the moment of the answer, before the flusher goes on.
    await flusher!.stop();
    flusher = null;

    await handleOutboxOpFailed(refused.payload as never);

    expect(count("conversations", "conversation_id = ?", GROUP)).toBe(0);
    expect(count("messages", "conversation_id = ?", GROUP)).toBe(0);
    expect(count("outbox", "conversation_id = ?", GROUP)).toBe(0);
    // The messages are not deleted without a word.
    expect(mockAlert).toHaveBeenCalledTimes(1);
    expect(mockAlert.mock.calls[0][0]).toBe("Couldn't create group");
    // MUTATION: the count dropped from the alert — the messages vanish unsaid.
    expect(mockAlert.mock.calls[0][1]).toContain("The message you wrote in it was not sent.");
  });

  it("says nothing of messages when there were none, and counts them when there were several", () => {
    expect(unsentMessagesNote(0)).toBe("");
    expect(unsentMessagesNote(1)).toBe(" The message you wrote in it was not sent.");
    expect(unsentMessagesNote(3)).toBe(" The 3 messages you wrote in it were not sent.");
  });
});

describe("an exhausted event compensates NOTHING, for any op", () => {
  // Every branch of the failure dispatch that undoes a local write because the
  // server said no — and the answer it is entitled to (a refusal). The same event
  // marked `exhausted` must not reach any of them.
  const REFUSALS: Array<[string, Record<string, unknown>]> = [
    ["conversation.create-group", { code: "VALIDATION_FAILED" }],
    ["participant.add", { code: "CONFLICT" }],
    ["participant.remove", { code: "CONFLICT" }],
    ["participant.promote", { code: "CONFLICT" }],
    ["participant.demote", { code: "CONFLICT" }],
    ["join-request.approve", { code: "CONFLICT" }],
    ["join-request.reject", { code: "CONFLICT" }],
    ["message-request.accept", { code: "CONFLICT" }],
    ["conversation.transfer-owner", { code: "CONFLICT" }],
    ["conversation.privacy-exception-set", { code: "TIER_GATE" }],
    ["join-request.create", { code: "TIER_GATE" }],
    ["room.delete", { code: "AUTH_FORBIDDEN" }],
    ["block.group", { code: "CONFLICT" }],
    [
      "message.create",
      { code: "AUTH_FORBIDDEN", message: "not a participant of this conversation" },
    ],
  ];
  const event = (op: string, over: Record<string, unknown>) => ({
    op,
    code: "TIMEOUT",
    message: "no answer",
    reason: null,
    exhausted: false,
    conversationId: GROUP,
    outboxId: "ob-1",
    ...over,
  });
  const touched = () =>
    mockInfraReads.mock.calls.length +
    mockRefusedBlock.mock.calls.length +
    mockAlert.mock.calls.length;

  beforeEach(() => {
    // The handlers log what they could not do on this empty infra; that is not
    // what is asserted here.
    jest.spyOn(logger, "error").mockImplementation(() => {});
    mockInfra = { db: { getFresh: async () => null } };
  });

  it.each(REFUSALS)("%s: a refusal reaches its compensation", async (op, refusal) => {
    await handleOutboxOpFailed(event(op, refusal) as never);
    expect(touched()).toBeGreaterThan(0);
  });

  it.each(REFUSALS)(
    "%s: the same event out of attempts compensates nothing",
    async (op, refusal) => {
      // Whatever code the last attempt died of — even one that looks like a refusal.
      await handleOutboxOpFailed(event(op, { ...refusal, exhausted: true }) as never);
      expect(touched()).toBe(0);
      expect(mockReconcile).not.toHaveBeenCalled();
    },
  );

  it("is said in the log, so a parked write is not a silence", async () => {
    const info = jest.spyOn(logger, "info");
    await handleOutboxOpFailed(event("conversation.create-direct", { exhausted: true }) as never);
    expect(info.mock.calls.filter(c => c[0] === "outbox_failure.parked_not_compensated")).toEqual([
      [
        "outbox_failure.parked_not_compensated",
        {
          op: "conversation.create-direct",
          code: "TIMEOUT",
          conversationId: GROUP,
          outboxId: "ob-1",
        },
      ],
    ]);
  });
});
