/**
 * "Free up space" marks the sender's own attachments released
 * (`unpinned_at`) instead of deleting their rows.
 *
 * Real SQLite through the real use case. The chain is checked end to end: the
 * tap leaves the row; the row makes the sender's cached original a sole copy
 * that the cache cleanup keeps; and the storage quota no longer counts it.
 * The cache index and the file system are replaced by the same small fake as in
 * cache-cleanup-sole-copy.test.ts.
 */
const mockEntries = new Map<string, Record<string, unknown>>();
const mockDelete = jest.fn(async (key: string) => {
  mockEntries.delete(key);
});
jest.mock("@/shared/persistentCache", () => ({
  __esModule: true,
  default: {
    getAll: async () => new Map(mockEntries),
    getTotalSize: async () =>
      [...mockEntries.values()].reduce((n, e) => n + (e.fileSize as number), 0),
    getEntriesByType: async (type: string) =>
      new Map([...mockEntries].filter(([, e]) => e.type === type)),
    getEntriesByConversation: async (id: string) =>
      new Map([...mockEntries].filter(([, e]) => e.conversationId === id)),
    delete: (key: string) => mockDelete(key),
  },
}));
jest.mock("@react-native-async-storage/async-storage", () => ({
  __esModule: true,
  default: { getItem: async () => null },
}));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("@/presentation/hooks/useMessages", () => ({ clearMessageCaches: jest.fn() }));
jest.mock("expo-file-system/legacy", () => ({}));
jest.mock("expo-crypto", () => ({}));

import { clearAllAttachments } from "@/core/use-cases/attachments";
import { assertWithinStorageQuota } from "@/core/use-cases/attachments/storageQuota";
import { cleanupByRetention } from "@/features/settings/services/CacheCleanup";
import { DEFAULT_SETTINGS } from "@/features/settings/hooks/useStorageSettings";
import { getStorageQuotaBytes } from "@/features/subscription/gates";
import { registerSoleCopyReader } from "@/shared/soleCopyGuard";
import {
  soleCopyKeysOf,
  UNPINNED_ATTACHMENTS_SQL,
  type UnpinnedAttachmentRef,
} from "@/shared/soleCopyKeys";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const DAY = 24 * 60 * 60 * 1000;
const AT = "2026-10-16T10:00:00.000Z";
const ME = "me";
const EARLIER = 1_700_000_000_000;

let f: LocalDbFixture;
let unregister: () => void = () => undefined;
const enqueue = jest.fn(async (_tx: unknown, _row: unknown) => undefined);

