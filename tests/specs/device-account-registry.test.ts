/**
 * The device-account registry tells "unreadable" from "empty".
 *
 * The launch sweeps delete every account's database, files and keys that the
 * registry does not name, and add/remove rewrite it from what they read. Read
 * as "empty", an unreadable or corrupt registry deleted every account's data
 * and dropped every other account from the registry. Only the display reader
 * (the account picker) may show an unreadable registry as no accounts.
 *
 * The registry's membership is the device roots item in the secure store
 * (`deviceRoots.ts`); the phone store keeps each account's attributes (tier,
 * waiting) under `anchat-device-attributes-v1`; the list older builds kept in
 * the phone store (`anchat-device-accounts-v5`) is migrated on the first read.
 */
const mockStore: Record<string, string> = {};
let mockBroken = false;
const mockWrites: string[] = [];
jest.mock("@react-native-async-storage/async-storage", () => ({
  __esModule: true,
  default: {
    getItem: async (k: string) => {
      if (mockBroken) throw new Error("storage unavailable");
      return k in mockStore ? mockStore[k] : null;
    },
    setItem: async (k: string, v: string) => {
      if (mockBroken) throw new Error("storage unavailable");
      mockWrites.push(k);
      mockStore[k] = v;
    },
    removeItem: async (k: string) => {
      mockWrites.push(k);
      delete mockStore[k];
    },
    multiRemove: async (ks: string[]) => {
      for (const k of ks) {
        mockWrites.push(k);
        delete mockStore[k];
      }
    },
    multiGet: async (ks: string[]) => {
      if (mockBroken) throw new Error("storage unavailable");
      return ks.map(k => [k, k in mockStore ? mockStore[k] : null]);
    },
    getAllKeys: async () => Object.keys(mockStore),
  },
}));
jest.mock("react-native", () => ({ Platform: { OS: "ios" } }));
jest.mock("@/data/crypto/mnemonic/MnemonicManager", () => ({ MnemonicManager: {} }));
jest.mock("@/shared/keychain/keychainLock", () => ({
  KeychainLockedError: class extends Error {},
  isKeychainLockError: () => false,
  isDeviceLockWait: () => false,
}));
jest.mock("@/shared/purgeLedger", () => ({ cancelPendingPurge: async () => undefined }));

