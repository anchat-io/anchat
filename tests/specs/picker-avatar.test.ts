/**
 * The login picker's avatars are LOCAL FILES, found from the
 * device-account record alone.
 *
 * The picker renders with nobody signed in. It used to hand `UserAvatar` a
 * storage CID and a key, which downloaded through a session that could not exist
 * there; whatever it showed was a leftover of the signed-in session's cache, and
 * another account's Forget or Vanish sweep took it. The store held here is what
 * replaced that:
 *
 *   - one file per account, named for the avatar it is a copy of: a record that
 *     moved to a new avatar finds NO file for it, never the old picture;
 *   - written whole or not at all, and a new copy replaces the old one;
 *   - read without a session and without the account being open;
 *   - erased with the account, by root id, and with no other account's;
 *   - swept at launch against the registry's root ids, and only when the
 *     registry could be read.
 */
jest.mock("expo-file-system/legacy", () => require("../helpers/memoryFs").memoryFs());
import { ensureHistoryKey } from "@/data/crypto/v2/historyVault";
import { nativeHistoryKeySource } from "@/infrastructure/keychain/historyKeyNative";
import * as FileSystem from "expo-file-system/legacy";
import type { MemoryFs } from "../helpers/memoryFs";

import {
  erasePickerAvatar,
  pickerAvatarPathFor,
  pickerAvatarUri,
  savePickerAvatar,
} from "@/shared/pickerAvatar";
import { pickerAvatarDirFor, pickerAvatarsDir } from "@/shared/mediaPaths";
import { sweepPickerAvatarsOfUnknownAccounts } from "@/features/settings/services/eraseAccountFiles";
import { purgeWalletArtifacts } from "@/features/settings/services/walletArtifacts";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { deriveMediaKey, readSealedMedia } from "@/shared/plainMedia";
import { decryptBytes } from "@/data/crypto/core/files";

const fs = FileSystem as unknown as MemoryFs;
const PIC_A = Buffer.from("picture-a").toString("base64");
const PIC_B = Buffer.from("picture-b").toString("base64");
const URL_1 = "bafy-first-avatar";
const URL_2 = "bafy-second-avatar";

/** The picture a copy holds, opened the way the picker opens it (the root's key, nobody signed in). */
const pictureOf = async (path: string) =>
  Buffer.from(await readSealedMedia(path)).toString("base64");

beforeAll(() => runRngHealthCheck());
beforeEach(async () => {
  fs.__reset();
  // Every account on the device has its wrap key: the identity is sealed under it
  // from the first sign-in, and the copy's key derives from it.
  for (const root of ["root-1", "root-2", "root-kept", "root-gone", "root-old", "root-new"]) {
    await ensureHistoryKey(nativeHistoryKeySource, root);
  }
});

describe("where a copy lives", () => {
  it("is named from the root id and a digest of the avatar's url, in the documents directory", () => {
    const path = pickerAvatarPathFor("root-1", URL_1);
    expect(path.startsWith("file:///docs/picker-avatars/root-1/")).toBe(true);
    expect(path).toMatch(/\/[0-9a-f]{64}\.img$/);
    // MUTATION: a name that ignores the url — a new avatar would be shown from
    // the old one's file.
    expect(pickerAvatarPathFor("root-1", URL_2)).not.toBe(path);
    // MUTATION: a name that ignores the account — one account's picture under another's name.
    expect(pickerAvatarPathFor("root-2", URL_1)).not.toBe(path);
  });

  it("is under the documents directory, which the OS does not purge — never the cache", () => {
    // MUTATION: cacheDirectory — the OS clears it, and the picker is back to initials.
    expect(pickerAvatarsDir().startsWith(fs.documentDirectory)).toBe(true);
  });
});

