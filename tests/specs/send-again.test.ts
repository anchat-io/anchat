/**
 * A message that did not go out offers the right action.
 *
 * Two facts, two actions, never one button:
 *  - PARKED (the outbox ran out of attempts; nothing refused it): "Send now" is
 *    the boot revive on the user's word, through the one revive.
 *  - FAILED (the server said no for good): a TEXT whose refusal a new send could
 *    get past offers "Send again", which writes the same words as a NEW message
 *    and takes the refused one off the phone in that transaction. A refusal that
 *    will repeat (a block, not a participant, the plan gate...) offers nothing.
 *
 * Real SQLite and the real repositories; the crypto and the transport are stubs.
 *
 * RULE FOR THIS FILE: every case traces to the two facts and two actions above.
 */
import { DomainError, sendTextMessage } from "@/core/use-cases/messages/sendMessage";
import { sendParkedNow } from "@/core/use-cases/messages/sendParkedNow";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { MessageReceiptRepository } from "@/data/repositories/MessageReceiptRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import { messageFailureNote } from "@/shared/errorMessages";
import { SEND_REFUSED, sendActionOf, sendAgainOffered } from "@/shared/sendFailure";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const ME = "me";
const PEER = "peer";
const CONV = "dm-1";

let f: LocalDbFixture;
beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});
beforeEach(async () => {
  f = await makeLocalDb();
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
       VALUES (?, 'DIRECT', 'ACTIVE', ?, 't', 't')`,
    )
    .run(CONV, ME);
});
afterEach(async () => {
  await f.close();
});

const outboxFor = (user = ME) => new OutboxRepository(f.db as never, user);

const tap = (messageId: string, over: Record<string, unknown> = {}) =>
  sendTextMessage(
    {
      conversationId: CONV,
      conversationType: "DIRECT",
      userId: ME,
      text: "the same words",
      recipientUserId: PEER,
      messageId,
      sentAt: "2026-11-04T10:00:00.000Z",
      versionId: "a".repeat(32),
      ...over,
    } as never,
    {
      db: f.db,
      encryption: {} as never,
      directCrypto: { sealForSelf: async () => "self:sealed" } as never,
      groupCrypto: { sendVersionFor: async () => 4 } as never,
      messageRepo: new MessageRepository(f.db as never),
      receiptRepo: new MessageReceiptRepository(f.db as never),
      outbox: outboxFor(),
      attachmentRepo: new AttachmentRepository(f.db as never),
    },
  );

const messageIds = () =>
  (
    f.raw.prepare(`SELECT message_id FROM messages ORDER BY message_id`).all() as {
      message_id: string;
    }[]
  ).map(r => r.message_id);
const jobKeys = () =>
  (
    f.raw.prepare(`SELECT idempotency_key FROM outbox ORDER BY idempotency_key`).all() as {
      idempotency_key: string;
    }[]
  ).map(r => r.idempotency_key);

/** The refusal the flusher records: the message FAILED, its job terminal. */
function refuse(messageId: string, reason: string) {
  f.raw
    .prepare(
      `UPDATE messages SET client_status = 'FAILED', client_failed_reason = ? WHERE message_id = ?`,
    )
    .run(reason, messageId);
  f.raw
    .prepare(
      `UPDATE outbox SET status = 'FAILED', terminal = 1, failed_reason = ? WHERE idempotency_key = ?`,
    )
    .run(`SEND_REFUSED: ${reason}`, messageId);
}

describe("which action a message offers", () => {
  const row = (over: Partial<Parameters<typeof sendActionOf>[0]>) =>
    sendActionOf({
      client_status: "FAILED",
      client_failed_reason: "rejected:CONFLICT",
      content_type: "TEXT",
      attachment_count: 0,
      is_forwarded: false,
      ...over,
    });

  it("a parked message offers Send now, whatever it carries", () => {
    expect(row({ client_status: "PARKED", client_failed_reason: null })).toBe("send-now");
    expect(row({ client_status: "PARKED", content_type: "AUDIO", attachment_count: 1 })).toBe(
      "send-now",
    );
  });

  it("a refused text a new send could get past offers Send again", () => {
    expect(row({})).toBe("send-again");
    expect(row({ client_failed_reason: SEND_REFUSED.rosterUnverified })).toBe("send-again");
    // An unknown reason is not a proof that it repeats.
    expect(row({ client_failed_reason: null })).toBe("send-again");
  });

  it("the two actions never share a state: a message offers one or the other", () => {
    expect(row({ client_status: "PARKED" })).not.toBe(row({ client_status: "FAILED" }));
  });

  it.each([
    ["not a participant", "rejected:AUTH_FORBIDDEN"],
    ["the plan gate", "rejected:TIER_GATE"],
    ["a block", SEND_REFUSED.blocked],
    ["a stopped device", SEND_REFUSED.deviceStopped],
    ["an inactive recipient", SEND_REFUSED.recipientInactive],
    ["no conversation shared", SEND_REFUSED.noSharedConversation],
    ["an unverified group chain", SEND_REFUSED.groupStateUnverified],
  ])("a refusal that repeats (%s) offers no Send again", (_name, reason) => {
    expect(sendAgainOffered(reason)).toBe(false);
    expect(row({ client_failed_reason: reason })).toBeUndefined();
  });

  it("a refusal that repeats because of the conversation is named, not silent", () => {
    expect(messageFailureNote("rejected:AUTH_FORBIDDEN")).toMatch(
      /no longer part of this conversation/,
    );
    expect(messageFailureNote("rejected:AUTH_FORBIDDEN")).toMatch(/MSG-017/);
  });

  it("attachments, voice memos and forwards keep their Not sent behaviour", () => {
    expect(row({ content_type: "AUDIO" })).toBeUndefined();
    expect(row({ content_type: "FILE" })).toBeUndefined();
    expect(row({ attachment_count: 1 })).toBeUndefined();
    expect(row({ is_forwarded: true })).toBeUndefined();
  });

  it("a message on its way or delivered offers nothing", () => {
    expect(row({ client_status: "PENDING" })).toBeUndefined();
    expect(row({ client_status: "SENT" })).toBeUndefined();
  });
});

describe("Send now: the boot revive, on the user's word", () => {
  function seedParked(messageId: string, user = ME) {
    f.raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content,
           content_type, encryption_version, sent_at, client_status)
         VALUES (?, ?, ?, 'x', 'TEXT', 4, '2026-11-04T10:00:00.000Z', 'PARKED')`,
      )
      .run(messageId, CONV, user);
    f.raw
      .prepare(
        `INSERT INTO outbox (outbox_id, op, idempotency_key, payload, status, attempts, terminal,
           user_id, next_attempt_at, failed_reason, enqueued_at)
         VALUES (?, 'message.create', ?, '{}', 'FAILED', 5, 0, ?, '2999-01-01T00:00:00.000Z', 'x', 't')`,
      )
      .run(`o-${messageId}`, messageId, user);
  }
  const state = (messageId: string) =>
    f.raw
      .prepare(
        `SELECT o.status AS job, o.attempts, o.next_attempt_at AS next, m.client_status AS msg
           FROM outbox o JOIN messages m ON m.message_id = o.idempotency_key
          WHERE m.message_id = ?`,
      )
      .get(messageId) as { job: string; attempts: number; next: string | null; msg: string };

  it("makes the parked row due, draws its message as sent again, tells the chat, kicks the flusher", async () => {
    seedParked("p1");
    const emitted: string[] = [];
    const kick = jest.fn();

    const revived = await sendParkedNow({
      outbox: outboxFor(),
      emitter: { emit: (topic: string) => void emitted.push(topic) } as never,
      kick,
    });

    // MUTATION: sendParkedNow only kicks (the row stays FAILED, nothing sends it).
    expect(revived).toBe(1);
    expect(state("p1")).toEqual({ job: "PENDING", attempts: 0, next: null, msg: "PENDING" });
    expect(emitted).toEqual(
      expect.arrayContaining([`messages_changed:${CONV}`, "messages_changed_global"]),
    );
    expect(kick).toHaveBeenCalledTimes(1);
  });

  it("leaves a refused row and another account's parked row alone", async () => {
    seedParked("p1");
    seedParked("theirs", "other");
    await tap("refused");
    refuse("refused", "rejected:CONFLICT");

    await sendParkedNow({
      outbox: outboxFor(),
      emitter: { emit: () => {} } as never,
      kick: () => {},
    });

    // MUTATION: the revive ignores `terminal` (a refused row is sent again too).
    const refusedJob = f.raw
      .prepare(`SELECT status, terminal FROM outbox WHERE idempotency_key = 'refused'`)
      .get();
    expect(refusedJob).toEqual({ status: "FAILED", terminal: 1 });
    expect(state("theirs").job).toBe("FAILED");
    expect(state("theirs").msg).toBe("PARKED");
  });

  it("is the same revive boot runs: one definition of parked", async () => {
    seedParked("p1");
    seedParked("p2");
    await outboxFor().rehydrateInflightOnBoot();
    const afterBoot = [state("p1"), state("p2")];

    await f.close();
    f = await makeLocalDb();
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
         VALUES (?, 'DIRECT', 'ACTIVE', ?, 't', 't')`,
      )
      .run(CONV, ME);
    seedParked("p1");
    seedParked("p2");
    await sendParkedNow({
      outbox: outboxFor(),
      emitter: { emit: () => {} } as never,
      kick: () => {},
    });

    expect([state("p1"), state("p2")]).toEqual(afterBoot);
  });
});

describe("Send again: the same words as a new message, once", () => {
  it("writes the new message and takes the refused one, its job and its receipts off the phone", async () => {
    await tap("old");
    refuse("old", "rejected:CONFLICT");
    expect(messageIds()).toEqual(["old"]);

    await tap("new", { replacesMessageId: "old", sentAt: "2026-11-04T10:05:00.000Z" });

    // MUTATION: the replaced row is not removed (the chat shows the words twice).
    expect(messageIds()).toEqual(["new"]);
    // MUTATION: the refused job is left behind (a terminal row nothing prunes).
    expect(jobKeys()).toEqual(["new"]);
    const receipts = f.raw.prepare(`SELECT message_id FROM message_receipts`).all();
    expect(receipts).toEqual([{ message_id: "new" }]);
    const fresh = f.raw
      .prepare(`SELECT client_status AS s, sent_at FROM messages WHERE message_id = 'new'`)
      .get();
    expect(fresh).toEqual({ s: "PENDING", sent_at: "2026-11-04T10:05:00.000Z" });
  });

  it("keeps the held ranges true: the replaced row's position is released", async () => {
    await tap("old");
    refuse("old", "rejected:CONFLICT");
    f.raw.prepare(`UPDATE messages SET created_seq = 3 WHERE message_id = 'old'`).run();
    f.raw
      .prepare(`INSERT INTO message_ranges (conversation_id, from_seq, to_seq) VALUES (?, 0, 5)`)
      .run(CONV);

    await tap("new", { replacesMessageId: "old" });

    // MUTATION: the row is deleted without releasing its position (a range that
    // claims a row that is gone).
    const ranges = f.raw
      .prepare(`SELECT from_seq, to_seq FROM message_ranges ORDER BY from_seq`)
      .all();
    expect(ranges).toEqual([
      { from_seq: 0, to_seq: 2 },
      { from_seq: 4, to_seq: 5 },
    ]);
  });

  it("is atomic: a replacement that cannot be written leaves the refused message where it was", async () => {
    await tap("old");
    refuse("old", "rejected:CONFLICT");

    // The new message's id collides with an existing row: its insert fails.
    await tap("old2");
    const failed = await tap("old2", { replacesMessageId: "old" }).catch(e => e);

    expect(failed).toHaveProperty("message");
    expect(messageIds()).toEqual(["old", "old2"]);
    expect(jobKeys()).toEqual(["old", "old2"]);
  });

  it.each([
    [
      "a message that was delivered",
      (id: string) =>
        f.raw.prepare(`UPDATE messages SET client_status = 'SENT' WHERE message_id = ?`).run(id),
    ],
    [
      "a message of someone else",
      (id: string) =>
        f.raw.prepare(`UPDATE messages SET sender_id = 'other' WHERE message_id = ?`).run(id),
    ],
    [
      "a message with an attachment",
      (id: string) =>
        f.raw
          .prepare(
            `INSERT INTO message_attachments (attachment_id, message_id, attachment_type, encrypted_file_url, uploaded_at)
             VALUES ('att', ?, 'IMAGE', '', 't')`,
          )
          .run(id),
    ],
    [
      "a job that is in flight",
      (id: string) =>
        f.raw
          .prepare(`UPDATE outbox SET status = 'INFLIGHT', terminal = 0 WHERE idempotency_key = ?`)
          .run(id),
    ],
  ])("refuses to replace %s, and writes nothing", async (_name, spoil) => {
    await tap("old");
    refuse("old", "rejected:CONFLICT");
    spoil("old");

    // MUTATION: the guard on what may be replaced is removed (Send again could
    // delete a delivered message, or someone else's).
    const refused = await tap("new", { replacesMessageId: "old" }).catch(e => e);

    expect(refused).toBeInstanceOf(DomainError);
    expect(messageIds()).toEqual(["old"]);
  });

  it("refuses to replace a message of another conversation", async () => {
    await tap("old");
    refuse("old", "rejected:CONFLICT");
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
         VALUES ('dm-2', 'DIRECT', 'ACTIVE', ?, 't', 't')`,
      )
      .run(ME);
    f.raw.prepare(`UPDATE messages SET conversation_id = 'dm-2' WHERE message_id = 'old'`).run();

    const refused = await tap("new", { replacesMessageId: "old" }).catch(e => e);

    expect((refused as DomainError).code).toBe("NOT_A_REFUSED_TEXT");
    expect(messageIds()).toEqual(["old"]);
  });
});