import * as SecureStore from "expo-secure-store";
import * as deviceKey from "anchat-device-key";
import { DeviceAccountNamesLockedError, SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { forgetDeviceRootsCopy } from "@/data/crypto/mnemonic/deviceRoots";
import { forgetDeviceRegistry, storedDeviceRoots } from "../helpers/deviceRegistry";

/** The list older builds kept in the phone store: read once, migrated, removed. */
const KEY = "anchat-device-accounts-v5";
const ATTRS = "anchat-device-attributes-v1";

const PROFILE = (rootId: string) => `anchat-device-account-profile-${rootId}`;

beforeEach(async () => {
  for (const k of ["r1", "r2", "r3"]) await SecureStore.deleteItemAsync(PROFILE(k));
  for (const k of Object.keys(mockStore)) delete mockStore[k];
  mockBroken = false;
  mockWrites.length = 0;
  forgetDeviceRegistry();
});

it("the strict reader throws on an unreadable or corrupt registry, and reads none as empty", async () => {
  expect(await SeedStorage.readDeviceAccountsStrict()).toEqual([]);
  mockStore[KEY] = "{not json";
  await expect(SeedStorage.readDeviceAccountsStrict()).rejects.toThrow();
  mockStore[KEY] = JSON.stringify({ rootId: "r1" });
  await expect(SeedStorage.readDeviceAccountsStrict()).rejects.toThrow();
  delete mockStore[KEY];
  mockStore[ATTRS] = "[not an object]";
  await expect(SeedStorage.readDeviceAccountsStrict()).rejects.toThrow();
  delete mockStore[ATTRS];
  await SecureStore.setItemAsync("anchat-device-roots-v1", '{"r1":true}');
  forgetDeviceRootsCopy(); // read from the secure store, not this process's copy
  await expect(SeedStorage.readDeviceAccountsStrict()).rejects.toThrow();
  forgetDeviceRegistry();
  mockBroken = true;
  await expect(SeedStorage.readDeviceAccountsStrict()).rejects.toThrow();
  // The picker still shows no accounts rather than failing.
  expect(await SeedStorage.listDeviceAccounts()).toEqual([]);
});

it("adding an account to a registry it cannot read never overwrites the others", async () => {
  mockStore[KEY] = JSON.stringify([{ rootId: "r1", userId: "alice" }]);
  mockBroken = true;
  // The sign-in's registration throws: no session is published over a registry it cannot read.
  await expect(
    SeedStorage.registerDeviceAccount({ rootId: "r2", userId: "bob" }),
  ).rejects.toThrow();
  // Removing throws: the erase that asked is told the account is still here.
  await expect(SeedStorage.removeDeviceAccount("r1")).rejects.toThrow();
  mockBroken = false;
  expect(mockWrites).toEqual([]);
  expect(JSON.parse(mockStore[KEY])).toEqual([{ rootId: "r1", userId: "alice" }]);
  expect(storedDeviceRoots()).toBeNull();
});

describe("what names an account is never in AsyncStorage", () => {
  it("an added account's names go to its Keychain item; the list keeps its root id and tier", async () => {
    await SeedStorage.registerDeviceAccount({
      rootId: "r1",
      userId: "u-alice",
      username: "alice",
      displayName: "Alice A",
      solAddress: "So1anaAddr",
      avatarUrl: "bafy-avatar",
      tier: "VIP" as never,
    });
    // MUTATION: the entry written whole to the phone store — the names are readable from a copy.
    expect(JSON.parse(mockStore[ATTRS])).toEqual({ r1: { tier: "VIP" } });
    expect(mockStore[ATTRS]).not.toMatch(/alice|So1ana|bafy|u-alice/);
    expect(mockStore[KEY]).toBeUndefined();
    // Membership is the secure store's list of roots, beside the keys.
    expect(storedDeviceRoots()).toEqual(["r1"]);
    // The item keeps the user id (a locked boot needs it) and the names SEALED under the root's
    // history key: readable only while the device is unlocked.
    const item = JSON.parse((await SecureStore.getItemAsync(PROFILE("r1")))!);
    expect(Object.keys(item).sort()).toEqual(["names", "userId"]);
    expect(item.userId).toBe("u-alice");
    expect(item.names).toMatch(/^profh1:/);
    // MUTATION: the names written in the clear in the item — a Keychain read gives them up locked.
    expect(item.names).not.toMatch(/alice|So1ana|bafy/);
    // Every reader still sees one account.
    expect(await SeedStorage.readDeviceAccountsStrict()).toEqual([
      expect.objectContaining({ rootId: "r1", userId: "u-alice", username: "alice", tier: "VIP" }),
    ]);
  });

  it("while the device is locked the names are locked, never absent, and the user id is read", async () => {
    await SeedStorage.registerDeviceAccount({ rootId: "r1", userId: "u-alice", username: "alice" });
    const keys = deviceKey as unknown as { __setLocked: (l: boolean) => void };
    keys.__setLocked(true);
    try {
      expect(await SeedStorage.readDeviceAccountsStrict()).toEqual([
        { rootId: "r1", userId: "u-alice", namesLocked: true },
      ]);
    } finally {
      keys.__setLocked(false);
    }
  });

  it("the ids alone are read without opening the names: no history key, no secure-element read", async () => {
    await SeedStorage.registerDeviceAccount({ rootId: "r1", userId: "u-alice", username: "alice" });
    const keys = deviceKey as unknown as { __setLocked: (l: boolean) => void };
    // Locked: any open of the names would answer `namesLocked`; the ids read never asks.
    keys.__setLocked(true);
    try {
      // MUTATION: the names opened for the ids — every launch sweep queues on the secure
      // element the login screen is waiting for.
      expect(await SeedStorage.readDeviceAccountIdsStrict()).toEqual([
        { rootId: "r1", userId: "u-alice" },
      ]);
    } finally {
      keys.__setLocked(false);
    }
  });

  it("an item with names in the clear is at-rest layout 1, refused by name", async () => {
    mockStore[KEY] = JSON.stringify([{ rootId: "r1" }]);
    await SecureStore.setItemAsync(PROFILE("r1"), JSON.stringify({ userId: "u1", username: "a" }));
    await expect(SeedStorage.readDeviceAccountsStrict()).rejects.toThrow(/layout 1/);
  });

  it("a later update keeps what it does not name", async () => {
    await SeedStorage.registerDeviceAccount({ rootId: "r1", userId: "u1", username: "alice" });
    await SeedStorage.updateDeviceAccount({ rootId: "r1", userId: "u1", tier: "PREMIUM" as never });
    expect(await SeedStorage.readDeviceAccountsStrict()).toEqual([
      { rootId: "r1", userId: "u1", username: "alice", tier: "PREMIUM" },
    ]);
  });

  it("a registry written before is moved once: names to the Keychain, the avatar key nowhere", async () => {
    mockStore[KEY] = JSON.stringify([
      {
        rootId: "r1",
        userId: "u1",
        username: "alice",
        displayName: "Alice",
        solAddress: "So1",
        avatarUrl: "bafy-a",
        avatarEncryptionKey: "secret-avatar-key",
        tier: "VIP",
        waiting: { kind: "join" },
      },
    ]);
    const read = await SeedStorage.readDeviceAccountsStrict();
    expect(read).toEqual([
      {
        rootId: "r1",
        userId: "u1",
        username: "alice",
        displayName: "Alice",
        solAddress: "So1",
        avatarUrl: "bafy-a",
        tier: "VIP",
        waiting: { kind: "join" },
      },
    ]);
    // The old list is gone; its root is listed beside the keys and its attributes kept apart.
    expect(mockStore[KEY]).toBeUndefined();
    expect(storedDeviceRoots()).toEqual(["r1"]);
    expect(JSON.parse(mockStore[ATTRS])).toEqual({
      r1: { tier: "VIP", waiting: { kind: "join" } },
    });
    expect(await SecureStore.getItemAsync(PROFILE("r1"))).not.toContain("secret-avatar-key");
  });

  it("a profile item that cannot be read is the registry unreadable, never an account with no name", async () => {
    await SeedStorage.registerDeviceAccount({ rootId: "r1", userId: "u1", username: "alice" });
    const stub = SecureStore as unknown as { __failReads: (m: string | null) => void };
    stub.__failReads("locked");
    try {
      await expect(SeedStorage.readDeviceAccountsStrict()).rejects.toThrow("locked");
    } finally {
      stub.__failReads(null);
    }
  });

  it("removing an account deletes its attributes and its Keychain item; the root goes last", async () => {
    await SeedStorage.registerDeviceAccount({ rootId: "r1", userId: "u1", username: "alice" });
    await SeedStorage.removeDeviceAccount("r1");
    expect(JSON.parse(mockStore[ATTRS])).toEqual({});
    expect(await SecureStore.getItemAsync(PROFILE("r1"))).toBeNull();
    // Still listed until the erase that removed it has finished (`forgetDeviceRoot`).
    expect(storedDeviceRoots()).toEqual(["r1"]);
    expect(await SeedStorage.readDeviceAccountsStrict()).toEqual([]);
    await SeedStorage.forgetDeviceRoot("r1");
    expect(storedDeviceRoots()).toEqual([]);
  });
});

describe("an avatar the account removed is cleared; one not known yet is kept", () => {
  const locked = (l: boolean) =>
    (deviceKey as unknown as { __setLocked: (l: boolean) => void }).__setLocked(l);

  it("a signup step without a picture keeps the one the entry holds", async () => {
    await SeedStorage.registerDeviceAccount({ rootId: "r1", userId: "u1", avatarUrl: "bafy-a" });
    // MUTATION: the merge writes undefined over the held avatar — signup loses the picture.
    await SeedStorage.updateDeviceAccount({ rootId: "r1", userId: "u1", username: "alice" });
    expect(await SeedStorage.readDeviceAccountsStrict()).toEqual([
      { rootId: "r1", userId: "u1", username: "alice", avatarUrl: "bafy-a" },
    ]);
  });

  it("a new avatar replaces the old one", async () => {
    await SeedStorage.registerDeviceAccount({ rootId: "r1", userId: "u1", avatarUrl: "bafy-a" });
    await SeedStorage.updateDeviceAccount({ rootId: "r1", userId: "u1", avatarUrl: "bafy-b" });
    expect(await SeedStorage.readDeviceAccountsStrict()).toEqual([
      { rootId: "r1", userId: "u1", avatarUrl: "bafy-b" },
    ]);
  });

  it("clearing the avatar drops its url and keeps everything else", async () => {
    await SeedStorage.registerDeviceAccount({
      rootId: "r1",
      userId: "u1",
      username: "alice",
      displayName: "Alice",
      avatarUrl: "https://cdn.example/nft.png",
      tier: "VIP" as never,
    });
    await SeedStorage.registerDeviceAccount({
      rootId: "r2",
      userId: "u2",
      avatarUrl: "bafy-other",
    });
    await SeedStorage.clearDeviceAccountAvatar("r1");
    expect(await SeedStorage.readDeviceAccountsStrict()).toEqual([
      { rootId: "r1", userId: "u1", username: "alice", displayName: "Alice", tier: "VIP" },
      { rootId: "r2", userId: "u2", avatarUrl: "bafy-other" },
    ]);
    // The names left are still sealed.
    expect(await SecureStore.getItemAsync(PROFILE("r1"))).not.toMatch(/alice|nft/);
  });

  it("clearing an entry with no avatar, or no entry at all, writes nothing", async () => {
    await SeedStorage.registerDeviceAccount({ rootId: "r1", userId: "u1", username: "alice" });
    const before = await SecureStore.getItemAsync(PROFILE("r1"));
    const writesBefore = mockWrites.length;
    await SeedStorage.clearDeviceAccountAvatar("r1");
    await SeedStorage.clearDeviceAccountAvatar("r3");
    expect(await SecureStore.getItemAsync(PROFILE("r1"))).toBe(before);
    expect(await SecureStore.getItemAsync(PROFILE("r3"))).toBeNull();
    expect(mockWrites.length).toBe(writesBefore);
  });

  it("while the device is locked the clear is refused by name and the item keeps its names", async () => {
    await SeedStorage.registerDeviceAccount({
      rootId: "r1",
      userId: "u1",
      username: "alice",
      avatarUrl: "bafy-a",
    });
    const before = await SecureStore.getItemAsync(PROFILE("r1"));
    locked(true);
    try {
      // MUTATION: the item rewritten from the locked read — the names are lost with the avatar.
      await expect(SeedStorage.clearDeviceAccountAvatar("r1")).rejects.toBeInstanceOf(
        DeviceAccountNamesLockedError,
      );
    } finally {
      locked(false);
    }
    expect(await SecureStore.getItemAsync(PROFILE("r1"))).toBe(before);
    // After the unlock the same clear goes through.
    await SeedStorage.clearDeviceAccountAvatar("r1");
    expect(await SeedStorage.readDeviceAccountsStrict()).toEqual([
      { rootId: "r1", userId: "u1", username: "alice" },
    ]);
  });
});