describe("reading a copy with nobody signed in", () => {
  it("answers null for an avatar the device does not hold", async () => {
    expect(await pickerAvatarUri("root-1", URL_1)).toBeNull();
  });

  it("answers the file's URI once it is held", async () => {
    await savePickerAvatar("root-1", URL_1, PIC_A);
    expect(await pickerAvatarUri("root-1", URL_1)).toBe(pickerAvatarPathFor("root-1", URL_1));
  });

  it("never answers with another account's copy of the same avatar", async () => {
    await savePickerAvatar("root-1", URL_1, PIC_A);
    expect(await pickerAvatarUri("root-2", URL_1)).toBeNull();
  });

  it("finds no copy for the avatar the record has moved to, nor shows the old one under it", async () => {
    await savePickerAvatar("root-1", URL_1, PIC_A);
    // The record now names URL_2: not held. MUTATION: lookup by account alone.
    expect(await pickerAvatarUri("root-1", URL_2)).toBeNull();
  });

  it("does not take an empty file for a picture", async () => {
    const path = pickerAvatarPathFor("root-1", URL_1);
    await FileSystem.makeDirectoryAsync(pickerAvatarDirFor("root-1"), { intermediates: true });
    await FileSystem.writeAsStringAsync(path, "", { encoding: FileSystem.EncodingType.Base64 });
    expect(await pickerAvatarUri("root-1", URL_1)).toBeNull();
  });

  it("THROWS when the file system cannot answer: 'could not look' is not 'not held'", async () => {
    fs.__unreadable.prefix = pickerAvatarsDir();
    await expect(pickerAvatarUri("root-1", URL_1)).rejects.toThrow("file system unavailable");
  });
});

describe("writing a copy", () => {
  it("keeps the bytes it was given", async () => {
    const path = await savePickerAvatar("root-1", URL_1, PIC_A);
    expect(await pictureOf(path)).toBe(PIC_A);
  });

  it("keeps an ENVELOPE under the root's media key, never the picture in the clear", async () => {
    const path = await savePickerAvatar("root-1", URL_1, PIC_A);
    const onDisk = Buffer.from(fs.__files.get(path) as string, "base64");
    // MUTATION: the base64 written as it was given — a picture anyone with the
    // container reads.
    expect(onDisk.includes(Buffer.from("picture-a"))).toBe(false);
    const wrap = (await nativeHistoryKeySource.read("root-1")) as Uint8Array;
    expect(Buffer.from(decryptBytes(deriveMediaKey(wrap), onDisk)).toString()).toBe("picture-a");
    // Another root's key does not open it.
    const other = (await nativeHistoryKeySource.read("root-2")) as Uint8Array;
    expect(() => decryptBytes(deriveMediaKey(other), onDisk)).toThrow();
  });

  it("seals nothing, and mints no key, for a root with no history key", async () => {
    await expect(savePickerAvatar("root-no-key", URL_1, PIC_A)).rejects.toMatchObject({
      code: "media.key_unavailable",
    });
    expect(await nativeHistoryKeySource.read("root-no-key")).toBeNull();
    expect(await pickerAvatarUri("root-no-key", URL_1)).toBeNull();
  });

  it("replaces the previous avatar's file, so one account holds one picture", async () => {
    await savePickerAvatar("root-1", URL_1, PIC_A);
    const second = await savePickerAvatar("root-1", URL_2, PIC_B);
    // MUTATION: no pruning — the outdated picture stays on the phone after Change photo.
    expect(await FileSystem.readDirectoryAsync(pickerAvatarDirFor("root-1"))).toEqual([
      second.slice(pickerAvatarDirFor("root-1").length),
    ]);
    expect(await pickerAvatarUri("root-1", URL_1)).toBeNull();
    expect(await pickerAvatarUri("root-1", URL_2)).toBe(second);
  });

  it("leaves a half-written copy behind it as no copy at all", async () => {
    fs.__failWrites.message = "disk full";
    await expect(savePickerAvatar("root-1", URL_1, PIC_A)).rejects.toThrow("disk full");
    expect(await pickerAvatarUri("root-1", URL_1)).toBeNull();
  });

  it("never replaces a held copy with a failed one", async () => {
    await savePickerAvatar("root-1", URL_1, PIC_A);
    fs.__failWrites.message = "disk full";
    await expect(savePickerAvatar("root-1", URL_1, PIC_B)).rejects.toThrow("disk full");
    expect(await pictureOf(pickerAvatarPathFor("root-1", URL_1))).toBe(PIC_A);
  });

  it("writes into its own account's directory only", async () => {
    await savePickerAvatar("root-1", URL_1, PIC_A);
    await savePickerAvatar("root-2", URL_1, PIC_B);
    expect(await pickerAvatarUri("root-1", URL_1)).not.toBe(await pickerAvatarUri("root-2", URL_1));
    expect(await pictureOf(pickerAvatarPathFor("root-1", URL_1))).toBe(PIC_A);
  });
});

