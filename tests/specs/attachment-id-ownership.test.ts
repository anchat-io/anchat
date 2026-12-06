/**
 * An attachment row belongs to the message that first named it. `attachment_id` is chosen by the sender and travels in the
 * message's embedded metadata; the upsert conflicted on it alone, so any member
 * could send a message naming another member's attachment id and have the
 * receiver's row for THAT message rewritten with their own file, key and
 * thumbnail: the other member's message then showed the sender's media.
 *
 * On real SQLite, through the writer every delivery path uses
 * (`applyEmbeddedAttachments`: live apply, history, snapshot backfill, reopen).
 */
import { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import {
  applyAttachmentAdded,
  applyAttachmentFreed,
  applyEmbeddedAttachments,
} from "@/infrastructure/sync/applyHandlers/messages";
import { logger } from "@/infrastructure/logger";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

let f: LocalDbFixture;
let repo: AttachmentRepository;
beforeEach(async () => {
  f = await makeLocalDb();
  repo = new AttachmentRepository(f.db as never);
});
afterEach(async () => {
  await f.close();
});

const AT = "2026-10-16T10:00:00.000Z";

function message(id: string, sender: string) {
  f.raw
    .prepare(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
       VALUES (?, 'conv-1', ?, 'x', ?)`,
    )
    .run(id, sender, AT);
}

const embed = (attachmentId: string, cid: string, key: string, thumb: string) =>
  JSON.stringify({
    attachments: [
      {
        attachment_id: attachmentId,
        attachment_type: "IMAGE",
        encrypted_file_url: cid,
        encryption_key: key,
        thumbnail_url: thumb,
      },
    ],
  });

/** The keys a message's sealed body carried for att-1, its file's name with them
 *  (the descriptor carries no name). Sealing is the identity. */
const bodyKeys = (cid: string, key: string) => ({
  values: { "att-1": { key, name: `${cid}.jpg` } },
  seal: async (hex: string) => hex,
});

const row = (attachmentId: string) =>
  f.raw
    .prepare(
      `SELECT message_id, encrypted_file_url, encryption_key, thumbnail_url, file_name
         FROM message_attachments WHERE attachment_id = ?`,
    )
    .get(attachmentId);

describe("an attachment id another message holds", () => {
  it("does not rewrite that message's attachment", async () => {
    message("msg-alice", "alice");
    message("msg-mallory", "mallory");
    await f.db.runInTransaction(tx =>
      applyEmbeddedAttachments(
        repo,
        "msg-alice",
        embed("att-1", "QmAlice", "k-alice", "QmAliceT"),
        AT,
        1,
        tx,
        bodyKeys("QmAlice", "k-alice"),
      ),
    );

    // Mallory names Alice's attachment id in a message of his own.
    await f.db.runInTransaction(tx =>
      applyEmbeddedAttachments(
        repo,
        "msg-mallory",
        embed("att-1", "QmMallory", "k-mallory", "QmMalloryT"),
        AT,
        2,
        tx,
        bodyKeys("QmMallory", "k-mallory"),
      ),
    );

    expect(row("att-1")).toEqual({
      message_id: "msg-alice",
      encrypted_file_url: "QmAlice",
      encryption_key: "k-alice",
      thumbnail_url: "QmAliceT",
      file_name: "QmAlice.jpg",
    });
  });

  it("names the refusal instead of passing it as written", async () => {
    // MUTATION: dropping the rowsAffected check reports "written" for a row
    // that was not touched.
    message("msg-alice", "alice");
    message("msg-mallory", "mallory");
    const base = {
      attachment_type: "IMAGE" as const,
      file_name: null,
      encryption_key: null,
      file_size: null,
      mime_type: null,
      thumbnail_url: null,
      metadata: null,
      uploaded_at: AT,
      file_hash: null,
      server_seq: 1,
    };
    const first = await f.db.runInTransaction(tx =>
      repo.upsertFromSync(
        {
          ...base,
          attachment_id: "att-1",
          message_id: "msg-alice",
          encrypted_file_url: "QmAlice",
        },
        tx,
      ),
    );
    const second = await f.db.runInTransaction(tx =>
      repo.upsertFromSync(
        {
          ...base,
          attachment_id: "att-1",
          message_id: "msg-mallory",
          encrypted_file_url: "QmMallory",
        },
        tx,
      ),
    );
    expect([first, second]).toEqual(["written", "held-by-another-message"]);
  });
});

describe("the same message delivered again", () => {
  it("still fills in its own row, whichever copy lands first", async () => {
    // The keyless `attachment.uploaded` stub, then the message's own embed:
    // the second must complete the first (the reason the upsert merges).
    // MUTATION: a WHERE that refused every conflict would leave the stub.
    message("msg-alice", "alice");
    await f.db.runInTransaction(tx =>
      repo.upsertFromSync(
        {
          attachment_id: "att-1",
          message_id: "msg-alice",
          attachment_type: "IMAGE",
          file_name: null,
          encrypted_file_url: "QmAlice",
          encryption_key: null,
          file_size: null,
          mime_type: null,
          thumbnail_url: null,
          metadata: null,
          uploaded_at: AT,
          file_hash: null,
          server_seq: 1,
        },
        tx,
      ),
    );
    await f.db.runInTransaction(tx =>
      applyEmbeddedAttachments(
        repo,
        "msg-alice",
        embed("att-1", "QmAlice", "k-alice", "QmAliceT"),
        AT,
        1,
        tx,
      ),
    );
    expect(row("att-1")).toMatchObject({
      message_id: "msg-alice",
      encryption_key: "k-alice",
      thumbnail_url: "QmAliceT",
    });
  });
});

/** Alice's attachment, stored for her message; Mallory has a message too. */
async function aliceHoldsAtt1() {
  message("msg-alice", "alice");
  message("msg-mallory", "mallory");
  await f.db.runInTransaction(tx =>
    applyEmbeddedAttachments(
      repo,
      "msg-alice",
      embed("att-1", "QmAlice", "k-alice", "QmAliceT"),
      AT,
      1,
      tx,
    ),
  );
}

function warnings(): string[] {
  const seen: string[] = [];
  jest.spyOn(logger, "warn").mockImplementation(((event: string) => {
    seen.push(event);
  }) as never);
  return seen;
}
afterEach(() => jest.restoreAllMocks());

let self: string | null = null;
const deps = () => ({ attachmentRepo: repo, selfUserId: () => self }) as never;
beforeEach(() => {
  self = null;
});
const event = { seq: 9, server_timestamp: 1760000000000 } as never;

describe("attachment.freed", () => {
  const unpinnedAt = (attachmentId: string) =>
    (
      f.raw
        .prepare(`SELECT unpinned_at FROM message_attachments WHERE attachment_id = ?`)
        .get(attachmentId) as { unpinned_at: number | null } | undefined
    )?.unpinned_at;

  it("frees only the attachment of the message it names", async () => {
    // Freed from storage by Mallory, naming Alice's id with his message: on
    // every receiver this erased Alice's attachment.
    // MUTATION: marking by the id alone marks it.
    await aliceHoldsAtt1();
    const warned = warnings();
    await f.db.runInTransaction(tx =>
      applyAttachmentFreed(deps())(
        { attachment_id: "att-1", message_id: "msg-mallory" },
        tx,
        event,
      ),
    );
    expect(row("att-1")).toMatchObject({ message_id: "msg-alice" });
    expect(unpinnedAt("att-1")).toBeNull();
    expect(warned).toEqual(["attachments.id_held_by_another_message"]);
  });

  it("marks its own message's attachment released and KEEPS the row", async () => {
    // The row used to be deleted, so "the network let go" and "this device
    // never had it" were the same bytes. MUTATION: deleting the row again.
    await aliceHoldsAtt1();
    await f.db.runInTransaction(tx =>
      applyAttachmentFreed(deps())({ attachment_id: "att-1", message_id: "msg-alice" }, tx, event),
    );
    expect(row("att-1")).toMatchObject({
      message_id: "msg-alice",
      encrypted_file_url: "QmAlice",
    });
    expect(unpinnedAt("att-1")).toBe(1760000000000);
  });

  it("announces storage_changed for the SENDER's own release — the Storage card re-reads — and for no one else's", async () => {
    // The card follows a background clearing file by file. A recipient's card
    // has nothing to re-read, and a clear of thousands must not make every
    // recipient re-read thousands of times.
    // MUTATION: announced for every release (or never).
    await aliceHoldsAtt1();
    const heard: string[] = [];
    f.emitter.on("storage_changed", () => heard.push("storage_changed"));
    const free = async () => {
      await f.db.runInTransaction(tx =>
        applyAttachmentFreed(deps())(
          { attachment_id: "att-1", message_id: "msg-alice" },
          tx,
          event,
        ),
      );
      await new Promise(r => setImmediate(r));
    };

    self = "bob"; // a recipient: marks the row released, announces nothing
    await free();
    expect(heard).toEqual([]);

    // The sender, whose row is already marked released (the device that tapped
    // "Free up space" marked it at the tap): the release changes nothing in the
    // row, and the number the card shows moved all the same.
    self = "alice";
    await free();
    expect(heard).toEqual(["storage_changed"]);
  });

  it("a replay does not move the time", async () => {
    await aliceHoldsAtt1();
    const free = (at: number) =>
      f.db.runInTransaction(tx =>
        applyAttachmentFreed(deps())({ attachment_id: "att-1", message_id: "msg-alice" }, tx, {
          seq: 9,
          server_timestamp: at,
        } as never),
      );
    await free(1760000000000);
    await free(1770000000000);
    expect(unpinnedAt("att-1")).toBe(1760000000000);
  });

  it("a message delivered again after the release does not bring the file back to life", async () => {
    // A history page, a snapshot or the owed queue re-delivers the message and
    // its embedded descriptors. The row used to be gone by then, so the upsert
    // recreated it as pinned.
    // MUTATION: unpinned_at in the upsert's update list (or the row deleted).
    await aliceHoldsAtt1();
    await f.db.runInTransaction(tx =>
      applyAttachmentFreed(deps())({ attachment_id: "att-1", message_id: "msg-alice" }, tx, event),
    );
    await f.db.runInTransaction(tx =>
      applyEmbeddedAttachments(
        repo,
        "msg-alice",
        embed("att-1", "QmAlice", "k-alice", "QmAliceT"),
        AT,
        3,
        tx,
      ),
    );
    expect(unpinnedAt("att-1")).toBe(1760000000000);
  });

  it("frees nothing for an event that does not name its message", async () => {
    await aliceHoldsAtt1();
    const warned = warnings();
    await f.db.runInTransaction(tx =>
      applyAttachmentFreed(deps())({ attachment_id: "att-1" }, tx, event),
    );
    expect(row("att-1")).toMatchObject({ message_id: "msg-alice" });
    expect(unpinnedAt("att-1")).toBeNull();
    expect(warned).toEqual(["attachments.freed_without_message"]);
  });
});

describe("the other writers", () => {
  it("the attachment.uploaded stub leaves another message's row and says so", async () => {
    await aliceHoldsAtt1();
    const warned = warnings();
    await f.db.runInTransaction(tx =>
      applyAttachmentAdded(deps())(
        { attachment_id: "att-1", message_id: "msg-mallory", file_id: "QmMallory" },
        tx,
        event,
      ),
    );
    expect(row("att-1")).toMatchObject({
      message_id: "msg-alice",
      encrypted_file_url: "QmAlice",
    });
    expect(warned).toEqual(["attachments.id_held_by_another_message"]);
  });

  it("the sender's own insert does not take another message's row", async () => {
    // MUTATION: dropping the WHERE on insertLocal lets it rewrite the URL.
    await aliceHoldsAtt1();
    await f.db.runInTransaction(tx =>
      repo.insertLocal(
        {
          attachment_id: "att-1",
          message_id: "msg-mallory",
          attachment_type: "IMAGE",
          file_name: null,
          encrypted_file_url: "QmMallory",
          encryption_key: null,
          file_size: null,
          mime_type: null,
          thumbnail_url: null,
          metadata: null,
          uploaded_at: AT,
          file_hash: null,
          client_local_path: null,
          client_upload_status: "UPLOADED",
        },
        tx,
      ),
    );
    expect(row("att-1")).toMatchObject({
      message_id: "msg-alice",
      encrypted_file_url: "QmAlice",
    });
  });

  it("materialises nothing for an id that is not a string", async () => {
    // String(5) would make "5" an id the server never claimed.
    message("msg-mallory", "mallory");
    const numeric = JSON.stringify({
      attachments: [{ attachment_id: 5, attachment_type: "IMAGE", encrypted_file_url: "QmM" }],
    });
    await f.db.runInTransaction(tx =>
      applyEmbeddedAttachments(repo, "msg-mallory", numeric, AT, 2, tx),
    );
    expect(row("5")).toBeUndefined();
  });
});

describe("the attachment.uploaded stub", () => {
  it("writes nothing for an id its message does not name", async () => {
    // A member raising the event for another message's id ahead of it, on a
    // device that pages history backwards.
    // MUTATION: dropping the `named` check writes the stub.
    message("msg-mallory", "mallory");
    const warned = warnings();
    await f.db.runInTransaction(tx =>
      applyAttachmentAdded(deps())(
        {
          attachment_id: "att-alice",
          message_id: "msg-mallory",
          conversation_id: "conv-1",
          file_id: "QmM",
        },
        tx,
        event,
      ),
    );
    expect(row("att-alice")).toBeUndefined();
    expect(warned).toEqual(["attachments.stub_not_named_by_its_message"]);
  });

  it("writes nothing before its message is here", async () => {
    await f.db.runInTransaction(tx =>
      applyAttachmentAdded(deps())(
        {
          attachment_id: "att-1",
          message_id: "msg-later",
          conversation_id: "conv-1",
          file_id: "QmL",
        },
        tx,
        event,
      ),
    );
    expect(row("att-1")).toBeUndefined();
  });

  it("writes nothing when the event names another conversation", async () => {
    // MUTATION: dropping the conversation check writes the stub.
    f.raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, metadata)
         VALUES ('msg-alice', 'conv-1', 'alice', 'x', ?, ?)`,
      )
      .run(AT, JSON.stringify({ attachments: [{ attachment_id: "att-1" }] }));
    await f.db.runInTransaction(tx =>
      applyAttachmentAdded(deps())(
        {
          attachment_id: "att-1",
          message_id: "msg-alice",
          conversation_id: "conv-other",
          file_id: "QmX",
        },
        tx,
        event,
      ),
    );
    expect(row("att-1")).toBeUndefined();
  });

  it("writes the stub for an id its own message names", async () => {
    f.raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, metadata)
         VALUES ('msg-alice', 'conv-1', 'alice', 'x', ?, ?)`,
      )
      .run(AT, JSON.stringify({ attachments: [{ attachment_id: "att-1" }] }));
    await f.db.runInTransaction(tx =>
      applyAttachmentAdded(deps())(
        {
          attachment_id: "att-1",
          message_id: "msg-alice",
          conversation_id: "conv-1",
          file_id: "QmA",
        },
        tx,
        event,
      ),
    );
    expect(row("att-1")).toMatchObject({
      message_id: "msg-alice",
      encrypted_file_url: "QmA",
    });
  });
});
