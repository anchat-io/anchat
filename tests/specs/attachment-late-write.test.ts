/**
 * A downloaded attachment is kept only while a row names it.
 *
 * A download outlives its row when a purge or an erase lands meanwhile: the
 * erase finds no file yet, the download then writes one, and nothing names it
 * again — so nothing would ever delete it. The write asks, after it lands,
 * whether a row still names the file, and deletes it (and its index entry) when
 * none does. The question is answered with the erase's own naming, so the name
 * the bubble writes must be one the erase names — or every download is deleted.
 */
const mockWritten = new Map<string, number>();
const mockDeleted: string[] = [];
jest.mock("expo-file-system/legacy", () => ({
  cacheDirectory: "file:///cache/",
  documentDirectory: "file:///docs/",
  EncodingType: { Base64: "base64" },
  makeDirectoryAsync: jest.fn(async () => {}),
  writeAsStringAsync: jest.fn(async (path: string, data: string) => {
    mockWritten.set(path, Buffer.from(data, "base64").length);
  }),
  getInfoAsync: jest.fn(async (path: string) =>
    mockWritten.has(path)
      ? { exists: true, size: mockWritten.get(path) }
      : { exists: true, isDirectory: true },
  ),
  deleteAsync: jest.fn(async (path: string) => {
    mockWritten.delete(path);
    mockDeleted.push(path);
  }),
}));
jest.mock("expo-crypto", () => ({
  getRandomBytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)),
  CryptoDigestAlgorithm: { SHA256: "SHA256" },
  digestStringAsync: async () => "digest",
}));
const mockIndex = new Map<string, string>();
jest.mock("@/shared/persistentCache", () => ({
  __esModule: true,
  default: {
    prune: async () => {},
    set: async (key: string, entry: { uri: string }) => void mockIndex.set(key, entry.uri),
    delete: async (key: string, uri?: string) => {
      if (uri === undefined || mockIndex.get(key) === uri) mockIndex.delete(key);
    },
  },
}));

import {
  AttachmentGoneError,
  cacheAttachment,
  decryptedAttachmentPathFor,
  keepOnlyIfStillNamed,
  setAttachmentStillNamed,
} from "@/shared/attachmentCache";
import { receivedVoiceMemoPath, setMediaAccount, videoThumbnailPath } from "@/shared/mediaPaths";
import { holdMediaKey } from "@/shared/plainMedia";
import { attachmentRowToDescriptor } from "@/shared/attachmentDescriptor";
import { filesOfAttachment, rowsNamePath } from "@/core/use-cases/conversations/wipeFiles";
import type { AttachmentMetadata } from "@/services/AttachmentService";

const attachment = {
  message_id: "m1",
  attachment_type: "IMAGE",
  file_name: "photo.jpg",
  encrypted_file_url: "ipfs://QmPhoto",
  mime_type: "image/jpeg",
} as AttachmentMetadata;
/**
 * What the download hands the cache once the file is kept (the core
 * writes it file to file; here, a file of the size the core reports).
 */
const writeKept = async (path: string) => {
  mockWritten.set(path, 93);
  return {
    header: new Uint8Array(73),
    plainBytes: 4,
    sealedBytes: 93,
    plainSha256: "ab".repeat(32),
  };
};

beforeEach(() => {
  mockWritten.clear();
  mockDeleted.length = 0;
  mockIndex.clear();
  setMediaAccount("alice");
  holdMediaKey("alice", new Uint8Array(32).fill(7));
});
afterEach(() => setAttachmentStillNamed(null));

it("keeps a file a row still names", async () => {
  setAttachmentStillNamed(async () => true);
  const path = await cacheAttachment(attachment, writeKept);
  expect(mockWritten.has(path)).toBe(true);
  expect(mockIndex.get("ipfs://QmPhoto")).toBe(path);
});

it("deletes a file whose row went while it was downloading, and its index entry", async () => {
  setAttachmentStillNamed(async () => false);
  await expect(cacheAttachment(attachment, writeKept)).rejects.toThrow("no longer exists");
  const path = decryptedAttachmentPathFor(attachment);
  expect(mockWritten.has(path)).toBe(false);
  expect(mockDeleted).toContain(path);
  expect(mockIndex.has("ipfs://QmPhoto")).toBe(false);
});

it("keeps nothing it cannot account for when no one can answer", async () => {
  await expect(cacheAttachment(attachment, writeKept)).rejects.toThrow("no row check");
  expect(mockWritten.has(decryptedAttachmentPathFor(attachment))).toBe(false);
  expect(mockIndex.has("ipfs://QmPhoto")).toBe(false);
});

it("names the bubble's file as the erase names it, so a kept file is never taken for an orphan", () => {
  const row = {
    message_id: "m1",
    attachment_type: "IMAGE",
    file_name: "photo.jpg",
    encrypted_file_url: "ipfs://QmPhoto",
    mime_type: "image/jpeg",
    thumbnail_url: "QmThumb",
    file_hash: "abc123",
    client_local_path: null,
  };
  // What the bubble is handed: the read path's descriptor of the same row.
  const shown = attachmentRowToDescriptor({
    attachment_id: "a1",
    encryption_key: "k",
    file_size: 4,
    metadata: null,
    client_upload_status: null,
    client_upload_progress: null,
    ...row,
  } as never) as unknown as AttachmentMetadata;
  expect(filesOfAttachment(row, "alice").blob.paths).toContain(decryptedAttachmentPathFor(shown));
});

describe("the other writers of a peer's decrypted file", () => {
  it("a video thumbnail and a voice memo are named by the erase too", () => {
    const video = {
      message_id: "m2",
      attachment_type: "VIDEO",
      file_name: "clip.mp4",
      encrypted_file_url: "ipfs://QmClip",
      mime_type: "video/mp4",
      thumbnail_url: "QmThumb",
      file_hash: null,
      client_local_path: null,
    };
    expect(rowsNamePath([video], "alice", videoThumbnailPath("QmThumb"))).toBe(true);
    const memo = { ...video, message_id: "m3", attachment_type: "AUDIO", thumbnail_url: null };
    expect(rowsNamePath([memo], "alice", receivedVoiceMemoPath("m3"))).toBe(true);
    expect(rowsNamePath([memo], "alice", receivedVoiceMemoPath("m4"))).toBe(false);
    // A received memo row stored without a type (FILE) still plays as a memo.
    const untyped = { ...memo, attachment_type: "FILE" };
    expect(rowsNamePath([untyped], "alice", receivedVoiceMemoPath("m3"))).toBe(true);
  });

  it("a voice memo whose row went is deleted with its index entry", async () => {
    setAttachmentStillNamed(async () => false);
    const path = receivedVoiceMemoPath("m3");
    mockWritten.set(path, 4);
    mockIndex.set("audio:m3", path);
    await expect(keepOnlyIfStillNamed(attachment, path, "audio:m3")).rejects.toBeInstanceOf(
      AttachmentGoneError,
    );
    expect(mockWritten.has(path)).toBe(false);
    expect(mockIndex.has("audio:m3")).toBe(false);
  });
});
