/**
 * The iOS video compressor writes to the app's `tmp/`, which no erase reached: a send killed mid-upload left a re-encode of the
 * video it was sending there, past Forget, Vanish and destruct. The account
 * erase and the launch sweep now delete the compressor's outputs there — only
 * those, and only where an iOS cache directory says `tmp/` is.
 */
const CACHES = "file:///var/mobile/Containers/Data/Application/APP/Library/Caches/";
const TMP = "file:///var/mobile/Containers/Data/Application/APP/tmp/";
const mockTmp: string[] = [];
const mockDeletedTmp: string[] = [];
const mockDeletedPaths: string[] = [];
jest.mock("expo-file-system/legacy", () => {
  class File {
    uri: string;
    constructor(path: string) {
      this.uri = path;
    }
    get name() {
      return this.uri.split("/").pop() as string;
    }
    delete() {
      mockDeletedTmp.push(this.name);
    }
  }
  class Directory {
    uri: string;
    constructor(path: string) {
      this.uri = path;
    }
    get exists() {
      return this.uri === "file:///var/mobile/Containers/Data/Application/APP/tmp/";
    }
    list() {
      return mockTmp.map(name => new File(`${this.uri}${name}`));
    }
  }
  return {
    cacheDirectory: "file:///var/mobile/Containers/Data/Application/APP/Library/Caches/",
    documentDirectory: "file:///var/mobile/Containers/Data/Application/APP/Documents/",
    deleteAsync: async (path: string) => void mockDeletedPaths.push(path),
    readDirectoryAsync: async () => [],
    getInfoAsync: async () => ({ exists: false }),
    Directory,
    File,
  };
});
jest.mock("@react-native-async-storage/async-storage", () => ({
  __esModule: true,
  default: { getItem: async () => null },
}));
jest.mock("@/data/crypto/mnemonic/SeedStorage", () => ({
  SeedStorage: { readDeviceAccountsStrict: async () => [] },
}));
jest.mock("expo-application", () => ({ applicationId: "com.example.anchat.dev" }));
jest.mock("expo-image", () => ({
  Image: { clearDiskCache: async () => true, clearMemoryCache: async () => true },
}));

import {
  eraseAccountFiles,
  iosTempDirectory,
  sweepFilesOfUnknownAccounts,
} from "@/features/settings/services/eraseAccountFiles";

const OUTPUT = "8C8D7E59-B0FB-4B41-9E40-6E8F2E5A1C3B-1234-0000079F1B7C4C67.mp4";

beforeEach(() => {
  mockTmp.length = 0;
  mockDeletedTmp.length = 0;
  mockDeletedPaths.length = 0;
  mockTmp.push(OUTPUT, "8C8D7E59-B0FB-4B41-9E40-6E8F2E5A1C3B.mp4", "notes.txt", "clip.mp4");
});

it("finds tmp/ only beside an iOS cache directory", () => {
  expect(iosTempDirectory(CACHES)).toBe(TMP);
  expect(iosTempDirectory("file:///data/user/0/com.example.anchat.dev/cache/")).toBeNull();
  expect(iosTempDirectory(null)).toBeNull();
});

it("an account erase deletes the compressor's outputs in tmp/, and nothing else there", async () => {
  await eraseAccountFiles("alice");
  expect(mockDeletedTmp.sort()).toEqual(
    [OUTPUT, "8C8D7E59-B0FB-4B41-9E40-6E8F2E5A1C3B.mp4"].sort(),
  );
});

it("the launch sweep does too, even when it cannot tell which accounts are here", async () => {
  await sweepFilesOfUnknownAccounts(async () => null);
  expect(mockDeletedTmp).toContain(OUTPUT);
  expect(mockDeletedTmp).not.toContain("clip.mp4");
});

it("an account erase clears iOS's URL cache, where its HTTP fetches were kept", async () => {
  await eraseAccountFiles("alice");
  for (const name of ["Cache.db", "Cache.db-shm", "Cache.db-wal", "fsCachedData"]) {
    expect(mockDeletedPaths).toContain(`${CACHES}com.example.anchat.dev/${name}`);
  }
  // Never the folder: other libraries may keep their own files beside it.
  expect(mockDeletedPaths).not.toContain(`${CACHES}com.example.anchat.dev/`);
  expect(mockDeletedPaths).not.toContain(`${CACHES}http-cache/`); // Android's name only
});
