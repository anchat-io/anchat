/**
 * A DM's files end to end on this device, on real SQLite: the
 * tap queues the upload with the `dm.send` as its child; the upload CLAIMS each
 * file as its uploader, naming no message and no conversation, as a step of its
 * own job before it completes (the claim before the message that
 * reveals it), then completes INTO the message row (the plan seals the content
 * ids inside the message); a delete for everyone releases the uploader's files
 * after the delete is deposited; a message taken back before its plan releases
 * what its job claimed. The order and the release rule end to end:
 * `file-claim-before-send.test.ts`.
 *
 * The storage calls are faked at the upload's port; what is real is every row
 * the outbox and the message keep.
 */
import { sendTextMessage } from "@/core/use-cases/messages/sendMessage";
import { deleteMessage } from "@/core/use-cases/messages/deleteMessage";
import {
  isStorageNotFound,
  markDirectFileReleased,
} from "@/core/use-cases/attachments/directFileReleased";
import {
  runQueuedUpload,
  type QueuedUploadDeps,
} from "@/core/use-cases/attachments/runQueuedUpload";
import { dmContentPlanners } from "@/core/use-cases/dm/registrations";
import { readDmEvent } from "@/data/crypto/v2/dmEvent";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { MessageReceiptRepository } from "@/data/repositories/MessageReceiptRepository";
import { MessageReactionRepository } from "@/data/repositories/MessageReactionRepository";
import { MessagePinRepository } from "@/data/repositories/MessagePinRepository";
import { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { logger } from "@/infrastructure/logger";
import { thumbnailClaimIdOf } from "@/data/crypto/v2/thumbnailClaim";
import { sealedFileSize } from "@/data/crypto/core/files";
import type { OutboxRow } from "@/infrastructure/sync/types";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const ME = "11111111-1111-4111-8111-111111111111";
const PEER = "22222222-2222-4222-8222-222222222222";
const DM = "33333333-3333-4333-8333-333333333333";
const NOW_MS = Date.parse("2026-10-28T10:00:05.000Z");
const CID = "0123456789abcdef0123456789abcdef";

let f: LocalDbFixture;
/** The claim calls the upload job made, in order (a step of the job, never a row). */
let claimed: Array<{ idempotencyKey: string; payload: Record<string, unknown> }>;

beforeEach(async () => {
  f = await makeLocalDb();
  claimed = [];
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
       VALUES (?, 'DIRECT', 'ACTIVE', ?, 't', 't')`,
    )
    .run(DM, ME);
  for (const user of [ME, PEER]) {
    f.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at)
         VALUES (?, ?, ?, 't')`,
      )
      .run(`p-${user}`, DM, user);
  }
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
});
afterEach(async () => {
  jest.restoreAllMocks();
  await f.close();
});

const own = {
  async sealForSelf(text: string, linkPreview?: unknown, attachmentKeys?: unknown) {
    return `self:${Buffer.from(JSON.stringify({ text, linkPreview, attachmentKeys })).toString("base64")}`;
  },
  async openOwn(sealed: string) {
    return JSON.parse(Buffer.from(sealed.slice(5), "base64").toString());
  },
  async openAttachmentKey(sealed: string) {
    return sealed.replace("sealed-", "");
  },
};

const repos = () => ({
  messageRepo: new MessageRepository(f.db as never),
  receiptRepo: new MessageReceiptRepository(f.db as never),
  reactionRepo: new MessageReactionRepository(f.db as never),
  pinRepo: new MessagePinRepository(f.db as never),
  outbox: new OutboxRepository(f.db as never, ME),
  attachmentRepo: new AttachmentRepository(f.db as never),
});

const tapImage = () =>
  sendTextMessage(
    {
      conversationId: DM,
      conversationType: "DIRECT",
      recipientUserId: PEER,
      userId: ME,
      text: "",
      messageId: "m-1",
      sentAt: "2026-10-28T10:00:00.000Z",
      versionId: "a".repeat(32),
      contentType: "IMAGE",
      attachments: [
        {
          attachment_type: "IMAGE",
          attachment_id: "att-1",
          local_uri: "file:///own/att-1.jpg",
          has_thumbnail: false,
          encryption_key: "sealed-" + "ab".repeat(32),
          file_size: 1000,
          file_hash: "hash",
          mime_type: "image/jpeg",
          metadata: { width: 10, height: 20, filename: "att-1.jpg" },
        },
      ],
    } as never,
    { db: f.db, encryption: {} as never, directCrypto: own as never, ...repos() },
  );

