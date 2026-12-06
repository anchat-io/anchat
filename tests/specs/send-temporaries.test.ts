/**
 * What a send makes on the way does not outlive it (seen on a phone).
 *
 * After a direct chat was erased, three copies of what this device had SENT in
 * it were still on the disk: the compressed video at the cache root (which even
 * destruct left), the full-size photo the picker copied, and the manipulator's
 * thumbnail. No row named them, so no erase could. Now:
 *   - a thumbnail the library wrote is MOVED into the account's directory;
 *   - a compressed copy is deleted once its upload is over, wherever it lies;
 *   - the picker's copy is deleted once its message is sent — only a file this
 *     app wrote, never a photo-library asset the user picked.
 *
 * The compressed copy goes through the current expo-file-system API (iPhone XR: `attachment.send_temporary_discard_failed`, "File
 * '…/tmp/<name>.mp4/..' is not writable"). The legacy `deleteAsync` checks write
 * permission on `<file>/..` for any path outside Caches and Documents, which a
 * file never passes, so the iOS video compressor's copy in `tmp/` was never
 * deleted. The legacy mock below refuses exactly that, as the device did.
 * Mutation check: routing `discardCompressed` back through `deleteAsync` fails
 * "deletes the iOS video compressor's copy in tmp/"; dropping
 * `isCompressorOutput` fails "deletes nothing outside where the compressors write".
 */
const mockDeleted: string[] = [];
const mockMoved: Array<{ from: string; to: string }> = [];
jest.mock("expo-file-system/legacy", () => ({
  __esModule: true,
  cacheDirectory: "file:///cache/",
  documentDirectory: "file:///docs/",
  makeDirectoryAsync: jest.fn(async () => {}),
  // A size, as the thumbnail is measured against its cap.
  getInfoAsync: jest.fn(async () => ({ exists: true, isDirectory: true, size: 1024 })),
  deleteAsync: jest.fn(async (path: string) => {
    // What iOS's legacy module does outside Caches and Documents.
    if (path.includes("/tmp/")) throw new Error(`File '${path}/..' is not writable.`);
    mockDeleted.push(path);
  }),
  moveAsync: jest.fn(async (m: { from: string; to: string }) => void mockMoved.push(m)),
  copyAsync: jest.fn(async () => {
    throw new Error("a copy leaves the library's file behind");
  }),
  // The current API: the suite maps `expo-file-system` and its `/legacy` to one
  // module, so both live in this one mock.
  Directory: class {},
  File: class {
    uri: string;
    constructor(fileUri: string) {
      this.uri = fileUri;
    }
    get exists() {
      return true;
    }
    delete() {
      mockDeleted.push(this.uri);
    }
  },
}));
jest.mock("expo-image-manipulator", () => ({
  SaveFormat: { JPEG: "jpeg" },
  manipulateAsync: async () => ({ uri: "file:///cache/ImageManipulator/thumb.jpg" }),
}));
jest.mock("expo-video-thumbnails", () => ({
  getThumbnailAsync: async () => ({ uri: "file:///cache/VideoThumbnails/frame.jpg" }),
}));
jest.mock("react-native", () => ({ Platform: { OS: "android" } }));
jest.mock("react-native-compressor", () => ({ Video: {} }));
jest.mock("@/infrastructure/sdk/client", () => ({ getClient: () => null }));
jest.mock("@/shared/persistentCache", () => ({ __esModule: true, default: {} }));
jest.mock("@/data/attachments/storageAuth", () => ({}));

import { AttachmentManager, isCompressorOutput } from "@/data/attachments/AttachmentManager";
import { setMediaAccount } from "@/shared/mediaPaths";

const legacyFs = jest.requireMock("expo-file-system/legacy") as { cacheDirectory: string };

const manager = AttachmentManager.getInstance();

beforeEach(() => {
  legacyFs.cacheDirectory = "file:///cache/";
  mockDeleted.length = 0;
  mockMoved.length = 0;
  setMediaAccount("alice");
});

it("moves a thumbnail the library wrote into the account's directory", async () => {
  const image = await manager.generateThumbnail("file:///cache/ImagePicker/p.jpg", "image");
  const video = await manager.generateThumbnail("file:///cache/ImagePicker/v.mp4", "video");
  expect(mockMoved.map(m => m.from)).toEqual([
    "file:///cache/ImageManipulator/thumb.jpg",
    "file:///cache/VideoThumbnails/frame.jpg",
  ]);
  for (const path of [image, video]) {
    expect(path.startsWith("file:///cache/accounts/alice/thumbnails/")).toBe(true);
  }
});

