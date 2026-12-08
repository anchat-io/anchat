/**
 * A read-only room of a public group, on this device: a member's send or edit
 * there writes nothing — no message, no outbox row — and is refused by name
 * (`ROOM_READ_ONLY`); the group's owner and admins post as before. The role is
 * the GROUP's: the member's own row in the room says OWNER (a legacy room row)
 * and grants nothing. A room open to members, and General, take a member's
 * send. Through the real use cases and repositories, on real SQLite.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { sendTextMessage, ROOM_READ_ONLY } from "@/core/use-cases/messages/sendMessage";
import { editMessage } from "@/core/use-cases/messages/editMessage";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { MessageReceiptRepository } from "@/data/repositories/MessageReceiptRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { ARCHIVE_ENCRYPTION_VERSION } from "@/data/crypto/v2/archiveEnvelope";

const ME = "me";
const GROUP = "g-1";
const ROOM_CONV = "rc-1";
const NOW = new Date("2026-10-28T10:00:00.000Z");

let f: LocalDbFixture;

beforeEach(async () => {
  f = await makeLocalDb();
  f.raw.exec(`
    INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
    VALUES ('${GROUP}', 'GROUP', 'ACTIVE', 'owner', 't', 't', 'archive'),
           ('${ROOM_CONV}', 'CHANNEL', 'ACTIVE', 'owner', 't', 't', 'archive');
    INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
    VALUES ('${ROOM_CONV}:${ME}', '${ROOM_CONV}', '${ME}', 'OWNER', 't', 'ACCEPTED');
    INSERT INTO group_rooms (room_id, parent_group_id, conversation_id, name, sort_order, is_default,
                             posting_admins_only, created_by, created_at, client_status, server_seq)
    VALUES ('room-1', '${GROUP}', '${ROOM_CONV}', 'Announcements', 0, 0, 1, 'owner', 't', 'SYNCED', 4);`);
});
afterEach(() => f.close());

const groupRole = (role: string, acceptance = "ACCEPTED") =>
  f.raw
    .prepare(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
       VALUES (?, ?, ?, ?, 't', ?)`,
    )
    .run(`${GROUP}:${ME}`, GROUP, ME, role, acceptance);

const ports = {
  directCrypto: {
    async sealForSelf(text: string) {
      return `self:${Buffer.from(text).toString("base64")}`;
    },
    async openAttachmentKey(sealed: string) {
      return sealed;
    },
  },
  groupCrypto: {
    async sendVersionFor() {
      return ARCHIVE_ENCRYPTION_VERSION;
    },
  },
};

const repos = () => ({
  messageRepo: new MessageRepository(f.db as never),
  receiptRepo: new MessageReceiptRepository(f.db as never),
  outbox: new OutboxRepository(f.db as never, ME),
});

const send = (conversationId = ROOM_CONV) =>
  sendTextMessage(
    {
      conversationId,
      conversationType: "GROUP",
      userId: ME,
      text: "hello",
      messageId: "m-new",
      sentAt: NOW.toISOString(),
      versionId: "a".repeat(32),
    } as never,
    {
      db: f.db,
      encryption: {} as never,
      directCrypto: ports.directCrypto as never,
      groupCrypto: ports.groupCrypto as never,
      ...repos(),
    },
  );

const messages = () => f.raw.prepare(`SELECT message_id FROM messages`).all();
const outboxRows = () => f.raw.prepare(`SELECT op FROM outbox`).all();

describe("a send into a read-only room", () => {
  test("by a member of the group writes nothing and is refused by name", async () => {
    groupRole("MEMBER");

    // MUTATION: the use case's check removed — a message and its outbox row are
    // written, and the server refuses them for good: a red bubble.
    // MUTATION: the room's own participant row read for the role — its OWNER
    // row lets the member post.
    await expect(send()).rejects.toMatchObject({ name: "DomainError", code: ROOM_READ_ONLY });
    expect(messages()).toEqual([]);
    expect(outboxRows()).toEqual([]);
  });

  test("by a member whose admin row is still pending writes nothing", async () => {
    groupRole("ADMIN", "PENDING");

    await expect(send()).rejects.toMatchObject({ code: ROOM_READ_ONLY });
    expect(messages()).toEqual([]);
  });

  test.each([["OWNER"], ["ADMIN"]])("by the group's %s is queued", async role => {
    groupRole(role);

    await send();

    expect(messages()).toEqual([{ message_id: "m-new" }]);
    expect(outboxRows()).toEqual([{ op: "message.create" }]);
  });

  test("a room open to members, and General, take a member's send", async () => {
    groupRole("MEMBER");
    f.raw.exec(`UPDATE group_rooms SET posting_admins_only = 0`);

    await send();
    expect(messages()).toEqual([{ message_id: "m-new" }]);

    // General is the group itself: no room row, nothing to close.
    f.raw.exec(
      `DELETE FROM messages; DELETE FROM outbox; UPDATE group_rooms SET posting_admins_only = 1`,
    );
    await send(GROUP);
    expect(messages()).toEqual([{ message_id: "m-new" }]);
  });
});

describe("an edit in a read-only room", () => {
  beforeEach(() => {
    f.raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, content_type,
                               encryption_version, sent_at, client_status, server_seq, created_seq, version_id)
         VALUES ('m-own', ?, ?, 'OLD', 'TEXT', ?, ?, 'SENT', 3, 3, 'v0')`,
      )
      .run(
        ROOM_CONV,
        ME,
        ARCHIVE_ENCRYPTION_VERSION,
        new Date(NOW.getTime() - 60_000).toISOString(),
      );
  });
  const edit = () =>
    editMessage(
      { messageId: "m-own", newText: "NEW", userId: ME, conversationType: "GROUP" },
      {
        db: f.db,
        messageRepo: new MessageRepository(f.db as never),
        outbox: new OutboxRepository(f.db as never, ME),
        directCrypto: ports.directCrypto as never,
        groupCrypto: ports.groupCrypto as never,
        now: () => NOW,
      },
    );
  const body = () =>
    (
      f.raw.prepare(`SELECT encrypted_content FROM messages WHERE message_id = 'm-own'`).get() as {
        encrypted_content: string;
      }
    ).encrypted_content;

  test("of a member's own message is refused and leaves it as it was", async () => {
    groupRole("MEMBER");

    // MUTATION: the edit's check removed — the new text is written and queued,
    // and the server refuses it for good.
    await expect(edit()).rejects.toMatchObject({ code: ROOM_READ_ONLY });
    expect(body()).toBe("OLD");
    expect(outboxRows()).toEqual([]);
  });

  test("by the group's admin is written and queued", async () => {
    groupRole("ADMIN");

    await edit();

    expect(body()).not.toBe("OLD");
    expect(outboxRows()).toEqual([{ op: "message.edit" }]);
  });
});
