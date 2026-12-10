/**
 * A public group's attachment reaches its row by every order its three pieces can
 * arrive in: the message (live or from the history, opened or still waiting for
 * its key), the `attachment.uploaded` stub, and the key that opens the message.
 *
 * The row is written from the message's own embed the moment the message is
 * stored, opened or not; the stub adds nothing a message does not name; the
 * open adds the file key and the fetch caps the body carried. A stub that lands
 * before its message is not kept: the message's embed, when it lands, is what
 * writes the row.
 *
 * On real SQLite, through the live apply, the history page writer and the
 * reopen writer.
 */
jest.mock("@react-native-async-storage/async-storage", () => ({}));
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => ({}) }));

import { logger } from "@/infrastructure/logger";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import { MessageOpenStateRepository } from "@/data/repositories/MessageOpenStateRepository";
import {
  applyAttachmentAdded,
  applyMessageNew,
} from "@/infrastructure/sync/applyHandlers/messages";
import { applyMessageHistoryPage } from "@/infrastructure/sync/backfillSnapshot";
import { sealReopenedBody, writeReopenedRow } from "@/infrastructure/sync/writeReopenedRow";

const GROUP = "pub-1";
const VERSION = "a".repeat(32);
const CAPS = ["cap-a.sig-a", "cap-b.sig-b"];

