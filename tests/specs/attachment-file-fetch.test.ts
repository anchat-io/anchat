/**
 * The one fetch a tap opens an attachment's file through:
 * the chat's document bubble, its video bubble and a profile's Media and Files
 * tabs. The held copy first (the sender's own original, then the cache index),
 * else the download; every failure the bubbles classify is thrown as it came, and
 * the three facts this step finds itself have their own names.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const mockInfo = jest.fn();
const mockCached = jest.fn();
const mockCache = jest.fn();
const mockKeys = jest.fn();
const mockDownload = jest.fn();

jest.mock("expo-file-system/legacy", () => ({
  getInfoAsync: (uri: string) => mockInfo(uri),
}));
jest.mock("@/shared/attachmentCache", () => ({
  getCachedAttachmentUri: (a: unknown) => mockCached(a),
  cacheAttachment: (a: unknown, write: (p: string) => Promise<unknown>) => mockCache(a, write),
}));
jest.mock("@/shared/attachmentKeys", () => ({
  resolveAttachmentKeys: (...args: unknown[]) => mockKeys(...args),
}));
jest.mock("@/services/AttachmentService", () => ({
  downloadAttachmentInto: (...args: unknown[]) => mockDownload(...args),
}));

import {
  AttachmentNotFetchableError,
  AttachmentReleasedError,
  fetchAttachmentFile,
  StorageNotReadyError,
  type AttachmentFetchStep,
} from "@/ui/AttachmentFile/fetchAttachmentFile";
import { classifyMediaLoadFailure, MediaKeyMissingError } from "@/shared/mediaLoadFailure";

const base = {
  attachment_id: "a1",
  message_id: "m1",
  attachment_type: "DOCUMENT" as const,
  file_name: "report.pdf",
  encrypted_file_url: "file-1",
  encryption_key: "sealed-key",
};

function run(attachment: Record<string, unknown>, storageReady: boolean | "not_asked" = true) {
  const steps: AttachmentFetchStep[] = [];
  const done = fetchAttachmentFile({
    attachment: attachment as any,
    conversationId: "c1",
    userId: "u1",
    storageReady,
    onProgress: step => steps.push(step),
  });
  return { done, steps };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockInfo.mockResolvedValue({ exists: false });
  mockCached.mockResolvedValue(null);
  mockKeys.mockResolvedValue({ fileKey: "ab".repeat(32), conversationKey: null });
  mockCache.mockImplementation(async (_a, write) => {
    await write("/media/a1.bin");
    return "/media/a1.bin";
  });
  mockDownload.mockImplementation(async (_a, _k, _p, onProgress) => {
    onProgress(40);
    return {};
  });
});

describe("fetchAttachmentFile", () => {
  it("the sender's own original while it exists, then the cache: no download", async () => {
    mockInfo.mockResolvedValue({ exists: true });
    const own = run({ ...base, local_uri: "/own/a1.pdf" });
    await expect(own.done).resolves.toBe("/own/a1.pdf");
    expect(own.steps).toEqual([]);

    mockInfo.mockResolvedValue({ exists: false });
    mockCached.mockResolvedValue("/cache/a1.bin");
    const cached = run({ ...base, local_uri: "/own/gone.pdf" });
    await expect(cached.done).resolves.toBe("/cache/a1.bin");
    expect(mockDownload).not.toHaveBeenCalled();
  });

  it("downloads the rest, reporting keys, the bytes, and done", async () => {
    const { done, steps } = run(base);
    await expect(done).resolves.toBe("/media/a1.bin");
    expect(steps).toEqual([
      { phase: "keys" },
      { phase: "download", percent: 0 },
      { phase: "download", percent: 40 },
      { phase: "done" },
    ]);
    expect(mockKeys).toHaveBeenCalledWith(expect.objectContaining(base), "c1", "u1");
  });

  it("names a download the storage client is not ready for, and tries nothing", async () => {
    // MUTATION: the download attempted before the SDK exists.
    await expect(run(base, false).done).rejects.toBeInstanceOf(StorageNotReadyError);
    expect(mockKeys).not.toHaveBeenCalled();
    // The chat's video bubble never asked: it downloads.
    await expect(run(base, "not_asked").done).resolves.toBe("/media/a1.bin");
  });

  it("a released file with no copy here is said, never downloaded", async () => {
    await expect(run({ ...base, unpinned_at: 1700 }).done).rejects.toBeInstanceOf(
      AttachmentReleasedError,
    );
    expect(mockDownload).not.toHaveBeenCalled();
  });

  it("no stored file or no key: not fetchable", async () => {
    await expect(run({ ...base, encryption_key: undefined }).done).rejects.toBeInstanceOf(
      AttachmentNotFetchableError,
    );
    await expect(run({ ...base, encrypted_file_url: "" }).done).rejects.toBeInstanceOf(
      AttachmentNotFetchableError,
    );
  });

  it("a key this phone does not hold is missing_key; a locked history stays locked", async () => {
    mockKeys.mockResolvedValue(null);
    const missing = await run(base).done.catch(e => e);
    expect(missing).toBeInstanceOf(MediaKeyMissingError);
    expect(classifyMediaLoadFailure(missing).kind).toBe("missing_key");

    const { HistoryLockedError } = jest.requireActual("@/data/crypto/v2/historyVault");
    mockKeys.mockRejectedValue(new HistoryLockedError());
    const locked = await run(base).done.catch(e => e);
    expect(classifyMediaLoadFailure(locked).kind).toBe("locked");
  });
});

describe("one fetch, one opener: every caller goes through them", () => {
  const read = (rel: string) => readFileSync(join(__dirname, "..", "..", "src", rel), "utf8");

  it("the document bubble and the video bubble fetch through it, the image load apart", () => {
    const doc = read("ui/DocumentBubble/DocumentBubble.tsx");
    const bubble = read("ui/AttachmentBubble/AttachmentBubble.tsx");
    expect(doc).toMatch(/await fetchAttachmentFile\(\{/);
    // MUTATION: a second copy of the download back in the document bubble.
    expect(doc).not.toMatch(/cacheAttachment\(|downloadAttachmentInto\(|resolveAttachmentKeys\(/);
    expect(doc).toMatch(/await openDocument\(localUri, mimeType, fileName, suppressWhile\)/);
    expect(doc).not.toMatch(/const openDocument =/);
    const video = bubble.slice(
      bubble.indexOf("const downloadAndPlayVideo"),
      bubble.indexOf("const handleSaveToPhotos"),
    );
    expect(video).toMatch(/await fetchAttachmentFile\(\{/);
    expect(video).not.toMatch(/cacheAttachment\(|downloadAttachmentInto\(/);
  });

  it("the profile tabs fetch and open through the same two, never a copy", () => {
    const hook = read("features/profile/hooks/useProfileAttachment.ts");
    // Every tap through the fetch (its first step is the lookup): no path kept from mount.
    expect(hook).toMatch(/oneFetch\(\(\) =>\s*fetchAttachmentFile\(\{/);
    expect(hook).toMatch(/const uri = await fetchFile\(\);/);
    expect(hook).not.toMatch(/file\.kind === "held"\s*\?\s*file\.uri/);
    // A fetch that lands after unmount opens nothing.
    expect(hook).toMatch(
      /if \(!mounted\.current\) \{[\s\S]{0,120}return;\s*\}\s*setFile\(\{ kind: "held", uri \}\);\s*await use\(uri\);/,
    );
    for (const tab of ["features/profile/components/FriendSharedTabs.tsx"]) {
      const src = read(tab);
      expect(src).toMatch(/useProfileAttachment\(/);
      expect(src).toMatch(/openDocument\(\s*uri,/);
      expect(src).not.toMatch(/getCachedAttachmentUri|cacheAttachment\(|downloadAttachmentInto/);
      // A failed lookup has its own look and label.
      expect(src).toMatch(/file\.kind === "lookup_failed"\s*\?\s*LOOKUP_FAILED_LABEL/);
      // A row is pressable and a busy press is refused.
      expect(src).toMatch(/feedback="overlay"\s*busy=\{busy\}/);
    }
  });

  it("the viewer draws a video page with the attachment's player, playing only on screen", () => {
    const viewer = read("ui/MediaViewer/MediaViewer.tsx");
    expect(viewer).toMatch(/isVideoItem\(pageItem\) \? \(\s*<MediaViewerVideoPage/);
    expect(viewer).toMatch(/playing=\{visible && pageIndex === page\}/);
    const page = read("ui/MediaViewer/MediaViewerVideoPage.tsx");
    expect(page).toMatch(/<AttachmentVideoPlayer/);
    // Between the chrome, which a video page keeps shown.
    expect(viewer).toMatch(
      /const chromeShown = chromeShownFor\(\{\s*showControls,\s*isVideo: !!item && isVideoItem\(item\),\s*presented,\s*\}\);/,
    );
    expect(page).toMatch(/paddingTop: insetTop,\s*paddingBottom: insetBottom/);
    // A refused copy goes the image page's way; locked is its own state.
    expect(page).toMatch(/state\.kind !== "failed"[\s\S]{0,80}onError\(\);/);
    expect(page).toMatch(/state\.kind === "locked"/);
  });
});
