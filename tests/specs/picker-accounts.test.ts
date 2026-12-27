/**
 * The rows of the login account picker are built from the registry and
 * from FILES, and nothing a row carries can start a download.
 *
 * The picker renders with nobody signed in; the gateway serves storage to a user
 * JWT only. So a row holds the local file of the account's CURRENT avatar or
 * nothing, the picker then draws the initials, and neither the row nor the
 * component can name a storage CID or a key.
 */
jest.mock("expo-file-system/legacy", () => require("../helpers/memoryFs").memoryFs());
import { ensureHistoryKey } from "@/data/crypto/v2/historyVault";
import { nativeHistoryKeySource } from "@/infrastructure/keychain/historyKeyNative";
import * as FileSystem from "expo-file-system/legacy";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { MemoryFs } from "../helpers/memoryFs";

import { pickerAccountsOf } from "@/features/auth/services/pickerAccounts";
import { erasePickerAvatar, pickerAvatarPathFor, savePickerAvatar } from "@/shared/pickerAvatar";
import { pickerAvatarsDir } from "@/shared/mediaPaths";
import { logger } from "@/infrastructure/logger";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";

const fs = FileSystem as unknown as MemoryFs;
const PIC = Buffer.from("a picture").toString("base64");

const ROOT = join(__dirname, "..", "..");
const source = (path: string) => readFileSync(join(ROOT, path), "utf8");

beforeAll(() => runRngHealthCheck());

beforeEach(async () => {
  fs.__reset();
  // The copy is sealed under its root's key: both roots have a wrap key.
  await ensureHistoryKey(nativeHistoryKeySource, "root-1");
  await ensureHistoryKey(nativeHistoryKeySource, "root-2");
});

describe("a picker row", () => {
  it("carries the local file of the account's current avatar", async () => {
    await savePickerAvatar("root-1", "bafy-1", PIC);
    const [row] = await pickerAccountsOf([
      { rootId: "root-1", userId: "u1", username: "ann", avatarUrl: "bafy-1" },
    ]);
    expect(row.avatarLocalUri).toBe(pickerAvatarPathFor("root-1", "bafy-1"));
  });

  it("draws initials, and says so by name with the root id, for a copy whose root has no history key", async () => {
    await savePickerAvatar("root-1", "bafy-1", PIC);
    // The Keychain item is gone (a restore, a refused read): the file cannot be opened.
    await nativeHistoryKeySource.delete("root-1");
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    const [row] = await pickerAccountsOf([
      { rootId: "root-1", username: "ann", avatarUrl: "bafy-1" },
    ]);
    // MUTATION: the key not asked for — the row carries a URI the gate can only refuse.
    expect(row.avatarLocalUri).toBeUndefined();
    expect(warn).toHaveBeenCalledWith("picker.avatar_key_absent", { rootId: "root-1" });
    // Told apart from an unreadable file system, and no key was minted.
    expect(warn).not.toHaveBeenCalledWith("picker.avatar_unreadable", expect.anything());
    expect(await nativeHistoryKeySource.read("root-1")).toBeNull();
    warn.mockRestore();
  });

  it("zeroes the history key it read only to tell that it is there", async () => {
    await savePickerAvatar("root-1", "bafy-1", PIC);
    const handed: Uint8Array[] = [];
    const realRead = nativeHistoryKeySource.read;
    const read = jest.spyOn(nativeHistoryKeySource, "read").mockImplementation(async rootId => {
      const key = await realRead(rootId);
      if (key) handed.push(key);
      return key;
    });
    try {
      const [row] = await pickerAccountsOf([
        { rootId: "root-1", username: "ann", avatarUrl: "bafy-1" },
      ]);
      expect(row.avatarLocalUri).toBe(pickerAvatarPathFor("root-1", "bafy-1"));
      expect(handed).toHaveLength(1);
      // MUTATION: the bytes left as they were — a history key in memory for nothing.
      expect(handed[0].every(b => b === 0)).toBe(true);
    } finally {
      read.mockRestore();
    }
  });

  it("carries NO avatar when the device holds none: the picker draws initials", async () => {
    const [row] = await pickerAccountsOf([
      { rootId: "root-1", username: "ann", avatarUrl: "bafy-1" },
    ]);
    expect(row.avatarLocalUri).toBeUndefined();
  });

  it("carries no avatar for an account with no avatar", async () => {
    const [row] = await pickerAccountsOf([{ rootId: "root-1", username: "ann" }]);
    expect(row.avatarLocalUri).toBeUndefined();
  });

  it("does not show the old picture for an account whose record names a new avatar", async () => {
    await savePickerAvatar("root-1", "bafy-1", PIC);
    const [row] = await pickerAccountsOf([
      { rootId: "root-1", username: "ann", avatarUrl: "bafy-2" },
    ]);
    expect(row.avatarLocalUri).toBeUndefined();
  });

  it("keeps each account's own picture when two accounts sit on one phone", async () => {
    await savePickerAvatar("root-1", "bafy-1", PIC);
    await savePickerAvatar("root-2", "bafy-1", PIC);
    const rows = await pickerAccountsOf([
      { rootId: "root-1", username: "ann", avatarUrl: "bafy-1" },
      { rootId: "root-2", username: "bob", avatarUrl: "bafy-1" },
    ]);
    expect(rows[0].avatarLocalUri).toBe(pickerAvatarPathFor("root-1", "bafy-1"));
    expect(rows[1].avatarLocalUri).toBe(pickerAvatarPathFor("root-2", "bafy-1"));
    expect(rows[0].avatarLocalUri).not.toBe(rows[1].avatarLocalUri);
  });

  it("an erased account's avatar is gone from the rows the next time they are built", async () => {
    await savePickerAvatar("root-1", "bafy-1", PIC);
    const record = { rootId: "root-1", username: "ann", avatarUrl: "bafy-1" };
    expect((await pickerAccountsOf([record]))[0].avatarLocalUri).toBeDefined();
    await erasePickerAvatar("root-1");
    expect((await pickerAccountsOf([record]))[0].avatarLocalUri).toBeUndefined();
  });

  it("never carries the avatar's url or key — nothing downstream of a row can download", async () => {
    await savePickerAvatar("root-1", "bafy-1", PIC);
    const [row] = await pickerAccountsOf([
      // A record from an older build could still carry the avatar's key.
      {
        rootId: "root-1",
        username: "ann",
        avatarUrl: "bafy-1",
        avatarEncryptionKey: "a-secret-key",
      } as never,
    ]);
    // MUTATION: spreading the record into the row.
    expect(Object.keys(row)).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/avatarUrl|avatarEncryptionKey/)]),
    );
    expect(JSON.stringify(row)).not.toContain("a-secret-key");
  });

  it("still lists the account, with initials and a named log line, when the file system cannot answer", async () => {
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    fs.__unreadable.prefix = pickerAvatarsDir();
    const [row] = await pickerAccountsOf([
      { rootId: "root-1", username: "ann", avatarUrl: "bafy-1" },
    ]);
    expect(row.username).toBe("ann");
    expect(row.avatarLocalUri).toBeUndefined();
    expect(warn).toHaveBeenCalledWith("picker.avatar_unreadable", expect.any(Object));
    warn.mockRestore();
  });
});