let db: TestDb;
beforeEach(() => {
  db = makeTestDb();
  db.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by,
         created_at, updated_at, crypto_model)
       VALUES (?, 'GROUP', 'ACTIVE', 'bob', 't', 't', 'archive')`,
    )
    .run(GROUP);
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
  jest.spyOn(logger, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  jest.restoreAllMocks();
  db.close();
});

const message = {
  message_id: "m-1",
  conversation_id: GROUP,
  sender_id: "bob",
  // An archive payload this device holds no key for yet.
  encrypted_content: JSON.stringify({ type: "archive", v: 7, key_id: "k" }),
  content_type: "IMAGE",
  metadata: JSON.stringify({
    attachments: [{ attachment_id: "att-1", attachment_type: "IMAGE", encrypted_file_url: "f-1" }],
  }),
  encryption_version: 6,
  sent_at: "2026-12-01T10:00:00.000Z",
  version_id: VERSION,
  created_seq: 5,
  server_seq: 5,
};

const stub = (attachmentId = "att-1") => ({
  attachment_id: attachmentId,
  message_id: "m-1",
  conversation_id: GROUP,
  file_id: "f-1",
  attachment_type: "IMAGE",
  created_seq: 5,
  server_seq: 6,
});

const crypto = {
  sealForSelf: async (text: string) => `anc3:${text}`,
  sealAttachmentKey: async (hex: string) => `sealed:${hex}`,
};

function deps() {
  return {
    db,
    messageRepo: new MessageRepository(db as never),
    attachmentRepo: new AttachmentRepository(db as never),
    messageOpenStateRepo: new MessageOpenStateRepository(db as never),
    addressedDevices: { record: async () => undefined },
    messageAddressedDeviceRepo: { record: async () => undefined },
    messageRetryRepo: { notePendingVersion: async () => undefined },
    receiptRepo: { upsertFromSync: async () => undefined },
    selfUserId: () => "me",
    // The key has not arrived: every open waits for it.
    groupCrypto: { open: async () => ({ ok: false, reason: "awaiting-key" }) },
    directCrypto: crypto,
    enqueueSenderKeyPull: () => undefined,
  } as never;
}

const live = () =>
  db.runInTransaction(tx =>
    applyMessageNew(deps())(message, tx as never, { server_seq: 5, server_timestamp: 1 } as never),
  );
const history = () =>
  applyMessageHistoryPage(deps(), GROUP, { messages: [message], from_seq: 1, to_seq: 5 });
const uploaded = (attachmentId?: string) =>
  db.runInTransaction(tx =>
    applyAttachmentAdded(deps())(
      stub(attachmentId),
      tx as never,
      {
        server_seq: 6,
        server_timestamp: 1,
      } as never,
    ),
  );

/** The key arrives and the waiting message opens, carrying the file's key and caps. */
async function keyArrives() {
  const sealed = await sealReopenedBody(
    { text: "", attachmentKeys: { "att-1": { key: "k-1", caps: CAPS } as never } },
    { directCrypto: crypto },
  );
  const row = await new MessageRepository(db as never).findForLanding("m-1", db.tx() as never);
  return db.runInTransaction(tx =>
    writeReopenedRow(tx as never, row!, sealed, {
      messages: new MessageRepository(db as never),
      attachments: new AttachmentRepository(db as never),
      openState: new MessageOpenStateRepository(db as never),
      addressedDevices: { record: async () => undefined },
    }),
  );
}

const attachmentRow = () =>
  db.raw
    .prepare(
      `SELECT message_id, encrypted_file_url, encryption_key, fetch_caps
         FROM message_attachments WHERE attachment_id = 'att-1'`,
    )
    .get() as Record<string, unknown> | undefined;

const opened = {
  message_id: "m-1",
  encrypted_file_url: "f-1",
  encryption_key: "sealed:k-1",
  fetch_caps: JSON.stringify({ caps: CAPS }),
};

describe.each([
  ["live", live],
  ["history", history],
])("a public group's image delivered %s before its key", (_name, deliver) => {
  it("has its row from its embed, and the stub after it is taken", async () => {
    await deliver();
    expect(attachmentRow()).toMatchObject({ message_id: "m-1", encrypted_file_url: "f-1" });
    await uploaded();
    // MUTATION: the stub refused for a message still waiting for its key.
    expect(logger.warn).not.toHaveBeenCalledWith(
      "attachments.stub_not_named_by_its_message",
      expect.anything(),
    );
    expect(await keyArrives()).toBe(true);
    // MUTATION: the reopen writes the text alone — the image stays without key and caps.
    expect(attachmentRow()).toEqual(opened);
  });

  it("has its row when the stub landed before the message", async () => {
    await uploaded();
    expect(attachmentRow()).toBeUndefined();
    await deliver();
    expect(await keyArrives()).toBe(true);
    expect(attachmentRow()).toEqual(opened);
  });

  it("refuses a stub for an id its message does not name", async () => {
    await deliver();
    await uploaded("att-other");
    expect(logger.warn).toHaveBeenCalledWith("attachments.stub_not_named_by_its_message", {
      messageId: "m-1",
      attachmentId: "att-other",
    });
    expect(
      db.raw.prepare(`SELECT 1 FROM message_attachments WHERE attachment_id = 'att-other'`).get(),
    ).toBeUndefined();
  });
});

describe("a stub for a deleted message", () => {
  /** The message as a page serves it once deleted: no body, no embed. */
  const deleted = () =>
    applyMessageHistoryPage(deps(), GROUP, {
      messages: [
        {
          ...message,
          encrypted_content: "",
          metadata: null,
          deleted_at: "2026-12-02T10:00:00.000Z",
        },
      ],
      from_seq: 1,
      to_seq: 5,
    });

  it("is moot: dropped and said, never warned as a message that does not name it", async () => {
    await deleted();
    await uploaded();
    expect(logger.info).toHaveBeenCalledWith("attachments.stub_for_deleted_message", {
      messageId: "m-1",
      attachmentId: "att-1",
    });
    // MUTATION: the deleted check dropped — every late stub of a deleted image warns.
    expect(logger.warn).not.toHaveBeenCalledWith(
      "attachments.stub_not_named_by_its_message",
      expect.anything(),
    );
    expect(attachmentRow()).toBeUndefined();
  });

  it("from another conversation still meets the ownership check", async () => {
    await deleted();
    await db.runInTransaction(tx =>
      applyAttachmentAdded(deps())(
        { ...stub(), conversation_id: "other" },
        tx as never,
        {
          server_seq: 6,
          server_timestamp: 1,
        } as never,
      ),
    );
    // MUTATION: the deleted check ahead of the conversation's — a stub naming another
    //   conversation's deleted message is passed off as moot.
    expect(logger.warn).toHaveBeenCalledWith("attachments.stub_not_named_by_its_message", {
      messageId: "m-1",
      attachmentId: "att-1",
    });
    expect(attachmentRow()).toBeUndefined();
  });
});
