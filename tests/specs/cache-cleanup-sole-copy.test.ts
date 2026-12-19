/**
 * The media cache never deletes a file the storage network no longer
 * holds a copy of — the file on this device is then the only one, whether the
 * user sent it or received it.
 *
 * The cache index and the file system are replaced by a small fake; the sole-copy
 * question is answered by the real mapping (`soleCopyKeysOf`) over rows shaped
 * like `message_attachments`, so what these tests pin is the whole chain from a
 * released row to a kept cache entry.
 */
const mockEntries = new Map<string, Record<string, unknown>>();
const mockDelete = jest.fn(async (key: string, expectedUri?: string) => {
  const entry = mockEntries.get(key);
  if (entry && (expectedUri === undefined || entry.uri === expectedUri)) mockEntries.delete(key);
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
    delete: (key: string, expectedUri?: string) =>
      expectedUri === undefined ? mockDelete(key) : mockDelete(key, expectedUri),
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

import {
  autoCleanup,
  cleanupByRetention,
  cleanupBySize,
  clearAll,
  clearConversation,
  clearMediaType,
  deleteKeptSoleCopies,
} from "@/features/settings/services/CacheCleanup";
import { clearOutcome, deletedOutcome } from "@/features/settings/services/clearOutcome";
import { DEFAULT_SETTINGS } from "@/features/settings/hooks/useStorageSettings";
import { logger } from "@/infrastructure/logger";
import { registerSoleCopyReader } from "@/shared/soleCopyGuard";
import { soleCopyKeysOf, type UnpinnedAttachmentRef } from "@/shared/soleCopyKeys";
import { voiceMemoCacheKey } from "@/shared/mediaPaths";

const DAY = 24 * 60 * 60 * 1000;
const OLD = Date.now() - 400 * DAY;
const MB = 1024 * 1024;

const entry = (over: Record<string, unknown>) => ({
  uri: "file:///x",
  timestamp: OLD,
  fileSize: 10,
  type: "image",
  conversationType: "DIRECT",
  conversationId: "c1",
  ...over,
});

/** Rows the network released, as `message_attachments` holds them. */
let released: UnpinnedAttachmentRef[] = [];
let unregister: () => void = () => undefined;

const row = (over: Partial<UnpinnedAttachmentRef>): UnpinnedAttachmentRef => ({
  message_id: "m-1",
  file_name: "photo.jpg",
  encrypted_file_url: "ipfs://QmReleased",
  thumbnail_url: null,
  file_hash: null,
  ...over,
});

beforeEach(() => {
  mockEntries.clear();
  mockDelete.mockClear();
  released = [];
  (logger.info as jest.Mock).mockClear();
  unregister = registerSoleCopyReader(async () => soleCopyKeysOf(released));
});
afterEach(() => unregister());

const keep7 = {
  ...DEFAULT_SETTINGS,
  keepMedia: { ...DEFAULT_SETTINGS.keepMedia, privateChats: 7 as const, groups: 7 as const },
};

describe("retention sweep", () => {
  it("keeps a file the network released and deletes an equally old one it still holds", async () => {
    // The user's own sent original, indexed under the row's spelling.
    mockEntries.set("ipfs://QmReleased", entry({ cid: "ipfs://QmReleased" }));
    mockEntries.set("ipfs://QmHeld", entry({ cid: "ipfs://QmHeld", fileSize: 20 }));
    released = [row({})];

    const result = await cleanupByRetention(keep7);

    // MUTATION: the guard removed — both go.
    expect([...mockEntries.keys()]).toEqual(["ipfs://QmReleased"]);
    expect(result.deletedItems).toBe(1);
    expect(result.freedBytes).toBe(20);
    expect(result.keptSoleCopies).toEqual({
      items: 1,
      bytes: 10,
      files: [{ key: "ipfs://QmReleased", uri: "file:///x", bytes: 10 }],
    });
  });

  it("keeps an original an older build indexed under the bare CID", async () => {
    mockEntries.set("QmReleased", entry({}));
    released = [row({})];
    await cleanupByRetention(keep7);
    expect(mockEntries.has("QmReleased")).toBe(true);
  });

  it("keeps a received voice memo by its message id, not by a CID", async () => {
    mockEntries.set(voiceMemoCacheKey("m-memo"), entry({ type: "audio" }));
    mockEntries.set(voiceMemoCacheKey("m-other"), entry({ type: "audio" }));
    released = [
      row({ message_id: "m-memo", encrypted_file_url: "ipfs://QmMemo", file_name: "m.m4a" }),
    ];
    await cleanupByRetention(keep7);
    expect([...mockEntries.keys()]).toEqual([voiceMemoCacheKey("m-memo")]);
  });

  it("keeps a file indexed by its hash, and by message and name, when the row has no CID", async () => {
    mockEntries.set("hash-1", entry({}));
    mockEntries.set("m-2-notes.pdf", entry({}));
    released = [
      row({ message_id: "m-1", encrypted_file_url: "", file_hash: "hash-1" }),
      row({ message_id: "m-2", encrypted_file_url: "", file_name: "notes.pdf" }),
    ];
    await cleanupByRetention(keep7);
    expect(mockEntries.size).toBe(2);
  });

  it("does not protect what is not an attachment — an avatar or a link preview image is fetched again", async () => {
    mockEntries.set("https://example.invalid/avatar.png", entry({ type: "image" }));
    mockEntries.set("linkpreview:https://example.invalid/page", entry({ type: "image" }));
    released = [row({})];
    await cleanupByRetention(keep7);
    expect(mockEntries.size).toBe(0);
  });

  it("an entry still inside its retention is untouched, released or not", async () => {
    mockEntries.set("ipfs://QmNew", entry({ timestamp: Date.now() }));
    released = [];
    const result = await cleanupByRetention(keep7);
    expect(result.deletedItems).toBe(0);
    expect(mockEntries.size).toBe(1);
  });

  it("a sweep with nothing to delete reads no sole copies", async () => {
    // No reader registered would throw; a sweep that finds nothing must not ask.
    unregister();
    mockEntries.set("ipfs://QmNew", entry({ timestamp: Date.now() }));
    await expect(cleanupByRetention(keep7)).resolves.toMatchObject({ deletedItems: 0 });
  });

  it("with nobody to ask it deletes nothing and says so", async () => {
    // Can't tell is not "not a sole copy". MUTATION: a missing reader read as an empty set.
    unregister();
    mockEntries.set("ipfs://QmReleased", entry({}));
    await expect(cleanupByRetention(keep7)).rejects.toThrow(/refusing to evict/);
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it("says what it kept, once, with its own message", async () => {
    mockEntries.set("ipfs://QmReleased", entry({}));
    released = [row({})];
    await cleanupByRetention(keep7);
    expect(logger.info).toHaveBeenCalledWith(
      "[CacheCleanup] kept files the network no longer holds",
      {
        pass: "retention",
        items: 1,
        bytes: 10,
      },
    );
  });
});

describe("size cap (LRU)", () => {
  it("evicts around a sole copy even when it is the oldest", async () => {
    mockEntries.set("ipfs://QmReleased", entry({ timestamp: 1, fileSize: 6 * MB }));
    mockEntries.set("ipfs://QmHeld", entry({ timestamp: 2, fileSize: 6 * MB }));
    released = [row({})];

    const result = await cleanupBySize(10 * MB);

    // MUTATION: the guard removed — the oldest, the sole copy, goes first.
    expect([...mockEntries.keys()]).toEqual(["ipfs://QmReleased"]);
    expect(result.deletedItems).toBe(1);
    expect(result.keptSoleCopies.items).toBe(1);
  });
});

describe("explicit clears", () => {
  it("clear all empties the cache but keeps the only copies", async () => {
    mockEntries.set("ipfs://QmReleased", entry({}));
    mockEntries.set("ipfs://QmHeld", entry({}));
    released = [row({})];
    const result = await clearAll();
    expect([...mockEntries.keys()]).toEqual(["ipfs://QmReleased"]);
    expect(result.keptSoleCopies.items).toBe(1);
  });

  it("clear by type keeps them", async () => {
    mockEntries.set("ipfs://QmReleased", entry({ type: "video" }));
    mockEntries.set("ipfs://QmHeld", entry({ type: "video" }));
    mockEntries.set("ipfs://QmPhoto", entry({ type: "image" }));
    released = [row({})];
    const result = await clearMediaType("video");
    expect([...mockEntries.keys()].sort()).toEqual(["ipfs://QmPhoto", "ipfs://QmReleased"]);
    expect(result.deletedItems).toBe(1);
    expect(result.breakdown.video).toBe(1);
  });

  it("clear a conversation keeps them", async () => {
    mockEntries.set("ipfs://QmReleased", entry({ conversationId: "c9" }));
    mockEntries.set("ipfs://QmHeld", entry({ conversationId: "c9" }));
    mockEntries.set("ipfs://QmElse", entry({ conversationId: "c2" }));
    released = [row({})];
    await clearConversation("c9");
    expect([...mockEntries.keys()].sort()).toEqual(["ipfs://QmElse", "ipfs://QmReleased"]);
  });
});

describe("auto cleanup", () => {
  it("counts a sole copy kept by both passes once", async () => {
    mockEntries.set("ipfs://QmReleased", entry({ timestamp: 1, fileSize: 6 * MB }));
    mockEntries.set("ipfs://QmHeld", entry({ timestamp: 2, fileSize: 6 * MB }));
    released = [row({})];
    const settings = { ...keep7, maxStorageMB: 10 };
    const result = await autoCleanup(settings as never);
    expect(result.keptSoleCopies).toEqual({
      items: 1,
      bytes: 6 * MB,
      files: [{ key: "ipfs://QmReleased", uri: "file:///x", bytes: 6 * MB }],
    });
    expect(mockEntries.has("ipfs://QmReleased")).toBe(true);
  });
});

describe("soleCopyKeysOf", () => {
  it("maps a row to every spelling its cache entry can have, and its thumbnail", () => {
    const keys = soleCopyKeysOf([row({ thumbnail_url: "QmThumb" })]);
    expect([...keys].sort()).toEqual(
      ["QmReleased", "QmThumb", "audio:m-1", "ipfs://QmReleased", "ipfs://QmThumb"].sort(),
    );
  });
});

describe("a manual clear's answer, and Delete anyway", () => {
  const fmt = (n: number) => `${n} B`;

  it("kept files are said and offered for deletion; only those go, on the person's word", async () => {
    mockEntries.set("ipfs://QmReleased", entry({ cid: "ipfs://QmReleased", type: "image" }));
    mockEntries.set("ipfs://QmReleased2", entry({ cid: "ipfs://QmReleased2", type: "image" }));
    mockEntries.set(
      "ipfs://QmOther",
      entry({ cid: "ipfs://QmOther", type: "video", fileSize: 30 }),
    );
    released = [row({}), row({ message_id: "m-2", encrypted_file_url: "ipfs://QmReleased2" })];

    const result = await clearMediaType("image");
    // The clear deletes neither: they are the only copies.
    expect(mockEntries.has("ipfs://QmReleased")).toBe(true);
    expect(mockEntries.has("ipfs://QmReleased2")).toBe(true);
    // MUTATION: offered as "Cleared" with 0 B freed — the old answer.
    expect(clearOutcome(result, "Cleared", fmt)).toEqual({
      title: "Nothing else to clear",
      body: "2 files (20 B) were kept: they are no longer on the network, so this phone has the only copy. Deleting them can't be undone.",
      offerDelete: true,
    });

    const deleted = await deleteKeptSoleCopies(result.keptSoleCopies.files);
    // MUTATION: Delete anyway reaching another file.
    expect([...mockEntries.keys()]).toEqual(["ipfs://QmOther"]);
    expect(deletedOutcome(deleted, fmt)).toEqual({ title: "Deleted", body: "Freed 20 B." });
    // Every delete named the file the clear judged.
    expect(mockDelete.mock.calls).toEqual([
      ["ipfs://QmReleased", "file:///x"],
      ["ipfs://QmReleased2", "file:///x"],
    ]);
  });

  it("a key stored again since the clear names another file: Delete anyway leaves it", async () => {
    mockEntries.set("ipfs://QmReleased", entry({ cid: "ipfs://QmReleased" }));
    released = [row({})];
    const result = await clearMediaType("image");
    mockEntries.set("ipfs://QmReleased", entry({ cid: "ipfs://QmReleased", uri: "file:///new" }));

    const deleted = await deleteKeptSoleCopies(result.keptSoleCopies.files);
    // MUTATION: deleted by key alone — a file nobody judged goes.
    expect(mockEntries.has("ipfs://QmReleased")).toBe(true);
    expect(mockDelete).not.toHaveBeenCalled();
    // MUTATION: "Deleted / Freed 0 B." — said as freed when nothing went.
    expect(deletedOutcome(deleted, fmt)).toEqual({
      title: "Nothing to clear",
      body: "There is no cached media here.",
    });
  });

  it("a clear that freed some and kept one says both", () => {
    const result = {
      freedBytes: 300,
      deletedItems: 2,
      breakdown: { image: 2, video: 0, audio: 0, document: 0 },
      keptSoleCopies: { items: 1, bytes: 10, files: [{ key: "k", uri: "file:///k", bytes: 10 }] },
    };
    expect(clearOutcome(result, "Cache Cleared", fmt)).toEqual({
      title: "Cleared",
      body: "Freed 300 B. 1 file (10 B) was kept: it is no longer on the network, so this phone has the only copy. Deleting it can't be undone.",
      offerDelete: true,
    });
  });

  it("nothing at all is said as nothing, and a plain clear as before", () => {
    const empty = {
      freedBytes: 0,
      deletedItems: 0,
      breakdown: { image: 0, video: 0, audio: 0, document: 0 },
      keptSoleCopies: { items: 0, bytes: 0, files: [] },
    };
    expect(clearOutcome(empty, "Cleared", fmt)).toEqual({
      title: "Nothing to clear",
      body: "There is no cached media here.",
      offerDelete: false,
    });
    expect(
      clearOutcome({ ...empty, freedBytes: 50, deletedItems: 1 }, "Cache Cleared", fmt),
    ).toEqual({
      title: "Cache Cleared",
      body: "Freed 50 B",
      offerDelete: false,
    });
  });
});