function uploadDeps(): QueuedUploadDeps {
  const r = repos();
  return {
    db: f.db,
    outbox: r.outbox,
    attachments: r.attachmentRepo,
    messageRepo: r.messageRepo,
    upload: async () => ({ fileId: CID, thumbnailFileId: null }),
    sessionAccount: () => ME,
    reserve: async () => {},
    claim: async request => {
      claimed.push(request);
    },
    sealedBytesOf: plain => plain + 89,
    // The real wiring's derivation, over the key the row's seal opens to; the sealed OBJECT's
    // size (never the framed upload body's), here a real 7 311-byte thumbnail's.
    thumbnailObjectOf: async input => ({
      claimId: thumbnailClaimIdOf(await own.openAttachmentKey(input.sealedThumbnailKey)),
      sealedBytes: THUMB_SEALED,
    }),
    caps: {
      mintCaps: async input => ({
        caps: [`cap${input.fileId}.mac`],
      }),
      openOwnCopy: sealed => own.openOwn(sealed),
      sealOwnCopy: body => own.sealForSelf(body.text, body.linkPreview, body.attachmentKeys),
    },
    discardSealed: async () => {},
    deleteStoredFiles: async () => {},
    rememberSentCopy: async () => {},
  } as QueuedUploadDeps;
}

const job = (op: string): OutboxRow | undefined =>
  f.raw.prepare(`SELECT * FROM outbox WHERE op = ? ORDER BY rowid DESC LIMIT 1`).get(op) as never;
const ops = () =>
  (f.raw.prepare(`SELECT op FROM outbox ORDER BY rowid`).all() as Array<{ op: string }>).map(
    r => r.op,
  );

const upload = () =>
  runQueuedUpload(
    { row: job("attachment.upload")!, signal: new AbortController().signal, connected: () => true },
    uploadDeps(),
  );

function planner(op: string) {
  const r = repos();
  return new Map(
    dmContentPlanners({
      messageRepo: r.messageRepo,
      reactionRepo: r.reactionRepo,
      pinRepo: r.pinRepo,
      outbox: r.outbox,
      directCrypto: own as never,
      now: () => NOW_MS,
    }),
  ).get(op as never)!;
}

const THUMB_CID = "fedcba9876543210fedcba9876543210";
/** A real thumbnail's sealed object size (the core's ANCHFILE v2 size of 7 311 bytes). */
const THUMB_SEALED = sealedFileSize(7_311);
const THUMB_KEY = "cd".repeat(32);

const tapVideo = () =>
  sendTextMessage(
    {
      conversationId: DM,
      conversationType: "DIRECT",
      recipientUserId: PEER,
      userId: ME,
      text: "",
      messageId: "m-1",
      sentAt: "2026-10-28T10:00:00.000Z",
      versionId: "a".repeat(32),
      contentType: "VIDEO",
      attachments: [
        {
          attachment_type: "VIDEO",
          attachment_id: "att-1",
          local_uri: "file:///own/att-1.mp4",
          has_thumbnail: true,
          encryption_key: "sealed-" + "ab".repeat(32),
          thumbnail_encryption_key: "sealed-" + THUMB_KEY,
          file_size: 1000,
          file_hash: "hash",
          mime_type: "video/mp4",
          metadata: { width: 10, height: 20, filename: "att-1.mp4" },
        },
      ],
    } as never,
    { db: f.db, encryption: {} as never, directCrypto: own as never, ...repos() },
  );

