/**
 * The user actions of a PRIVATE group enqueue `grp.*` rows and nothing else; a PUBLIC
 * group's keep their server ops (`privateGroup.ts`). On real SQLite, in the
 * one local transaction each use case opens.
 */
import { sendTextMessage } from "@/core/use-cases/messages/sendMessage";
import { editMessage } from "@/core/use-cases/messages/editMessage";
import { deleteMessage, deleteMessages } from "@/core/use-cases/messages/deleteMessage";
import { toggleReaction } from "@/core/use-cases/messages/reactions";
import { pinMessage } from "@/core/use-cases/messages/pins";
import { markAsRead } from "@/core/use-cases/messages/markAsRead";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { MessageReceiptRepository } from "@/data/repositories/MessageReceiptRepository";
import { MessageReactionRepository } from "@/data/repositories/MessageReactionRepository";
import { MessagePinRepository } from "@/data/repositories/MessagePinRepository";
import { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const ME = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const PRIVATE = "33333333-3333-4333-8333-333333333333";
const PUBLIC = "44444444-4444-4444-8444-444444444444";
const SENT_AT = "2026-10-28T10:00:00.000Z";
const VERSION = "a".repeat(32);

let f: LocalDbFixture;
beforeEach(async () => {
  f = await makeLocalDb();
  for (const [id, model] of [
    [PRIVATE, "sender-keys"],
    [PUBLIC, "archive"],
  ] as const) {
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
         VALUES (?, 'GROUP', 'ACTIVE', ?, 't', 't', ?)`,
      )
      .run(id, ME, model);
    for (const user of [ME, OTHER]) {
      f.raw
        .prepare(
          `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at, acceptance_status, role)
           VALUES (?, ?, ?, 't', 'ACCEPTED', 'MEMBER')`,
        )
        .run(`p-${id}-${user}`, id, user);
    }
  }
});
afterEach(async () => {
  await f.close();
});

const own = {
  async sealForSelf(text: string) {
    return `self:${text}`;
  },
  async openOwn() {
    return { text: "" };
  },
};
const repos = () => ({
  messageRepo: new MessageRepository(f.db as never),
  receiptRepo: new MessageReceiptRepository(f.db as never),
  reactionRepo: new MessageReactionRepository(f.db as never),
  pinRepo: new MessagePinRepository(f.db as never),
  outbox: new OutboxRepository(f.db as never, ME),
  attachmentRepo: new AttachmentRepository(f.db as never),
  participantRepo: new ConversationParticipantRepository(f.db as never),
});
const groupCrypto = { sendVersionFor: async () => 5 };

const send = (conversationId: string, messageId: string) =>
  sendTextMessage(
    {
      conversationId,
      conversationType: "GROUP",
      userId: ME,
      text: "hello",
      messageId,
      sentAt: SENT_AT,
      versionId: VERSION,
    } as never,
    {
      db: f.db,
      encryption: {} as never,
      directCrypto: own as never,
      groupCrypto,
      ...repos(),
    } as never,
  );

const ops = (conversationId: string): string[] =>
  (
    f.raw
      .prepare(`SELECT op FROM outbox WHERE conversation_id = ? ORDER BY rowid`)
      .all(conversationId) as Array<{ op: string }>
  ).map(r => r.op);

describe("a private group's taps are grp.* rows", () => {
  it("a send is grp.send and never message.create; a public one the reverse", async () => {
    await send(PRIVATE, "m-private");
    await send(PUBLIC, "m-public");
    // MUTATION: the private branch removed from sendMessage -> message.create here.
    expect(ops(PRIVATE)).toEqual(["grp.send"]);
    expect(ops(PUBLIC)).toEqual(["message.create"]);
  });

  it("edit, react, pin and delete follow the same split", async () => {
    for (const [conv, tag] of [
      [PRIVATE, "p"],
      [PUBLIC, "q"],
    ] as const) {
      const id = `m-${tag}`;
      f.raw
        .prepare(
          `INSERT INTO messages (message_id, conversation_id, sender_id, content_type, encrypted_content, client_status, created_seq, sent_at)
           VALUES (?, ?, ?, 'TEXT', 'x', 'SENT', 10, ?)`,
        )
        .run(id, conv, ME, new Date().toISOString());
      const r = repos();
      await editMessage(
        {
          messageId: id,
          userId: ME,
          newText: "e",
          conversationType: "GROUP",
          versionId: "b".repeat(32),
        } as never,
        { db: f.db, directCrypto: own as never, groupCrypto, ...r } as never,
      );
      await toggleReaction(
        { messageId: id, conversationId: conv, userId: ME, emoji: "👍" } as never,
        { db: f.db, ...r } as never,
      );
      await pinMessage({ messageId: id, conversationId: conv, userId: ME }, { db: f.db, ...r });
    }
    const pOps = ops(PRIVATE);
    // MUTATION: a tap left on its server op shows up in the private list.
    expect(pOps).toEqual(expect.arrayContaining(["grp.edit", "grp.react", "grp.pin"]));
    expect(pOps.filter(o => !o.startsWith("grp."))).toEqual([]);
    expect(ops(PUBLIC).filter(o => o.startsWith("grp."))).toEqual([]);
  });

  it("reading names the authors of the span, and only them", async () => {
    f.raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, content_type, encrypted_content, client_status, created_seq, sent_at)
         VALUES ('m-in', ?, ?, 'TEXT', 'x', 'SENT', 50, 't')`,
      )
      .run(PRIVATE, OTHER);
    await markAsRead(
      { conversationId: PRIVATE, userId: ME } as never,
      {
        db: f.db,
        ...repos(),
      } as never,
    );
    const row = f.raw
      .prepare(`SELECT op, payload FROM outbox WHERE conversation_id = ?`)
      .get(PRIVATE) as { op: string; payload: string };
    expect(row.op).toBe("grp.receipt");
    expect(JSON.parse(row.payload).authors).toEqual([OTHER]);
  });

  it("a delete of a sent private message is grp.delete", async () => {
    f.raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, content_type, encrypted_content, client_status, created_seq, sent_at)
         VALUES ('m-d', ?, ?, 'TEXT', 'x', 'SENT', 10, 't')`,
      )
      .run(PRIVATE, ME);
    await deleteMessage(
      { messageId: "m-d", userId: ME, userRole: "MEMBER" } as never,
      { db: f.db, ...repos(), discardSealed: async () => undefined } as never,
    );
    expect(ops(PRIVATE)).toContain("grp.delete");
  });
});

/**
 * A write about a private group's message waits for its `grp.send` while that is on its way
 * (`pendingCreateJobOf`), as a DM's waits for its `dm.send`: the delete, the edit, the
 * reaction and the pin are its children. Its re-addresses to owed members count too: an owed
 * member is never sent a message after its delete.
 */
describe("a write about an unsent private group message follows its send", () => {
  const row = (where: string, ...args: string[]) =>
    f.raw
      .prepare(`SELECT outbox_id, op, parent_outbox_id, payload FROM outbox WHERE ${where}`)
      .all(...args) as Array<{
      outbox_id: string;
      op: string;
      parent_outbox_id: string | null;
      payload: string;
    }>;
  /** Sent and planned (a position drawn): no longer taken back, still on its way. */
  const sendPlanned = async (messageId: string) => {
    await send(PRIVATE, messageId);
    f.raw
      .prepare(
        `UPDATE outbox SET payload = json_set(payload, '$.position', 10), status = 'INFLIGHT'
          WHERE op = 'grp.send' AND idempotency_key = ?`,
      )
      .run(messageId);
    // Within the edit window (the send's fixed clock is long past it).
    f.raw
      .prepare(`UPDATE messages SET sent_at = ? WHERE message_id = ?`)
      .run(new Date().toISOString(), messageId);
    return row(`op = 'grp.send' AND idempotency_key = ?`, messageId)[0].outbox_id;
  };
  const del = (messageId: string) =>
    deleteMessage(
      { messageId, userId: ME, userRole: "MEMBER" } as never,
      { db: f.db, ...repos(), discardSealed: async () => undefined } as never,
    );

  it("the delete, edit, reaction and pin are children of the send", async () => {
    const sendId = await sendPlanned("m-u");
    const r = repos();
    await editMessage(
      {
        messageId: "m-u",
        userId: ME,
        newText: "e",
        conversationType: "GROUP",
        versionId: "b".repeat(32),
      } as never,
      { db: f.db, directCrypto: own as never, groupCrypto, ...r } as never,
    );
    await toggleReaction(
      { messageId: "m-u", conversationId: PRIVATE, userId: ME, emoji: "👍" } as never,
      { db: f.db, ...r } as never,
    );
    await pinMessage({ messageId: "m-u", conversationId: PRIVATE, userId: ME }, { db: f.db, ...r });
    await del("m-u");
    // MUTATION: `grp.send` left out of `pendingCreateJobOf` — each of these has no parent and
    // may land before the message it is about.
    const children = row(`op IN ('grp.edit','grp.react','grp.pin','grp.delete')`);
    expect(children.map(c => c.op).sort()).toEqual([
      "grp.delete",
      "grp.edit",
      "grp.pin",
      "grp.react",
    ]);
    for (const c of children) expect(c.parent_outbox_id).toBe(sendId);
  });

  it("a delete waits for a re-address still on its way, after the first send settled", async () => {
    await sendPlanned("m-r");
    f.raw.prepare(`UPDATE outbox SET status = 'SYNCED' WHERE op = 'grp.send'`).run();
    f.raw.prepare(`UPDATE messages SET client_status = 'SENT' WHERE message_id = 'm-r'`).run();
    const outbox = new OutboxRepository(f.db as never, ME);
    const readdress = await f.db.runInTransaction(tx =>
      outbox.enqueue(tx, {
        op: "grp.send",
        idempotency_key: `readdress:m-r:${VERSION}:${OTHER}`,
        conversation_id: PRIVATE,
        payload: { message_id: "m-r", conversation_id: PRIVATE, position: 10, readdressed: true },
      }),
    );
    // A re-address of ANOTHER message whose id shares the prefix is not this message's.
    await f.db.runInTransaction(tx =>
      outbox.enqueue(tx, {
        op: "grp.send",
        idempotency_key: `readdress:m-r2:${VERSION}:${OTHER}`,
        conversation_id: PRIVATE,
        payload: { message_id: "m-r2", conversation_id: PRIVATE, position: 11, readdressed: true },
      }),
    );
    await del("m-r");
    // MUTATION: the re-addresses not read — the delete has no parent, and the owed member may
    // be sent the message after its delete.
    expect(row(`op = 'grp.delete'`)[0].parent_outbox_id).toBe(readdress.outbox_id);
  });

  it("a bulk delete chains each message still on its way, and batches the rest", async () => {
    const sendId = await sendPlanned("m-b1");
    f.raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, content_type, encrypted_content, client_status, created_seq, sent_at)
         VALUES ('m-b2', ?, ?, 'TEXT', 'x', 'SENT', 11, 't')`,
      )
      .run(PRIVATE, ME);
    await deleteMessages(
      {
        conversationId: PRIVATE,
        messageIds: ["m-b1", "m-b2"],
        userId: ME,
        userRole: "MEMBER",
      } as never,
      { db: f.db, ...repos(), discardSealed: async () => undefined } as never,
    );
    // MUTATION: every id batched with no parent — the delete of m-b1 overtakes its send.
    const dels = row(`op = 'grp.delete'`).map(d => ({
      parent: d.parent_outbox_id,
      ids: JSON.parse(d.payload).message_ids,
    }));
    expect(dels).toEqual(
      expect.arrayContaining([
        { parent: sendId, ids: ["m-b1"] },
        { parent: null, ids: ["m-b2"] },
      ]),
    );
    expect(dels).toHaveLength(2);
  });
});
