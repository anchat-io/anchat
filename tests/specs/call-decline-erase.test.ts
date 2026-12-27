/**
 * The declines Android's notification keeps (the sealed ledger) go with their account.
 *
 *   - an account erase (Forget, Vanish, a removed device) erases that account's declines;
 *   - the launch sweep erases only the declines of accounts no longer on this phone, read from the
 *     device's account registry — never "everything but the signed-in account", which the launch
 *     may not know yet — and erases nothing when the registry cannot be read;
 *   - the sweep's call keeps a ring declined before the first unlock (it names no account): the
 *     native filter is pinned in call-decline-task-android.test.ts.
 *
 * The phone's sealed records of rings, taps and pushes (Android, `PhoneRecords.kt`) go the same
 * way, at the same two sites; the sign-out's and the removed device's call sites are pinned in
 * native-stores-sealed.test.ts.
 *
 * Runs the real `eraseAccountFiles` with the file system, the storage and the native module faked.
 */
const mockErased: { accountId: string | null; keep: string[] | null }[] = [];
const mockRecordsErased: { accountId: string | null; keep: string[] | null }[] = [];
jest.mock("anchat-ntfy", () => ({
  eraseNtfyCallDeclines: async (accountId: string | null, keep: string[] | null) =>
    void mockErased.push({ accountId, keep }),
  eraseNtfyPhoneRecords: async (accountId: string | null, keep: string[] | null) =>
    void mockRecordsErased.push({ accountId, keep }),
  listNtfyCallDeclines: async () => [],
  settleNtfyCallDecline: async () => undefined,
}));
jest.mock("anchat-notify", () => ({
  eraseNotificationDirectory: async () => undefined,
  eraseNotificationDirectoriesExcept: async () => undefined,
  logTagOf: () => "#nokey",
}));
jest.mock("expo-file-system/legacy", () => ({
  cacheDirectory: "file:///cache/",
  documentDirectory: "file:///docs/",
  deleteAsync: async () => undefined,
  readDirectoryAsync: async () => [],
  getInfoAsync: async () => ({ exists: false, isDirectory: true }),
}));
jest.mock("@react-native-async-storage/async-storage", () => ({
  __esModule: true,
  default: { getItem: async () => null },
}));
jest.mock("@/data/crypto/mnemonic/SeedStorage", () => ({
  SeedStorage: { readDeviceAccountsStrict: async () => [] },
}));
jest.mock("expo-crypto", () => ({}));
jest.mock("@/shared/persistentCache", () => ({ __esModule: true, default: {} }));
jest.mock("expo-image", () => ({
  Image: { clearDiskCache: async () => true, clearMemoryCache: async () => true },
}));

import { Platform } from "react-native";
import {
  eraseAccountFiles,
  sweepFilesOfUnknownAccounts,
  sweepNotificationDirectories,
} from "@/features/settings/services/eraseAccountFiles";

beforeAll(() => {
  (Platform as { OS: string }).OS = "android";
});
afterAll(() => {
  (Platform as { OS: string }).OS = "ios";
});
beforeEach(() => {
  mockErased.length = 0;
  mockRecordsErased.length = 0;
});

describe("the declines the notification kept go with their account", () => {
  it("an account erase erases that account's declines", async () => {
    await eraseAccountFiles("alice");
    // MUTATION: not called — an erased account's declines stay for up to a day.
    expect(mockErased).toEqual([{ accountId: "alice", keep: null }]);
  });

  it("the launch sweep erases only those of accounts no longer on this phone, by the registry", async () => {
    await sweepFilesOfUnknownAccounts(async () => new Set(["alice", "bob"]));
    // MUTATION: by the signed-in account — every other account's declines go.
    expect(mockErased).toEqual([{ accountId: null, keep: ["alice", "bob"] }]);
  });

  it("erases nothing when the accounts on this phone cannot be told", async () => {
    await sweepFilesOfUnknownAccounts(async () => null);
    await sweepFilesOfUnknownAccounts(async () => {
      throw new Error("registry unreadable");
    });
    // MUTATION: "cannot tell" read as "nobody" — every pending decline goes at launch.
    expect(mockErased).toEqual([]);
  });

  it("the signed-in account not known yet erases nothing: the directory sweep never touches them", async () => {
    // The launch effect runs before the session is restored: nobody is signed in yet.
    await sweepNotificationDirectories(
      async () => undefined,
      () => null,
    );
    // MUTATION: swept beside the directories by the signed-in account — null is "keep nobody",
    //   and every owed decline and the ledger's key go at launch.
    expect(mockErased).toEqual([]);
  });
});

describe("the phone's sealed records of rings, taps and pushes go the same way", () => {
  it("an account erase erases what the records hold of it, as the declines are erased", async () => {
    await eraseAccountFiles("alice");
    // MUTATION: not called — an erased account's call, conversation and account ids and its push
    //   topic outlive it in the records.
    expect(mockRecordsErased).toEqual([{ accountId: "alice", keep: null }]);
    expect(mockRecordsErased).toEqual(mockErased);
  });

  it("the launch sweep erases by the device's registry, never by the signed-in account", async () => {
    await sweepFilesOfUnknownAccounts(async () => new Set(["alice", "bob"]));
    expect(mockRecordsErased).toEqual([{ accountId: null, keep: ["alice", "bob"] }]);
    await sweepNotificationDirectories(
      async () => undefined,
      () => null,
    );
    expect(mockRecordsErased).toEqual([{ accountId: null, keep: ["alice", "bob"] }]);
  });

  it("erases nothing when the accounts on this phone cannot be told", async () => {
    await sweepFilesOfUnknownAccounts(async () => null);
    expect(mockRecordsErased).toEqual([]);
  });
});
