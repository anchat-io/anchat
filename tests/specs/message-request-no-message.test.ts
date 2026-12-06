/**
 * A message request carries no message.
 *
 * A request is the direct conversation in PENDING_ACCEPTANCE and nothing else:
 * ComposeScreen creates it and sends nothing. The server refuses every send
 * into one (serverless/message-create, executed in message-create-sql.test.ts);
 * this is the client's half: the requester's screen offers no input, and the
 * use case every sender goes through writes nothing into a request that has
 * not been accepted — no message row, no outbox job, no red bubble that could
 * only ever fail.
 *
 * RULE FOR THIS FILE: every case traces to that one rule.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DomainError,
  MESSAGE_REQUEST_NOT_ACCEPTED,
  sendTextMessage,
} from "@/core/use-cases/messages/sendMessage";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { MessageReceiptRepository } from "@/data/repositories/MessageReceiptRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const ME = "me";
const PEER = "peer";
const SRC = join(__dirname, "..", "..", "src");

let f: LocalDbFixture;

beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});
beforeEach(async () => {
  f = await makeLocalDb();
});
afterEach(async () => {
  await f.close();
});

function conversation(id: string, type: string, status: string, createdBy: string) {
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, 't', 't')`,
    )
    .run(id, type, status, createdBy);
}

const tap = (conversationId: string, type: "DIRECT" | "GROUP", userId = ME) =>
  sendTextMessage(
    {
      conversationId,
      conversationType: type,
      userId,
      text: "hello",
      recipientUserId: type === "DIRECT" ? PEER : undefined,
      messageId: "m-1",
      sentAt: "2026-10-31T10:00:00.000Z",
      versionId: "a".repeat(32),
    } as never,
    {
      db: f.db,
      encryption: {} as never,
      directCrypto: { sealForSelf: async () => "self:sealed" } as never,
      groupCrypto: { sendVersionFor: async () => 4 } as never,
      messageRepo: new MessageRepository(f.db as never),
      receiptRepo: new MessageReceiptRepository(f.db as never),
      outbox: new OutboxRepository(f.db as never, userId),
      attachmentRepo: new AttachmentRepository(f.db as never),
    },
  );

const written = () => ({
  messages: (f.raw.prepare(`SELECT COUNT(*) AS n FROM messages`).get() as { n: number }).n,
  outbox: (f.raw.prepare(`SELECT COUNT(*) AS n FROM outbox`).get() as { n: number }).n,
});

describe("the send into a request that has not been accepted", () => {
  it("is refused by name, and writes nothing", async () => {
    conversation("req-1", "DIRECT", "PENDING_ACCEPTANCE", ME);

    // MUTATION: the check removed — the request becomes a channel on this
    // device and a red bubble when the server refuses it.
    const refused = await tap("req-1", "DIRECT").catch(e => e);

    expect(refused).toBeInstanceOf(DomainError);
    expect((refused as DomainError).code).toBe(MESSAGE_REQUEST_NOT_ACCEPTED);
    expect(written()).toEqual({ messages: 0, outbox: 0 });
  });

  it("is refused to the recipient too: nobody writes before the accept", async () => {
    conversation("req-2", "DIRECT", "PENDING_ACCEPTANCE", PEER);

    // MUTATION: the check scoped to the creator, as the server's intro gate was.
    const refused = await tap("req-2", "DIRECT").catch(e => e);

    expect((refused as DomainError).code).toBe(MESSAGE_REQUEST_NOT_ACCEPTED);
    expect(written()).toEqual({ messages: 0, outbox: 0 });
  });

  it("goes through once the request is accepted", async () => {
    conversation("dm-1", "DIRECT", "ACTIVE", ME);

    await tap("dm-1", "DIRECT");

    expect(written()).toEqual({ messages: 1, outbox: 1 });
  });

  it("holds back only a direct request: a group in the same status is not one", async () => {
    conversation("group-1", "GROUP", "PENDING_ACCEPTANCE", ME);

    // MUTATION: the type left out of the check.
    await tap("group-1", "GROUP");

    expect(written()).toEqual({ messages: 1, outbox: 1 });
  });
});

describe("the requester's screen", () => {
  const read = (path: string) => readFileSync(join(SRC, path), "utf8");
  const section = read("features/chats/components/PendingRequestSection/PendingRequestSection.tsx");

  it("offers no input while the request waits: no composer, no send handler", () => {
    // MUTATION: the intro input put back in the sender's view.
    expect(section).not.toMatch(/ChatInput|onSendMessage|onSendMultipleAttachments|hasMessages/);
    expect(section).toMatch(/Waiting for \{otherUserName\} to accept/);
  });

  it("is handed no send handler by the chat", () => {
    const chat = read("features/chats/screens/ChatScreen.tsx");
    const calls = [...chat.matchAll(/<PendingRequestSection[\s\S]*?\/>/g)].map(m => m[0]);

    expect(calls).toHaveLength(2);
    for (const call of calls) expect(call).not.toMatch(/onSendMessage|onSendMultipleAttachments/);
  });

  it("is not given a text-only composer to keep: the mode existed for the intro alone", () => {
    expect(read("ui/ChatInput/ChatInput.tsx")).not.toContain("textOnly");
  });
});
