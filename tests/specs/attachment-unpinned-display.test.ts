/**
 * An attachment the storage network released is drawn only while this
 * device holds its file; and a catch-up page leaves the rows marked the way the
 * live `attachment.freed` would.
 */
const mockFiles = new Set<string>();
jest.mock("expo-file-system/legacy", () => ({
  getInfoAsync: async (uri: string) => ({ exists: mockFiles.has(uri), size: 5 }),
  deleteAsync: async () => undefined,
}));
jest.mock("expo-crypto", () => ({}));
const mockCache = new Map<string, { uri: string; fileSize: number }>();
jest.mock("@/shared/persistentCache", () => ({
  __esModule: true,
  default: {
    get: async (key: string) => mockCache.get(key) ?? null,
    delete: async (key: string) => {
      mockCache.delete(key);
    },
  },
}));
jest.mock("@react-native-async-storage/async-storage", () => ({}));
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => ({}) }));

import {
  hasLocalCopy,
  shownAttachmentRows,
  type HeldAttachmentRow,
} from "@/shared/localAttachmentCopy";
import { voiceMemoCacheKey } from "@/shared/mediaPaths";
import { sealedSizeOf } from "@/shared/plainMedia";
import { applyMessageHistoryPage } from "@/infrastructure/sync/backfillSnapshot";
import { unpinnedOf } from "@/infrastructure/sync/unpinnedAttachments";
import type { Tx } from "@/infrastructure/db";

// The index holds the size ON DISK: the file is an envelope around
// the row's `file_size` bytes of content.
const ON_DISK = sealedSizeOf(5);

const base = (over: Partial<HeldAttachmentRow & { unpinned_at: number | null }> = {}) => ({
  message_id: "m-1",
  attachment_type: "IMAGE" as const,
  file_name: "photo.jpg",
  encrypted_file_url: "ipfs://QmReleased",
  file_hash: null,
  file_size: 5,
  client_local_path: null,
  unpinned_at: 1760000000000 as number | null,
  ...over,
});

beforeEach(() => {
  mockFiles.clear();
  mockCache.clear();
});

describe("shownAttachmentRows", () => {
  it("a released row without a file here is not drawn", async () => {
    // MUTATION: a released row always drawn — the bubble tries a download that
    // can no longer succeed.
    expect(await shownAttachmentRows([base()])).toEqual([]);
  });

  it("a released row WITH the sender's own original is drawn", async () => {
    mockFiles.add("file:///accounts/me/attachments/a1_photo.jpg");
    const row = base({ client_local_path: "file:///accounts/me/attachments/a1_photo.jpg" });
    expect(await shownAttachmentRows([row])).toEqual([row]);
  });

  it("a released row whose original is gone from the disk is not drawn", async () => {
    const row = base({ client_local_path: "file:///accounts/me/attachments/gone.jpg" });
    expect(await shownAttachmentRows([row])).toEqual([]);
  });

  it("a released row with a downloaded copy in the cache is drawn", async () => {
    mockCache.set("ipfs://QmReleased", { uri: "file:///cache/x", fileSize: ON_DISK });
    const row = base();
    expect(await shownAttachmentRows([row])).toEqual([row]);
  });

  it("an entry of the plain size is not an envelope of this file", async () => {
    // MUTATION: the size compared as the row's plain size — every sealed copy is
    // then "stale" and a released row's only copy stops being drawn.
    mockCache.set("ipfs://QmReleased", { uri: "file:///cache/x", fileSize: 5 });
    expect(await shownAttachmentRows([base()])).toEqual([]);
  });

  it("a released voice memo is drawn from its decrypted copy", async () => {
    mockCache.set(voiceMemoCacheKey("m-1"), { uri: "file:///cache/memo.m4a", fileSize: ON_DISK });
    const row = base({ attachment_type: "AUDIO", file_name: "m.m4a" });
    expect(await shownAttachmentRows([row])).toEqual([row]);
    // A memo's copy is for a memo: a photo row does not borrow it.
    expect(await hasLocalCopy(base())).toBe(false);
  });

  it("a row the network still holds is drawn whatever this device has", async () => {
    const pinned = base({ unpinned_at: null });
    expect(await shownAttachmentRows([pinned])).toEqual([pinned]);
  });

  it("keeps the order and drops only the released rows without a file", async () => {
    mockCache.set("ipfs://QmKept", { uri: "file:///cache/k", fileSize: ON_DISK });
    const rows = [
      base({ encrypted_file_url: "ipfs://QmGone" }),
      base({ encrypted_file_url: "ipfs://QmKept" }),
      base({ encrypted_file_url: "ipfs://QmHeld", unpinned_at: null }),
    ];
    expect((await shownAttachmentRows(rows)).map(r => r.encrypted_file_url)).toEqual([
      "ipfs://QmKept",
      "ipfs://QmHeld",
    ]);
  });
});

