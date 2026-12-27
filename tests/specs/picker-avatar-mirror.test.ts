/**
 * The copy of an account's avatar the login picker draws is made while
 * the account is signed in, from what the app already holds or one download with
 * the session, and only for the avatar the account has NOW.
 *
 *   - cache hit → no download; miss → one download with the avatar's own key;
 *   - a copy already held for this avatar → nothing at all (no download);
 *   - a new avatar → a new copy, the old one gone;
 *   - an avatar the device cannot open (a bare CID without its key) → no
 *     network, no file, no pretence;
 *   - a download that fails THROWS and writes nothing;
 *   - an account that left the device while the download ran gets no file;
 *   - a Forget that lands BETWEEN the registry check and the write erases the
 *     copy that write makes (no file left for a launch sweep to find);
 *   - an avatar the account removed → the copy erased and the record's url
 *     cleared; a step that only lacks the picture keeps both.
 */
jest.mock("expo-file-system/legacy", () => require("../helpers/memoryFs").memoryFs());
const mockDownload = jest.fn();
jest.mock("@/services/AttachmentService", () => ({
  downloadUserAvatar: (...args: unknown[]) => mockDownload(...args),
}));
const mockProxyFetch = jest.fn();
jest.mock("@/shared/proxyClient", () => ({
  proxyFetchImage: (...args: unknown[]) => mockProxyFetch(...args),
}));
const mockCached = jest.fn();
jest.mock("@/shared/avatarCache", () => ({
  getCachedAvatarUri: (...args: unknown[]) => mockCached(...args),
}));
import * as FileSystem from "expo-file-system/legacy";
import AsyncStorage from "@react-native-async-storage/async-storage";
import type { MemoryFs } from "../helpers/memoryFs";