function message(id: string, sender: string, conversation = "conv-1") {
  f.raw
    .prepare(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
       VALUES (?, ?, ?, 'x', ?)`,
    )
    .run(id, conversation, sender, AT);
}

function attachment(
  id: string,
  messageId: string,
  cid: string,
  status: string,
  unpinnedAt: number | null = null,
  size = 100,
) {
  f.raw
    .prepare(
      `INSERT INTO message_attachments
         (attachment_id, message_id, attachment_type, file_name, encrypted_file_url, file_size,
          client_upload_status, unpinned_at)
       VALUES (?, ?, 'IMAGE', ?, ?, ?, ?, ?)`,
    )
    .run(id, messageId, `${id}.jpg`, `ipfs://${cid}`, size, status, unpinnedAt);
}

const rows = () =>
  f.raw
    .prepare(`SELECT attachment_id, unpinned_at FROM message_attachments ORDER BY attachment_id`)
    .all() as { attachment_id: string; unpinned_at: number | null }[];

const tap = () =>
  clearAllAttachments({ db: f.db as never, outbox: { enqueue } as never, userId: ME });

beforeEach(async () => {
  f = await makeLocalDb();
  mockEntries.clear();
  mockDelete.mockClear();
  enqueue.mockClear();
  message("m-sent", ME);
  message("m-pending", ME);
  message("m-failed", ME);
  message("m-old", ME);
  message("m-recv", "someone");
  attachment("a-sent", "m-sent", "QmSent", "UPLOADED");
  attachment("a-pending", "m-pending", "QmPending", "PENDING");
  attachment("a-failed", "m-failed", "QmFailed", "FAILED");
  attachment("a-old", "m-old", "QmOld", "UPLOADED", EARLIER);
  attachment("a-recv", "m-recv", "QmRecv", "UPLOADED");
});
afterEach(async () => {
  unregister();
  await f.close();
});

describe("Free up space", () => {
  it("marks the sender's own stored attachments released and keeps every row", async () => {
    const before = Date.now();
    await tap();

    const after = rows();
    // MUTATION: the DELETE back — the sender's original loses its protection.
    expect(after.map(r => r.attachment_id)).toEqual([
      "a-failed",
      "a-old",
      "a-pending",
      "a-recv",
      "a-sent",
    ]);
    const byId = Object.fromEntries(after.map(r => [r.attachment_id, r.unpinned_at]));
    expect(byId["a-sent"]).toBeGreaterThanOrEqual(before);
    // A row already released keeps its first time.
    expect(byId["a-old"]).toBe(EARLIER);
    // Never stored on the network (waiting to upload / refused): nothing was released.
    expect(byId["a-pending"]).toBeNull();
    expect(byId["a-failed"]).toBeNull();
    // Someone else's media is not this user's to release.
    expect(byId["a-recv"]).toBeNull();
    // The network side is still asked, once.
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect((enqueue.mock.calls[0][1] as { op: string }).op).toBe("storage.clear-attachments");
  });

  it("announces the marked message so its bubble reads the row", async () => {
    const seen: unknown[] = [];
    f.emitter.on("messages_changed:conv-1", p => seen.push(p));
    await tap();
    await new Promise(r => setImmediate(r));
    expect(seen).toEqual([{ messageId: "m-sent" }]);
  });

  it("Delete All Data (no user id) still removes the whole local catalog", async () => {
    await clearAllAttachments({ db: f.db as never, outbox: { enqueue } as never });
    expect(rows()).toEqual([]);
  });

  it("the cache cleanup then keeps the sender's cached original and still deletes an equally old received file", async () => {
    unregister = registerSoleCopyReader(async () =>
      soleCopyKeysOf(await f.db.getAllFresh<UnpinnedAttachmentRef>(UNPINNED_ATTACHMENTS_SQL)),
    );
    const OLD = Date.now() - 400 * DAY;
    const entry = (over: Record<string, unknown>) => ({
      uri: "file:///x",
      timestamp: OLD,
      fileSize: 10,
      type: "image",
      conversationType: "DIRECT",
      conversationId: "conv-1",
      ...over,
    });
    mockEntries.set("ipfs://QmSent", entry({}));
    mockEntries.set("ipfs://QmRecv", entry({}));
    const keep7 = {
      ...DEFAULT_SETTINGS,
      keepMedia: { ...DEFAULT_SETTINGS.keepMedia, privateChats: 7 as const, groups: 7 as const },
    };

    // Before the tap the network holds both: both are a re-download away.
    // MUTATION: free-up-space deleting the row — the original below is deleted.
    await tap();
    await cleanupByRetention(keep7);

    expect([...mockEntries.keys()]).toEqual(["ipfs://QmSent"]);
  });

  it("an own DM's and private group's file — a claim on the server — is marked too, and its local copy survives the cleanup", async () => {
    const conversation = f.raw.prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
       VALUES (?, ?, 'ACTIVE', ?, 't', 't')`,
    );
    conversation.run("dm-1", "DIRECT", ME);
    conversation.run("grp-1", "GROUP", ME);
    message("m-dm", ME, "dm-1");
    message("m-grp", ME, "grp-1");
    message("m-dm-recv", "someone", "dm-1");
    attachment("a-dm", "m-dm", "QmDm", "UPLOADED");
    attachment("a-grp", "m-grp", "QmGrp", "UPLOADED");
    attachment("a-dm-recv", "m-dm-recv", "QmDmRecv", "DOWNLOADED");
    unregister = registerSoleCopyReader(async () =>
      soleCopyKeysOf(await f.db.getAllFresh<UnpinnedAttachmentRef>(UNPINNED_ATTACHMENTS_SQL)),
    );
    const OLD = Date.now() - 400 * DAY;
    const entry = (conversationType: string, conversationId: string) => ({
      uri: "file:///x",
      timestamp: OLD,
      fileSize: 10,
      type: "image",
      conversationType,
      conversationId,
    });
    // The sender's own copy is indexed by its bare content id (rememberSentCopy).
    mockEntries.set("QmDm", entry("DIRECT", "dm-1"));
    mockEntries.set("ipfs://QmGrp", entry("GROUP", "grp-1"));
    mockEntries.set("ipfs://QmDmRecv", entry("DIRECT", "dm-1"));
    const keep7 = {
      ...DEFAULT_SETTINGS,
      keepMedia: { ...DEFAULT_SETTINGS.keepMedia, privateChats: 7 as const, groups: 7 as const },
    };

    await tap();
    await cleanupByRetention(keep7);

    const byId = Object.fromEntries(rows().map(r => [r.attachment_id, r.unpinned_at]));
    // MUTATION: the local mark restricted to a public group's rows — the DM's
    // and the private group's originals are evicted below, the only copies left
    // once storage.clear-attachments released their claims.
    expect(byId["a-dm"]).not.toBeNull();
    expect(byId["a-grp"]).not.toBeNull();
    expect(byId["a-dm-recv"]).toBeNull();
    expect([...mockEntries.keys()].sort()).toEqual(["QmDm", "ipfs://QmGrp"]);
  });

  it("the quota no longer counts what was freed, and counts what is still stored", async () => {
    const limit = getStorageQuotaBytes("FREE");
    if (limit === null) throw new Error("the FREE tier has a quota");
    // Fill the quota with one stored file; a second one cannot be sent.
    f.raw
      .prepare(`UPDATE message_attachments SET file_size = ? WHERE attachment_id = 'a-sent'`)
      .run(limit);
    const deps = { db: f.db as never, tierOf: async () => "FREE" as const };
    await expect(assertWithinStorageQuota(ME, 1, deps)).rejects.toThrow();

    await tap();

    // MUTATION: the `unpinned_at IS NULL` dropped from the quota read — the
    // kept row still fills the quota.
    // Still counted: a-pending, waiting to upload (100 bytes). Over by one byte.
    await expect(assertWithinStorageQuota(ME, limit - 100, deps)).resolves.toBeUndefined();
    await expect(assertWithinStorageQuota(ME, limit - 99, deps)).rejects.toThrow();
  });
});