describe("a video's thumbnail is an object of its own", () => {
  it("reserved and claimed under its own claim id, never named on its file's claim, released by its file id", async () => {
    await tapVideo();
    const reserved: Array<{ attachmentId: string; sealedBytes: number }> = [];
    const deps = uploadDeps();
    deps.reserve = async input => {
      reserved.push(input);
    };
    deps.upload = async () => ({ fileId: CID, thumbnailFileId: THUMB_CID });
    expect(
      await runQueuedUpload(
        {
          row: job("attachment.upload")!,
          signal: new AbortController().signal,
          connected: () => true,
        },
        deps,
      ),
    ).toBe("uploaded");
    const claimId = thumbnailClaimIdOf(THUMB_KEY);
    // A random-looking v4 UUID, the shape of a file's own id: its shape says nothing.
    expect(claimId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(reserved).toEqual([
      { attachmentId: "att-1", sealedBytes: 1089 },
      { attachmentId: claimId, sealedBytes: THUMB_SEALED },
    ]);
    const claims = claimed.map(c => c.payload);
    // MUTATION: the frame named on its file's claim — the server reads "a video and its frame".
    expect(claims).toEqual([
      { attachment_id: "att-1", file_id: CID, sealed_bytes: 1089 },
      {
        attachment_id: claimId,
        file_id: THUMB_CID,
        sealed_bytes: THUMB_SEALED,
      },
    ]);
    // The caps the uploader minted are on its OWN row too, so this device
    // re-downloads its own file after the cache let it go.
    // MUTATION: caps only sealed into the send — the own row has none, and the file is lost here.
    const own = f.raw
      .prepare(`SELECT fetch_caps FROM message_attachments WHERE attachment_id = 'att-1'`)
      .get() as { fetch_caps: string | null };
    expect(JSON.parse(own.fetch_caps as string)).toMatchObject({
      caps: [expect.stringMatching(/\.mac$/)],
      thumb_caps: [expect.stringMatching(/\.mac$/)],
    });

    await f.db.runInTransaction(tx => planner("dm.send").plan(job("dm.send")!, tx));
    await deleteMessage(
      { messageId: "m-1", userId: ME, userRole: "MEMBER" },
      {
        db: f.db,
        messageRepo: repos().messageRepo,
        outbox: repos().outbox,
        discardSealed: async () => {},
      },
    );
    // MUTATION: the frame not released — a deleted video's thumbnail stays fetchable.
    expect(JSON.parse(job("attachment.release")!.payload)).toEqual({
      attachment_ids: ["att-1"],
      file_ids: [THUMB_CID],
    });
  });
});

describe("a DM's files", () => {
  it("complete into the dm.send: the message holds the content ids, the plan seals them", async () => {
    await tapImage();
    // The send waits for its files.
    expect(job("dm.send")!.parent_outbox_id).toBe(job("attachment.upload")!.outbox_id);
    expect(await upload()).toBe("uploaded");
    expect(job("attachment.upload")!.status).toBe("SYNCED");
    // MUTATION: completion only into a message.create — a DM's upload ends
    // "the row is gone" and its message never leaves.
    const meta = JSON.parse(
      (f.raw.prepare(`SELECT metadata FROM messages`).get() as { metadata: string }).metadata,
    );
    expect(meta.attachments[0].encrypted_file_url).toContain(CID);
    const plan = await f.db.runInTransaction(tx => planner("dm.send").plan(job("dm.send")!, tx));
    const read = readDmEvent(plan.event.body, 1);
    if (read.type !== "message.new") throw new Error("not a message");
    // The content id and the file's key travel sealed, in the message.
    expect(read.bound.body.meta!.metadata).toContain(CID);
    expect(read.bound.body.attachmentKeys!["att-1"]).toMatchObject({ key: "ab".repeat(32) });
  });

  it("put the file's fetch caps in the sealed body beside its key, never in a descriptor", async () => {
    await tapImage();
    expect(await upload()).toBe("uploaded");
    const plan = await f.db.runInTransaction(tx => planner("dm.send").plan(job("dm.send")!, tx));
    const read = readDmEvent(plan.event.body, 1);
    if (read.type !== "message.new") throw new Error("not a message");
    // MUTATION: the caps minted and not sealed into the own copy — the
    // recipient holds no cap, and the file can never be downloaded.
    expect(read.bound.body.attachmentKeys!["att-1"]).toMatchObject({
      caps: [expect.stringMatching(/^cap.+\.mac$/)],
    });
    // MUTATION: an expiry sealed beside caps that live as long as the file.
    expect(read.bound.body.attachmentKeys!["att-1"]).not.toHaveProperty("capsExpireMin");
    // The descriptor the plan carries in `meta` names no cap.
    expect(read.bound.body.meta!.metadata).not.toMatch(/caps/);
    // And the row's own copy holds them too, for a later resend.
    const content = (
      f.raw.prepare(`SELECT encrypted_content FROM messages`).get() as { encrypted_content: string }
    ).encrypted_content;
    expect((await own.openOwn(content)).attachmentKeys["att-1"].caps).toHaveLength(1);
  });

  it("claim each file as its uploader, naming no message and no conversation", async () => {
    await tapImage();
    await upload();
    // MUTATION: the claim carrying the message or the conversation — the server
    // learns which DM the file belongs to.
    expect(claimed).toEqual([
      {
        idempotencyKey: "att-1",
        payload: { attachment_id: "att-1", file_id: CID, sealed_bytes: 1089 },
      },
    ]);
    // A step of the job, never a row of its own.
    expect(ops()).not.toContain("attachment.claim");
    expect(ops()).not.toContain("attachment.upload-meta");
  });

  it("a download answered 404 marks a DM's file released, and nothing of a group's", async () => {
    await tapImage();
    await upload();
    const GROUP = "44444444-4444-4444-8444-444444444444";
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
         VALUES (?, 'GROUP', 'ACTIVE', ?, 't', 't')`,
      )
      .run(GROUP, ME);
    const att = f.raw
      .prepare(`SELECT * FROM message_attachments WHERE attachment_id = 'att-1'`)
      .get() as Record<string, unknown>;
    const msg = f.raw.prepare(`SELECT * FROM messages WHERE message_id = 'm-1'`).get() as Record<
      string,
      unknown
    >;
    const copy = (table: string, row: Record<string, unknown>) => {
      const cols = Object.keys(row);
      f.raw
        .prepare(
          `INSERT INTO ${table} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`,
        )
        .run(...(cols.map(c => row[c]) as never[]));
    };
    copy("messages", { ...msg, message_id: "g-1", conversation_id: GROUP });
    copy("message_attachments", { ...att, attachment_id: "att-g", message_id: "g-1" });
    const released = await markDirectFileReleased(CID, {
      db: f.db,
      attachmentRepo: repos().attachmentRepo,
      now: () => NOW_MS,
    });
    expect(released).toEqual(["m-1"]);
    const unpinned = (id: string) =>
      (
        f.raw
          .prepare(`SELECT unpinned_at FROM message_attachments WHERE attachment_id = ?`)
          .get(id) as {
          unpinned_at: number | null;
        }
      ).unpinned_at;
    // MUTATION: the 404 dropped (or the row not marked) — the bubble fails the
    // same download on every render, and a local copy may be evicted.
    expect(unpinned("att-1")).toBe(NOW_MS);
    // MUTATION: a group's file marked by a 404 — its release is its event's.
    expect(unpinned("att-g")).toBeNull();
    // Marked once: a second 404 changes nothing.
    expect(
      await markDirectFileReleased(CID, {
        db: f.db,
        attachmentRepo: repos().attachmentRepo,
        now: () => NOW_MS + 1,
      }),
    ).toEqual([]);
    expect(isStorageNotFound({ httpStatus: 404 })).toBe(true);
    expect(isStorageNotFound({ httpStatus: 503 })).toBe(false);
    // A 404 that says the file is on its way is no release.
    // MUTATION: `httpStatus === 404` alone — a memo moments old said "No longer stored".
    expect(
      isStorageNotFound({
        httpStatus: 404,
        message: "content Qm was pinned moments ago and is not yet visible on this node",
      }),
    ).toBe(false);
  });

  it("claim the size the reservation was made for", async () => {
    await tapImage();
    const reserved: Array<{ attachmentId: string; sealedBytes: number }> = [];
    await runQueuedUpload(
      {
        row: job("attachment.upload")!,
        signal: new AbortController().signal,
        connected: () => true,
      },
      { ...uploadDeps(), reserve: async input => void reserved.push(input) },
    );
    // attachment-claim consumes the reservation only for the sealed size it was
    // made for, else size_differs_from_reservation (the padded size is
    // all the server learns of a file; no plaintext size, no kind).
    // MUTATION: the claim naming another size (the plaintext's, say) — every DM
    // file's claim is refused for good, and its storage is never counted.
    expect(reserved).toEqual([{ attachmentId: "att-1", sealedBytes: 1089 }]);
    const claim = claimed[0].payload;
    expect(claim.sealed_bytes).toBe(reserved[0].sealedBytes);
    expect(claim).not.toHaveProperty("size_bytes");
    expect(claim).not.toHaveProperty("attachment_type");
  });

  it("are released by their uploader with a delete for everyone, after the delete", async () => {
    await tapImage();
    await upload();
    await f.db.runInTransaction(tx => planner("dm.send").plan(job("dm.send")!, tx));
    await deleteMessage(
      { messageId: "m-1", userId: ME, userRole: "MEMBER" },
      {
        db: f.db,
        messageRepo: repos().messageRepo,
        outbox: repos().outbox,
        discardSealed: async () => {},
      },
    );
    const release = job("attachment.release")!;
    expect(JSON.parse(release.payload)).toEqual({ attachment_ids: ["att-1"] });
    // MUTATION: the release not a child of the delete — files go before the
    // peer is told, and a refused delete leaves a message whose files are gone.
    expect(release.parent_outbox_id).toBe(job("dm.delete")!.outbox_id);
  });

  it("are not released when the message is the peer's", async () => {
    await tapImage();
    await upload();
    await f.db.runInTransaction(tx => planner("dm.send").plan(job("dm.send")!, tx));
    f.raw.prepare(`UPDATE messages SET sender_id = ?`).run(PEER);
    await deleteMessage(
      { messageId: "m-1", userId: ME, userRole: "OWNER" },
      {
        db: f.db,
        messageRepo: repos().messageRepo,
        outbox: repos().outbox,
        discardSealed: async () => {},
      },
    );
    expect(ops()).not.toContain("attachment.release");
  });

  it("a message taken back before its plan goes, and what its job claimed is released", async () => {
    await tapImage();
    await upload();
    await deleteMessage(
      { messageId: "m-1", userId: ME, userRole: "MEMBER" },
      {
        db: f.db,
        messageRepo: repos().messageRepo,
        outbox: repos().outbox,
        discardSealed: async () => {},
      },
    );
    // The settled job is told to end itself; its next run deletes what it stored, then releases.
    expect(ops()).toEqual(["attachment.upload"]);
    expect(job("attachment.upload")).toMatchObject({ status: "PENDING" });
    expect(await upload()).toBe("moot");
    expect(ops()).toEqual(["attachment.release"]);
    expect(job("attachment.release")).toMatchObject({ parent_outbox_id: null });
    expect(JSON.parse(job("attachment.release")!.payload)).toEqual({ attachment_ids: ["att-1"] });
  });
});

describe("a private group's files complete into its grp.send", () => {
  const GROUP = "55555555-5555-4555-8555-555555555555";
  beforeEach(() => {
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
         VALUES (?, 'GROUP', 'ACTIVE', ?, 't', 't', 'sender-keys')`,
      )
      .run(GROUP, ME);
    f.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at)
         VALUES ('p-g-me', ?, ?, 't')`,
      )
      .run(GROUP, ME);
  });

  it("uploads, writes the content ids into the message and claims the file under the grp.send", async () => {
    await sendTextMessage(
      {
        conversationId: GROUP,
        conversationType: "GROUP",
        userId: ME,
        text: "",
        messageId: "g-m-1",
        sentAt: "2026-10-28T10:00:00.000Z",
        versionId: "b".repeat(32),
        contentType: "IMAGE",
        attachments: [
          {
            attachment_type: "IMAGE",
            attachment_id: "att-g1",
            local_uri: "file:///own/att-g1.jpg",
            has_thumbnail: false,
            encryption_key: "sealed-" + "cd".repeat(32),
            file_size: 2000,
            file_hash: "hash",
            mime_type: "image/jpeg",
            metadata: { width: 10, height: 20, filename: "att-g1.jpg" },
          },
        ],
      } as never,
      {
        db: f.db,
        encryption: {} as never,
        directCrypto: own as never,
        groupCrypto: { sendVersionFor: async () => 4 } as never,
        ...repos(),
      },
    );
    expect(job("grp.send")!.parent_outbox_id).toBe(job("attachment.upload")!.outbox_id);
    // MUTATION: `grp.send` not looked for — "moot" (message-gone), the photo is never sent.
    expect(await upload()).toBe("uploaded");
    expect(job("grp.send")).toBeDefined();
    const meta = JSON.parse(
      (
        f.raw.prepare(`SELECT metadata FROM messages WHERE message_id = 'g-m-1'`).get() as {
          metadata: string;
        }
      ).metadata,
    );
    expect(meta.attachments[0].encrypted_file_url).toContain(CID);
    // Claimed by the job before the grp.send could leave.
    expect(claimed.map(c => c.payload.attachment_id)).toEqual(["att-g1"]);
    expect(job("attachment.upload")!.status).toBe("SYNCED");
  });
});