import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as deviceKey from "anchat-device-key";
import {
  forgetOwnPickerAvatar,
  mirrorOwnAvatar,
} from "@/features/auth/services/pickerAvatarMirror";
import { erasePickerAvatar, pickerAvatarPathFor, pickerAvatarUri } from "@/shared/pickerAvatar";
import { pickerAvatarDirFor, setMediaAccount } from "@/shared/mediaPaths";
import { holdMediaKey, readSealedMedia, writeSealedMediaBase64 } from "@/shared/plainMedia";
import { getWrapKey } from "@/data/crypto/v2/secretStore";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { DeviceAccountNamesLockedError, SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";

const fs = FileSystem as unknown as MemoryFs;
const BYTES = new Uint8Array([1, 2, 3, 4]);
const BYTES_B64 = Buffer.from(BYTES).toString("base64");
const OWN = {
  rootId: "root-1",
  userId: "user-1",
  avatarUrl: "bafy-mine",
  avatarEncryptionKey: "k",
};

beforeAll(() => runRngHealthCheck());

import { forgetDeviceRegistry } from "../helpers/deviceRegistry";

beforeEach(async () => {
  fs.__reset();
  // The copy is sealed under its root's key: both roots have a wrap key.
  await getWrapKey("root-1");
  await getWrapKey("root-2");
  jest.clearAllMocks();
  mockCached.mockResolvedValue(null);
  mockDownload.mockResolvedValue({ decryptedData: BYTES });
  await AsyncStorage.clear();
  // The registry lives beside the keys: cleared with the phone store.
  forgetDeviceRegistry();
  await SeedStorage.registerDeviceAccount({ rootId: "root-1", userId: "user-1", username: "ann" });
});

/** The picture the picker would show for this root: the envelope opened under the root's key. */
const stored = async (rootId: string, url: string) => {
  const uri = await pickerAvatarUri(rootId, url);
  return uri ? Buffer.from(await readSealedMedia(uri)).toString("base64") : undefined;
};

describe("mirrorOwnAvatar", () => {
  it("downloads once with the avatar's own key and keeps the decrypted bytes", async () => {
    expect(await mirrorOwnAvatar(OWN)).toEqual({ kind: "saved" });
    expect(mockDownload).toHaveBeenCalledTimes(1);
    expect(mockDownload).toHaveBeenCalledWith("bafy-mine", "k");
    expect(await stored("root-1", "bafy-mine")).toBe(BYTES_B64);
  });

  it("copies the account's own cache when the app already fetched the avatar — no download", async () => {
    const cachedFile = "file:///cache/accounts/user-1/avatars/avatar-x.jpg";
    await FileSystem.makeDirectoryAsync("file:///cache/accounts/user-1/avatars/", {
      intermediates: true,
    });
    // The account's avatar cache holds an envelope at rest; the
    // mirror opens it through the gate and keeps the bytes for the picker.
    setMediaAccount("user-1");
    holdMediaKey("user-1", new Uint8Array(32).fill(5));
    await writeSealedMediaBase64(cachedFile, BYTES_B64);
    mockCached.mockResolvedValue(cachedFile);

    expect(await mirrorOwnAvatar(OWN)).toEqual({ kind: "saved" });
    // The cache is looked up under the key UserAvatar writes an own avatar to.
    expect(mockCached).toHaveBeenCalledWith("user_avatar_user-1_bafy-mine");
    expect(mockDownload).not.toHaveBeenCalled();
    expect(await stored("root-1", "bafy-mine")).toBe(BYTES_B64);
  });

  it("does nothing when the device already holds a copy of THIS avatar", async () => {
    await mirrorOwnAvatar(OWN);
    mockDownload.mockClear();
    // MUTATION: no held-check — every sign-in and every profile change downloads again.
    expect(await mirrorOwnAvatar(OWN)).toEqual({ kind: "held" });
    expect(mockDownload).not.toHaveBeenCalled();
  });

  it("makes a new copy for a new avatar and drops the old one", async () => {
    await mirrorOwnAvatar(OWN);
    mockDownload.mockResolvedValue({ decryptedData: new Uint8Array([9, 9]) });
    expect(await mirrorOwnAvatar({ ...OWN, avatarUrl: "bafy-new" })).toEqual({ kind: "saved" });
    expect(await pickerAvatarUri("root-1", "bafy-mine")).toBeNull();
    expect(await stored("root-1", "bafy-new")).toBe(Buffer.from([9, 9]).toString("base64"));
  });

  it("fetches an NFT / external avatar (no key) through the proxy and keeps its base64", async () => {
    mockProxyFetch.mockResolvedValue(`data:image/png;base64,${BYTES_B64}`);
    const nft = { rootId: "root-1", userId: "user-1", avatarUrl: "https://cdn.example/nft.png" };
    expect(await mirrorOwnAvatar(nft)).toEqual({ kind: "saved" });
    expect(mockProxyFetch).toHaveBeenCalledWith("https://cdn.example/nft.png");
    expect(mockDownload).not.toHaveBeenCalled();
    expect(await stored("root-1", nft.avatarUrl)).toBe(BYTES_B64);
  });

  it("will not keep a bare storage CID without its key — that is ciphertext, not a picture", async () => {
    const outcome = await mirrorOwnAvatar({
      rootId: "root-1",
      userId: "user-1",
      avatarUrl: "bafy-x",
    });
    expect(outcome).toEqual({ kind: "unopenable" });
    expect(mockDownload).not.toHaveBeenCalled();
    expect(mockProxyFetch).not.toHaveBeenCalled();
    expect(await pickerAvatarUri("root-1", "bafy-x")).toBeNull();
  });

  it("THROWS when the download fails, and writes nothing", async () => {
    mockDownload.mockRejectedValue(new Error("HTTP_504"));
    await expect(mirrorOwnAvatar(OWN)).rejects.toThrow("HTTP_504");
    expect(await pickerAvatarUri("root-1", "bafy-mine")).toBeNull();
    expect(fs.__dirs.has(pickerAvatarDirFor("root-1"))).toBe(false);
  });

  it("keeps the held copy when a later download fails", async () => {
    await mirrorOwnAvatar(OWN);
    mockDownload.mockRejectedValue(new Error("HTTP_504"));
    await expect(mirrorOwnAvatar({ ...OWN, avatarUrl: "bafy-new" })).rejects.toThrow("HTTP_504");
    // The record may still name the old avatar; its picture is still true.
    expect(await pickerAvatarUri("root-1", "bafy-mine")).not.toBeNull();
  });

  it("writes nothing for an account that was Forgotten while the download ran", async () => {
    mockDownload.mockImplementation(async () => {
      await SeedStorage.removeDeviceAccount("root-1");
      return { decryptedData: BYTES };
    });
    // MUTATION: no re-read of the registry before the write — an erased account's picture is left behind.
    expect(await mirrorOwnAvatar(OWN)).toEqual({ kind: "account_gone" });
    expect(fs.__files.has(pickerAvatarPathFor("root-1", "bafy-mine"))).toBe(false);
  });

  it("a Forget landing between the registry check and the write erases what the write makes", async () => {
    // The registry still lists the account when it is read; the Forget removes
    // the entry and asks for the erase right after — before the write.
    const real = SeedStorage.readDeviceAccountsStrict.bind(SeedStorage);
    let erased: Promise<void> = Promise.resolve();
    jest.spyOn(SeedStorage, "readDeviceAccountsStrict").mockImplementationOnce(async () => {
      const listed = await real();
      const removed = SeedStorage.removeDeviceAccount("root-1");
      erased = removed.then(() => erasePickerAvatar("root-1"));
      await removed;
      // Let everything the erase can do on its own happen. On the lane it waits
      // for the turn this check and the write hold.
      await new Promise(resolve => setImmediate(resolve));
      return listed;
    });

    expect(await mirrorOwnAvatar(OWN)).toEqual({ kind: "saved" });
    await erased;

    // MUTATION: the check and the write off the lane — the erase runs between
    // them, the write follows it, and the erased account's picture stays.
    expect(fs.__files.has(pickerAvatarPathFor("root-1", "bafy-mine"))).toBe(false);
    expect(await pickerAvatarUri("root-1", "bafy-mine")).toBeNull();
  });

  it("an erase that ran first is what the check finds: nothing is written after it", async () => {
    await SeedStorage.removeDeviceAccount("root-1");
    await erasePickerAvatar("root-1");
    expect(await mirrorOwnAvatar(OWN)).toEqual({ kind: "account_gone" });
    expect(fs.__dirs.has(pickerAvatarDirFor("root-1"))).toBe(false);
  });

  it("THROWS, and writes nothing, when the registry cannot be read: 'could not tell' is not 'gone'", async () => {
    (AsyncStorage as unknown as { __failReads: (m: string | null) => void }).__failReads(
      "storage unavailable",
    );
    try {
      await expect(mirrorOwnAvatar(OWN)).rejects.toThrow("storage unavailable");
    } finally {
      (AsyncStorage as unknown as { __failReads: (m: string | null) => void }).__failReads(null);
    }
    expect(await pickerAvatarUri("root-1", "bafy-mine")).toBeNull();
  });

  it("keeps two accounts' copies apart", async () => {
    await SeedStorage.registerDeviceAccount({
      rootId: "root-2",
      userId: "user-2",
      username: "bob",
    });
    await mirrorOwnAvatar(OWN);
    mockDownload.mockResolvedValue({ decryptedData: new Uint8Array([7]) });
    await mirrorOwnAvatar({
      rootId: "root-2",
      userId: "user-2",
      avatarUrl: "bafy-mine",
      avatarEncryptionKey: "k2",
    });
    expect(await stored("root-1", "bafy-mine")).toBe(BYTES_B64);
    expect(await stored("root-2", "bafy-mine")).toBe(Buffer.from([7]).toString("base64"));
  });
});

describe("forgetOwnPickerAvatar: a removed avatar leaves the picker", () => {
  const NFT = "https://cdn.example/nft.png";
  const record = async (rootId: string) =>
    (await SeedStorage.readDeviceAccountsStrict()).find(a => a.rootId === rootId);

  beforeEach(async () => {
    mockProxyFetch.mockResolvedValue(`data:image/png;base64,${BYTES_B64}`);
    await SeedStorage.updateDeviceAccount({ rootId: "root-1", userId: "user-1", avatarUrl: NFT });
    await mirrorOwnAvatar({ rootId: "root-1", userId: "user-1", avatarUrl: NFT });
  });

  it("removing the avatar clears the record and erases the picker's copy", async () => {
    expect(await stored("root-1", NFT)).toBe(BYTES_B64);
    await forgetOwnPickerAvatar("root-1");
    // MUTATION: the record keeps the url — the picker still looks for the old picture.
    expect(await record("root-1")).toEqual({ rootId: "root-1", userId: "user-1", username: "ann" });
    // MUTATION: the file is left — the picker still draws the old picture.
    expect(await pickerAvatarUri("root-1", NFT)).toBeNull();
    expect(fs.__dirs.has(pickerAvatarDirFor("root-1"))).toBe(false);
  });

  it("leaves another account's avatar and copy alone", async () => {
    await SeedStorage.registerDeviceAccount({ rootId: "root-2", userId: "user-2", avatarUrl: NFT });
    await mirrorOwnAvatar({ rootId: "root-2", userId: "user-2", avatarUrl: NFT });
    await forgetOwnPickerAvatar("root-1");
    expect((await record("root-2"))?.avatarUrl).toBe(NFT);
    expect(await stored("root-2", NFT)).toBe(BYTES_B64);
  });

  it("a signup step without a picture keeps the record and the copy", async () => {
    await SeedStorage.updateDeviceAccount({ rootId: "root-1", userId: "user-1", username: "ann" });
    expect((await record("root-1"))?.avatarUrl).toBe(NFT);
    expect(await stored("root-1", NFT)).toBe(BYTES_B64);
  });

  it("a new avatar replaces the old one in the record and on disk", async () => {
    mockDownload.mockResolvedValue({ decryptedData: new Uint8Array([9, 9]) });
    await SeedStorage.updateDeviceAccount({
      rootId: "root-1",
      userId: "user-1",
      avatarUrl: "bafy-new",
    });
    await mirrorOwnAvatar({ ...OWN, avatarUrl: "bafy-new" });
    expect((await record("root-1"))?.avatarUrl).toBe("bafy-new");
    expect(await pickerAvatarUri("root-1", NFT)).toBeNull();
    expect(await stored("root-1", "bafy-new")).toBe(Buffer.from([9, 9]).toString("base64"));
  });

  it("an avatar set again after a removal is copied again", async () => {
    await forgetOwnPickerAvatar("root-1");
    await SeedStorage.updateDeviceAccount({ rootId: "root-1", userId: "user-1", avatarUrl: NFT });
    expect(await mirrorOwnAvatar({ rootId: "root-1", userId: "user-1", avatarUrl: NFT })).toEqual({
      kind: "saved",
    });
    expect(await stored("root-1", NFT)).toBe(BYTES_B64);
  });

  it("while the device is locked the copy is erased and the record waits, refused by name", async () => {
    const keys = deviceKey as unknown as { __setLocked: (l: boolean) => void };
    keys.__setLocked(true);
    try {
      await expect(forgetOwnPickerAvatar("root-1")).rejects.toBeInstanceOf(
        DeviceAccountNamesLockedError,
      );
    } finally {
      keys.__setLocked(false);
    }
    expect(await pickerAvatarUri("root-1", NFT)).toBeNull();
    expect((await record("root-1"))?.avatarUrl).toBe(NFT);
    // The pass after the unlock finishes it.
    await forgetOwnPickerAvatar("root-1");
    expect((await record("root-1"))?.avatarUrl).toBeUndefined();
  });

  it("the sync clears only with the decrypted profile in hand, and retries after the unlock", () => {
    const sync = readFileSync(
      join(__dirname, "../../src/providers/useDeviceAccountAvatarSync.ts"),
      "utf8",
    );
    // MUTATION: the clear outside the profile gate — a row seeded at sign-in wipes the picture.
    expect(sync).toMatch(
      /if \(!avatarUrl\) \{[\s\S]*?if \(user\.profile_version !== null\) \{\s*await forgetOwnPickerAvatar\(rootId\);/,
    );
    expect(sync).toMatch(
      /err instanceof DeviceAccountNamesLockedError[\s\S]*?waitingForUnlock = true/,
    );
    expect(sync).toMatch(/next === "active" && waitingForUnlock/);
  });
});