describe("erasing with the account", () => {
  it("removes that account's copy and no other's", async () => {
    await savePickerAvatar("root-1", URL_1, PIC_A);
    await savePickerAvatar("root-2", URL_1, PIC_B);
    await erasePickerAvatar("root-1");
    expect(await pickerAvatarUri("root-1", URL_1)).toBeNull();
    expect(await pickerAvatarUri("root-2", URL_1)).not.toBeNull();
  });

  it("is no error when there is nothing to erase", async () => {
    await expect(erasePickerAvatar("root-never-had-one")).resolves.toBeUndefined();
  });

  it("throws when the delete is refused, so the durable purge names it and retries", async () => {
    await savePickerAvatar("root-1", URL_1, PIC_A);
    fs.__refuseDelete.add(pickerAvatarDirFor("root-1"));
    await expect(erasePickerAvatar("root-1")).rejects.toThrow("delete refused");
  });
});

describe("Forget and Vanish (purgeWalletArtifacts, by root id)", () => {
  it("leaves no avatar of the erased account for the picker, and keeps the other account's", async () => {
    await savePickerAvatar("root-1", URL_1, PIC_A);
    await savePickerAvatar("root-2", URL_1, PIC_B);

    await purgeWalletArtifacts("root-1");

    // MUTATION: drop the "picker-avatar" step from purgeWalletArtifacts.
    expect(await pickerAvatarUri("root-1", URL_1)).toBeNull();
    expect(fs.__dirs.has(pickerAvatarDirFor("root-1"))).toBe(false);
    expect(await pickerAvatarUri("root-2", URL_1)).not.toBeNull();
  });

  it("names the avatar among the artifacts that survived when its delete is refused", async () => {
    await savePickerAvatar("root-1", URL_1, PIC_A);
    fs.__refuseDelete.add(pickerAvatarDirFor("root-1"));
    await expect(purgeWalletArtifacts("root-1")).rejects.toThrow(/picker-avatar/);
  });
});

describe("the launch sweep", () => {
  it("deletes the copies of accounts the registry no longer lists, and keeps the listed ones", async () => {
    await savePickerAvatar("root-kept", URL_1, PIC_A);
    await savePickerAvatar("root-gone", URL_1, PIC_B);

    await sweepPickerAvatarsOfUnknownAccounts(async () => ["root-kept"]);

    // MUTATION: a sweep that keeps everything / deletes everything.
    expect(await pickerAvatarUri("root-kept", URL_1)).not.toBeNull();
    expect(await pickerAvatarUri("root-gone", URL_1)).toBeNull();
  });

  it("refuses a root id its directory name could not give back", () => {
    // The gate reads the root id out of the path to find the key: an id that
    // safeName would change cannot be named back (a root id is hex, so none is).
    expect(() => pickerAvatarDirFor("root/odd id")).toThrow(/survive safeName/);
  });

  it("deletes NOTHING when the registry cannot be read", async () => {
    await savePickerAvatar("root-1", URL_1, PIC_A);
    await sweepPickerAvatarsOfUnknownAccounts(async () => {
      throw new Error("registry unreadable");
    });
    // MUTATION: reading a failed registry as "no accounts" would erase every picture.
    expect(await pickerAvatarUri("root-1", URL_1)).not.toBeNull();
  });

  it("reads the directory before the registry, so a copy made meanwhile is never a candidate", async () => {
    await savePickerAvatar("root-old", URL_1, PIC_A);
    await sweepPickerAvatarsOfUnknownAccounts(async () => {
      await savePickerAvatar("root-new", URL_1, PIC_B);
      return [];
    });
    expect(await pickerAvatarUri("root-old", URL_1)).toBeNull();
    expect(await pickerAvatarUri("root-new", URL_1)).not.toBeNull();
  });

  it("does nothing where there is no picker directory yet", async () => {
    await expect(sweepPickerAvatarsOfUnknownAccounts(async () => [])).resolves.toBeUndefined();
  });
});