describe("a catch-up page marks what the network released", () => {
  // A group message: a DM never rides the server plane (a DM's file
  // released is marked by its own download's 404).
  const GROUP = JSON.stringify({ type: "group", v: 6 });

  function infra() {
    const marked: unknown[][] = [];
    const tx = {
      get: async () => null,
      getAll: async () => [],
      execute: async () => ({ rowsAffected: 0 }),
      emit: () => {},
    } as unknown as Tx;
    const deps = {
      db: { runInTransaction: async <T>(fn: (t: Tx) => Promise<T>) => fn(tx) },
      messageRepo: {
        findVersionById: async () => null,
        upsertFromSync: async () => {},
        landOpenedContent: async () => {},
      },
      messageOpenStateRepo: { record: async () => {}, clear: async () => {} },
      attachmentRepo: {
        upsertFromSync: async () => "written",
        markUnpinnedOfMessage: async (...args: unknown[]) => {
          marked.push(args.slice(0, 3));
          return true;
        },
      },
      receiptRepo: { upsertFromSync: async () => {} },
      groupCrypto: {
        open: async () => ({ ok: true as const, text: "hi", commit: async () => {} }),
      },
      directCrypto: {
        sealForSelf: async (t: string) => `anc3:${t}`,
        sealAttachmentKey: async (h: string) => h,
      },
      enqueueSenderKeyPull: () => {},
    } as never;
    return { deps, marked };
  }

  const message = (extra: Record<string, unknown>) => ({
    message_id: "m-1",
    sender_id: "here",
    encrypted_content: GROUP,
    encryption_version: 4,
    sent_at: "2026-09-30T10:00:00.000Z",
    server_seq: 1,
    version_id: "a".repeat(32),
    ...extra,
  });

  it("a history page marks the attachments the server says were released", async () => {
    const { deps, marked } = infra();
    await applyMessageHistoryPage(deps, "c1", {
      messages: [
        message({ unpinned_attachments: [{ attachment_id: "att-1", unpinned_at: 1760000000000 }] }),
      ],
      // The interval is not this spec's question: one with nothing in it.
      from_seq: 1,
      to_seq: 0,
    });
    // MUTATION: the marks dropped from the writer — the row reads as pinned.
    expect(marked).toEqual([["att-1", "m-1", 1760000000000]]);
  });

  it("a page that carries none marks none", async () => {
    const { deps, marked } = infra();
    await applyMessageHistoryPage(deps, "c1", {
      messages: [message({ unpinned_attachments: [] })],
      from_seq: 1,
      to_seq: 0,
    });
    await applyMessageHistoryPage(deps, "c1", { messages: [message({})], from_seq: 1, to_seq: 0 });
    expect(marked).toEqual([]);
  });

  it("a pinned message of the page is marked by the same writer", async () => {
    const { deps, marked } = infra();
    await applyMessageHistoryPage(deps, "c1", {
      pinned_messages: [
        message({ unpinned_attachments: [{ attachment_id: "att-2", unpinned_at: 5 }] }),
      ],
      from_seq: 1,
      to_seq: 0,
    });
    expect(marked).toEqual([["att-2", "m-1", 5]]);
  });
});

describe("unpinnedOf", () => {
  it("reads well-formed entries and drops a malformed one", () => {
    expect(
      unpinnedOf({
        message_id: "m-1",
        unpinned_attachments: [
          { attachment_id: "a", unpinned_at: 1 },
          { attachment_id: "", unpinned_at: 2 },
          { attachment_id: "c", unpinned_at: "3" },
          null,
        ],
      }),
    ).toEqual([{ attachment_id: "a", unpinned_at: 1 }]);
    expect(unpinnedOf({ message_id: "m-1" })).toEqual([]);
  });
});
