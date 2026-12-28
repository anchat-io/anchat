/**
 * A video thumbnail the storage network no longer holds is read once per process.
 *
 * The storage's final 404 (`isStorageNotFound`) is the thumbnail's release: the reader
 * (`loadVideoThumbnail`) throws `AttachmentReleasedError` and keeps the answer for the open
 * account, so a bubble mounted again, or a second prefetch, asks nothing. The answer goes with
 * the account's other in-memory stores when it is released. A wait (a pin still on its way) and any
 * other failure are thrown as they came and asked again.
 *
 * Only the thumbnail's download, the file system and the sealed write are faked.
 */
const mockDownload = jest.fn();
jest.mock("@/services/AttachmentService", () => ({
  downloadThumbnailBytes: (...args: unknown[]) => mockDownload(...args),
}));
jest.mock("expo-file-system/legacy", () => ({
  getInfoAsync: async () => ({ exists: false }),
}));
jest.mock("@/shared/mediaPaths", () => ({
  ...jest.requireActual("@/shared/mediaPaths"),
  videoThumbnailPath: (url: string) => `/media/thumbnail-${url}.jpg`,
  mediaRoot: () => "/media/",
  ensureDir: async () => {},
}));
jest.mock("@/shared/plainMedia", () => ({
  IN_MEMORY_MAX_BYTES: 1024 * 1024,
  writeSealedMedia: async () => {},
}));
jest.mock("@/shared/attachmentCache", () => ({ keepOnlyIfStillNamed: async () => {} }));
jest.mock("@/data/crypto/core/files", () => ({ decryptBytes: () => new Uint8Array([1]) }));

import { loadVideoThumbnail } from "@/services/videoThumbnail";
import { releaseMediaAccount, setMediaAccount } from "@/shared/mediaPaths";
import { AttachmentReleasedError } from "@/shared/storageAvailability";

/** What the SDK throws for a gateway answer: its status, code and words. */
const answer = (httpStatus: number, code: string, message: string) =>
  Object.assign(new Error(message), { name: "NotFoundError", httpStatus, code });

let n = 0;
/** A thumbnail of its own per case: the reader's memory lasts for the process. */
const video = () => ({
  attachment_id: `att-${++n}`,
  message_id: "m-1",
  attachment_type: "VIDEO" as const,
  file_name: "v.mp4",
  encrypted_file_url: "QmFile",
  thumbnail_url: `QmThumb${n}`,
  thumbnail_encryption_key: "sealed-key",
});
const deps = { openAttachmentKey: async () => "00".repeat(32) };

beforeEach(() => {
  mockDownload.mockReset();
  setMediaAccount("acct-a");
});

describe("a thumbnail the network released", () => {
  it("is AttachmentReleasedError, and is never asked for again", async () => {
    const thumb = video();
    mockDownload.mockRejectedValue(answer(404, "NOT_FOUND", "no such file"));
    await expect(loadVideoThumbnail(thumb, deps)).rejects.toBeInstanceOf(AttachmentReleasedError);
    await expect(loadVideoThumbnail(thumb, deps)).rejects.toBeInstanceOf(AttachmentReleasedError);
    await expect(loadVideoThumbnail({ ...thumb }, deps)).rejects.toBeInstanceOf(
      AttachmentReleasedError,
    );
    // MUTATION: the answer not kept — every mount of the bubble asks the storage again.
    expect(mockDownload).toHaveBeenCalledTimes(1);
  });

  it("the answer is the open account's: dropped when it is released, never another's", async () => {
    const thumb = video();
    mockDownload.mockRejectedValue(answer(404, "NOT_FOUND", "no such file"));
    await expect(loadVideoThumbnail(thumb, deps)).rejects.toBeInstanceOf(AttachmentReleasedError);
    // Another account on the phone asks for itself.
    setMediaAccount("acct-b");
    await expect(loadVideoThumbnail(thumb, deps)).rejects.toBeInstanceOf(AttachmentReleasedError);
    expect(mockDownload).toHaveBeenCalledTimes(2);
    // MUTATION: kept for the process — a released account's answers outlive it.
    releaseMediaAccount("acct-b");
    setMediaAccount("acct-a");
    releaseMediaAccount("acct-a");
    setMediaAccount("acct-a");
    await expect(loadVideoThumbnail(thumb, deps)).rejects.toBeInstanceOf(AttachmentReleasedError);
    expect(mockDownload).toHaveBeenCalledTimes(3);
  });

  it("another thumbnail is still read", async () => {
    mockDownload.mockRejectedValueOnce(answer(404, "NOT_FOUND", "no such file"));
    await expect(loadVideoThumbnail(video(), deps)).rejects.toBeInstanceOf(AttachmentReleasedError);
    mockDownload.mockResolvedValueOnce(new Uint8Array([9, 9]));
    const next = video();
    await expect(loadVideoThumbnail(next, deps)).resolves.toBe(
      `/media/thumbnail-${next.thumbnail_url}.jpg`,
    );
  });
});

describe("anything else is thrown as it came, and asked again", () => {
  it.each([
    ["a wait (a pin on its way)", answer(404, "CONTENT_NOT_YET_VISIBLE", "pinned moments ago")],
    ["a wait said only in words", answer(404, "NOT_FOUND", "not yet visible; retry shortly")],
    ["a gateway that failed", answer(500, "SERVER_ERROR", "internal")],
    ["a refusal with no status", new Error("caps refused")],
  ])("%s", async (_name, err) => {
    const thumb = video();
    mockDownload.mockRejectedValue(err);
    // MUTATION: every 404 read as the release — a fresh video's thumbnail is never drawn.
    await expect(loadVideoThumbnail(thumb, deps)).rejects.toBe(err);
    await expect(loadVideoThumbnail(thumb, deps)).rejects.toBe(err);
    expect(mockDownload).toHaveBeenCalledTimes(2);
  });
});