describe("the picker cannot reach the network", () => {
  const NETWORK =
    /AttachmentService|proxyClient|infrastructure\/sdk|getClient|downloadUserAvatar|fetch\(/;

  it.each(["src/features/auth/services/pickerAccounts.ts", "src/shared/pickerAvatar.ts"])(
    "%s imports nothing that talks to the network",
    path => {
      expect(source(path)).not.toMatch(NETWORK);
    },
  );

  it("AccountPickerStep hands UserAvatar a local file and no key, so UserAvatar never downloads", () => {
    const picker = source("src/features/auth/components/AccountPickerStep.tsx");
    const avatar = picker.match(/<UserAvatar[\s\S]*?\/>/)?.[0];
    expect(avatar).toBeDefined();
    // MUTATION: the old props (avatarUrl of the record + encryptionKey + isUserAvatar).
    expect(avatar).toContain("avatarUrl={account.avatarLocalUri}");
    expect(avatar).not.toMatch(/encryptionKey|isUserAvatar/);
  });

  it("every way the screen builds its rows goes through pickerAccountsOf", () => {
    const flow = source("src/features/auth/hooks/useAuthFlow.ts");
    // The first read and the list after a stale entry is erased.
    expect(flow.match(/setExistingAccount\(await pickerAccountsOf\(/g)).toHaveLength(2);
    // The list after a Forget: the rows already shown (built here), or built again here.
    expect(flow).toMatch(
      /const rows = await rowsAfterForget\(existingAccount, [^;]*;\s*if \(rows\.length > 0\) \{\s*setExistingAccount\(rows\);/,
    );
    expect(flow.match(/setExistingAccount\(rows\)/g)).toHaveLength(1);
    expect(source("src/features/auth/services/pickerAccounts.ts")).toContain(
      "return pickerAccountsOf(await readNamed());",
    );
    expect(flow).not.toMatch(/setExistingAccount\((?!await pickerAccountsOf\(|null\)|rows\))/);
    expect(flow).not.toMatch(/avatarEncryptionKey: a\.avatarEncryptionKey/);
  });
});

describe("the copy is made, read and swept in the places that own it", () => {
  it("the avatar copy is made while the device serves the account — a session exists to open it", () => {
    const provider = source("src/providers/AuthProvider.tsx");
    // MUTATION: `ready: accountLive` / dropping the call — no copy, or one
    // attempted before the session is bound (the download is refused).
    expect(provider).toContain("useDeviceAccountAvatarSync({ userId, ready: deviceServing })");
  });

  it("the launch sweep clears picker avatars of accounts the registry no longer lists, by root id", () => {
    const provider = source("src/providers/accountSweeps.ts");
    expect(provider).toMatch(
      /sweepPickerAvatarsOfUnknownAccounts\(\s*async \(\) => \(await readAccountIdsOnDevice\(\)\)\.rootIds/,
    );
  });

  it("every writer of the registry's avatar reads the row through ownAvatarOf — one reading, no drift", () => {
    for (const path of [
      "src/features/auth/services/registerSignedInAccount.ts",
      "src/providers/useDeviceAccountAvatarSync.ts",
    ]) {
      expect(source(path)).toContain("ownAvatarOf(");
    }
    // Settings no longer writes the registry: the own profile's sync is its
    // writer, so a name or photo changed there reaches the picker through one path.
    expect(source("src/features/settings/hooks/useSettingsFlow.ts")).not.toMatch(
      /addDeviceAccount|updateDeviceAccount/,
    );
  });
});