const IOS_APP = "/var/mobile/Containers/Data/Application/A";

it("deletes a compressed copy where the compressor put it (Android: the cache root)", async () => {
  const pick = "file:///cache/ImagePicker/v.mp4";
  await manager.discardCompressed("file:///cache/eae21b22-0619-4361-93af-07a2879cfb9b.mp4", pick);
  await manager.discardCompressed("file:///cache/ImageManipulator/p.jpg", pick);
  expect(mockDeleted).toEqual([
    "file:///cache/eae21b22-0619-4361-93af-07a2879cfb9b.mp4",
    "file:///cache/ImageManipulator/p.jpg",
  ]);
});

it("deletes the iOS video compressor's copy in tmp/, the file itself", async () => {
  legacyFs.cacheDirectory = `file://${IOS_APP}/Library/Caches/`;
  const compressed = `file:///private${IOS_APP}/tmp/9C2F1A60-3D7B-4E0F-8A11-2B6E5D4C3A21-512-0000001.mp4`;
  await manager.discardCompressed(compressed, `file://${IOS_APP}/Library/Caches/ImagePicker/v.mov`);
  expect(mockDeleted).toEqual([compressed]);
});

it("deletes nothing outside where the compressors write", async () => {
  legacyFs.cacheDirectory = `file://${IOS_APP}/Library/Caches/`;
  const pick = `file://${IOS_APP}/Library/Caches/ImagePicker/v.mov`;
  for (const uri of [
    "file:///private/tmp/ABC-123.mp4", // another temp folder than the app's
    `file://${IOS_APP}/Documents/accounts/alice/attachments/x.bin`,
    `file://${IOS_APP}/tmp/../Documents/db.sqlite`,
    `file://${IOS_APP}/tmp/%2E%2E/Documents/db.sqlite`,
    `file://${IOS_APP}/tmp/`, // the folder itself
    `file://${IOS_APP}/tmp/a.mp4#x`,
    "file:///var/mobile/Containers/Data/Application/B/tmp/x.mp4", // another app's
  ]) {
    await manager.discardCompressed(uri, pick);
  }
  expect(mockDeleted).toEqual([]);
});

it("names the compressors' folders from the cache directory, and nothing for none", () => {
  const iosCaches = `file://${IOS_APP}/Library/Caches/`;
  expect(isCompressorOutput(`file:///private${IOS_APP}/tmp/x.mp4`, iosCaches)).toBe(true);
  expect(isCompressorOutput(`file://${IOS_APP}/Library/Caches/x.jpg`, iosCaches)).toBe(true);
  expect(isCompressorOutput(`file://${IOS_APP}/Library/x.mp4`, iosCaches)).toBe(false);
  // Android has no tmp/ beside its cache: only the cache.
  const android = "file:///data/user/0/com.example.anchat.dev/cache/";
  expect(
    isCompressorOutput("file:///data/user/0/com.example.anchat.dev/cache/v.mp4", android),
  ).toBe(true);
  expect(isCompressorOutput("file:///data/user/0/com.example.anchat.dev/tmp/v.mp4", android)).toBe(
    false,
  );
  expect(isCompressorOutput("file:///cache/v.mp4", null)).toBe(false);
});

it("never deletes the pick when the compressor handed it back under another spelling", async () => {
  await manager.discardCompressed(
    "file:///private/var/mobile/Containers/Data/Application/A/Library/Caches/ImagePicker/My%20Clip.mp4",
    "file:///var/mobile/Containers/Data/Application/A/Library/Caches/ImagePicker/My Clip.mp4",
  );
  expect(mockDeleted).toEqual([]);
});

it("deletes the picker's copy, never a photo-library asset the user picked", async () => {
  await manager.discardPicked("file:///cache/ImagePicker/51e0f98f.png");
  await manager.discardPicked("file:///cache/DocumentPicker/report.pdf");
  await manager.discardPicked("file:///cache/accounts/alice/voice/memo.m4a");
  await manager.discardPicked("ph://ABCD-1234");
  await manager.discardPicked("file:///cache/accounts/bob/voice/memo.m4a"); // not the open account's
  await manager.discardPicked("file:///storage/emulated/0/DCIM/Camera/IMG_1.jpg");
  expect(mockDeleted).toEqual([
    "file:///cache/ImagePicker/51e0f98f.png",
    "file:///cache/DocumentPicker/report.pdf",
    "file:///cache/accounts/alice/voice/memo.m4a",
  ]);
});
