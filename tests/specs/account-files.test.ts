/**
 * An account's files are under one directory, and what a wipe leaves is
 * finished at launch.
 *
 *   - nothing is written outside an open account;
 *   - an erase deletes only what this app wrote, never a photo-library asset;
 *   - an account erase deletes its directory, the pickers' copies and the image
 *     cache, and one refused delete does not stop the rest — nor throw;
 *   - the launch sweep deletes the database and files of accounts no longer on
 *     the device, and deletes NOTHING by account when it cannot tell which are:
 *     an unreadable registry is not an empty one, and the last account signed
 *     in is kept even when the registry lost it;
 *   - a directory made while the sweep reads the accounts is never a candidate.
 */
const mockDeleted: string[] = [];
const mockDirs: Record<string, string[]> = {};
const mockRefuse = new Set<string>();
jest.mock("expo-file-system/legacy", () => ({
  cacheDirectory: "file:///cache/",
  documentDirectory: "file:///docs/",
  deleteAsync: jest.fn(async (path: string) => {
    if (mockRefuse.has(path)) throw new Error("refused");
    mockDeleted.push(path);
  }),
  readDirectoryAsync: jest.fn(async (dir: string) => [...(mockDirs[dir] ?? [])]),
  getInfoAsync: jest.fn(async (dir: string) => ({ exists: dir in mockDirs, isDirectory: true })),
}));
const mockStorage: Record<string, string> = {};
let mockStorageBroken = false;
jest.mock("@react-native-async-storage/async-storage", () => ({
  __esModule: true,
  default: {
    getItem: async (k: string) => {
      if (mockStorageBroken) throw new Error("storage unavailable");
      return k in mockStorage ? mockStorage[k] : null;
    },
  },
}));
jest.mock("@/data/crypto/mnemonic/SeedStorage", () => ({
  SeedStorage: {
    readDeviceAccountsStrict: async () => {
      const raw = await (
        jest.requireMock("@react-native-async-storage/async-storage") as {
          default: { getItem: (k: string) => Promise<string | null> };
        }
      ).default.getItem("anchat-device-accounts-v5");
      if (raw === null) return [];
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) throw new Error("not a list");
      return parsed;
    },
  },
}));
// attachmentCache's native imports, which the names it builds do not use.
jest.mock("expo-crypto", () => ({}));
jest.mock("@/shared/persistentCache", () => ({ __esModule: true, default: {} }));
const mockClearDiskCache = jest.fn(async () => true);
const mockClearMemoryCache = jest.fn(async () => true);
jest.mock("expo-image", () => ({
  Image: {
    clearDiskCache: () => mockClearDiskCache(),
    clearMemoryCache: () => mockClearMemoryCache(),
  },
}));

import {
  isErasablePath,
  isOwnMediaPath,
  sentOriginalPath,
  mediaRoot,
  mediaRootFor,
  outgoingRootFor,
  safeName,
  receivedVoiceMemoPath,
  setMediaAccount,
} from "@/shared/mediaPaths";
import { filesOfAttachment, forgetOwnCacheEntries } from "@/core/use-cases/conversations/wipeFiles";
import {
  eraseAccountFiles,
  readAccountsOnDevice,
  sweepFilesOfUnknownAccounts,
  sweepNotificationDirectories,
} from "@/features/settings/services/eraseAccountFiles";

beforeEach(() => {
  mockDeleted.length = 0;
  mockRefuse.clear();
  for (const k of Object.keys(mockDirs)) delete mockDirs[k];
  for (const k of Object.keys(mockStorage)) delete mockStorage[k];
  mockStorageBroken = false;
  setMediaAccount(null);
});

it("writes nothing outside an open account", () => {
  expect(() => mediaRoot()).toThrow();
  setMediaAccount("alice");
  expect(mediaRoot()).toBe("file:///cache/accounts/alice/");
  expect(receivedVoiceMemoPath("m1")).toBe("file:///cache/accounts/alice/audio-m1.m4a");
});

it("a per-conversation erase deletes only inside the account it was armed for, never by a walk out of it", () => {
  setMediaAccount("alice");
  const root = mediaRootFor("alice");
  expect(isErasablePath(`${root}attachment-x.jpg`, "alice")).toBe(true);
  expect(isErasablePath("file:///cache/ImagePicker/abc.jpg", "alice")).toBe(true);
  // A sender-chosen name that climbs out — plain or percent-encoded — to
  // another account's database.
  expect(isErasablePath(`${root}attachments/cid_../../../../docs/profiles/bob`, "alice")).toBe(
    false,
  );
  expect(isErasablePath(`${root}attachments/cid_%2e%2e/%2e%2e/x`, "alice")).toBe(false);
  expect(isErasablePath(`${root}a\\..\\b`, "alice")).toBe(false);
  // A `#` or `?` — raw or encoded — ends the path natively: `attachments/#_x`
  // would delete the whole `attachments/` directory.
  expect(isErasablePath(`${root}attachments/#_x`, "alice")).toBe(false);
  expect(isErasablePath(`${root}attachments/?_x`, "alice")).toBe(false);
  expect(isErasablePath(`${root}attachments/%23_x`, "alice")).toBe(false);
  // Another account's directory.
  expect(isErasablePath(`${mediaRootFor("bob")}attachment-x.jpg`, "alice")).toBe(false);
});

it("an erase may delete only what this app wrote", () => {
  expect(isOwnMediaPath("file:///cache/accounts/alice/attachment-x.jpg")).toBe(true);
  expect(isOwnMediaPath("file:///cache/ImagePicker/abc.jpg")).toBe(true);
  expect(isOwnMediaPath("ph://ABCD-1234")).toBe(false);
  expect(isOwnMediaPath("file:///docs/profiles/alice/db.sqlite")).toBe(false);
});

it("an account erase drops the in-memory stores of that account's paths", async () => {
  const { AccountScopedMap } = await import("@/shared/accountScopedMap");
  const store = new AccountScopedMap<string>();
  setMediaAccount("alice");
  store.set("k", `${mediaRootFor("alice")}avatars/x.jpg`);
  await eraseAccountFiles("alice");
  expect(store.has("k")).toBe(false);
});

it("an account erase takes its directory, the pickers' copies and the image cache — and never stops", async () => {
  mockRefuse.add("file:///cache/ImagePicker/"); // one refusal
  mockDirs["file:///cache/"] = [
    "attachment-old.jpg",
    "voice_memo_1.m4a",
    "something-else",
    // The video compressor's output: it outlived destruct.
    "eae21b22-0619-4361-93af-07a2879cfb9b.mp4",
    "clip.mp4",
    // A decrypted avatar from before avatars moved under the account.
    "avatar-1a2b3c.jpg",
  ];

  await expect(eraseAccountFiles("alice")).resolves.toBeUndefined();

  expect(mockDeleted).toEqual(
    expect.arrayContaining([
      mediaRootFor("alice"),
      // The sealed files of its queued uploads (documents directory).
      outgoingRootFor("alice"),
      "file:///cache/ImageManipulator/",
      "file:///cache/DocumentPicker/",
      "file:///cache/VideoThumbnails/",
      "file:///cache/attachment-old.jpg",
      "file:///cache/voice_memo_1.m4a",
      "file:///cache/eae21b22-0619-4361-93af-07a2879cfb9b.mp4",
      "file:///cache/avatar-1a2b3c.jpg",
      // The platform's caches of what was fetched.
      "file:///cache/http-cache/",
      "file:///cache/image_cache/",
    ]),
  );
  expect(mockDeleted).not.toContain("file:///cache/something-else");
  expect(mockDeleted).not.toContain("file:///cache/clip.mp4");
  expect(mockClearDiskCache).toHaveBeenCalled();
  expect(mockClearMemoryCache).toHaveBeenCalled();
});

it("the launch sweep deletes the database and files of accounts no longer here", async () => {
  mockDirs["file:///cache/accounts/"] = ["alice", "gone"];
  mockDirs["file:///docs/profiles/"] = ["alice", "gone"];
  mockDirs["file:///docs/outgoing/"] = ["alice", "gone"];

  await sweepFilesOfUnknownAccounts(async () => new Set(["alice"]));

  expect(mockDeleted).toEqual(
    expect.arrayContaining([
      "file:///cache/accounts/gone",
      "file:///docs/profiles/gone",
      // Its queued uploads' sealed files.
      "file:///docs/outgoing/gone",
    ]),
  );
  expect(mockDeleted).not.toContain("file:///docs/outgoing/alice");
  expect(mockDeleted).not.toContain("file:///cache/accounts/alice");
  expect(mockDeleted).not.toContain("file:///docs/profiles/alice");
});

it("the launch sweep compares the sealed files' directories by their sanitized names", async () => {
  // A user id with a character outside [A-Za-z0-9._-]: its directory is named
  // safeName(id), and the account is KNOWN — its sealed files must stay.
  const odd = "user:é/1";
  mockDirs["file:///docs/outgoing/"] = [safeName(odd), "gone"];

  await sweepFilesOfUnknownAccounts(async () => new Set([odd]));

  // MUTATION: raw ids compared with directory names — the known account's
  // queued uploads are deleted at launch.
  expect(mockDeleted).not.toContain(`file:///docs/outgoing/${safeName(odd)}`);
  expect(mockDeleted).toContain("file:///docs/outgoing/gone");
});

it("the launch sweep deletes nothing by account when it cannot tell which are here", async () => {
  mockDirs["file:///cache/accounts/"] = ["alice", "gone"];
  mockDirs["file:///docs/profiles/"] = ["alice", "gone"];

  // Through the real reader: a registry that cannot be read, a corrupt one,
  // and one with a record that lacks its user id.
  const sweep = () =>
    sweepFilesOfUnknownAccounts(async () => (await readAccountsOnDevice()).userIds);
  mockStorageBroken = true;
  await sweep();
  mockStorageBroken = false;
  mockStorage["anchat-device-accounts-v5"] = "{not json";
  await sweep();
  mockStorage["anchat-device-accounts-v5"] = JSON.stringify([
    { rootId: "r1", userId: "alice" },
    { rootId: "r2" },
  ]);
  await sweep();

  expect(mockDeleted.filter(p => p.includes("/accounts/") || p.includes("/profiles/"))).toEqual([]);
});

it("the last account signed in is kept though the registry lost it", async () => {
  mockDirs["file:///docs/profiles/"] = ["alice", "bob", "gone"];
  mockStorage["anchat-device-accounts-v5"] = JSON.stringify([{ rootId: "r1", userId: "alice" }]);
  mockStorage["@anchat:last_account"] = JSON.stringify({ userId: "bob", rootId: "r2" });

  const known = await readAccountsOnDevice();
  expect(known.rootIds).toEqual(["r1", "r2"]);
  await sweepFilesOfUnknownAccounts(async () => known.userIds);

  expect(mockDeleted).toContain("file:///docs/profiles/gone");
  expect(mockDeleted).not.toContain("file:///docs/profiles/bob");
});

it("a directory made while the accounts are being read is never a candidate", async () => {
  mockDirs["file:///docs/profiles/"] = ["alice"];
  await sweepFilesOfUnknownAccounts(async () => {
    // An account being created right now: its directory appears mid-sweep.
    mockDirs["file:///docs/profiles/"].push("newcomer");
    return new Set(["alice"]);
  });
  expect(mockDeleted).not.toContain("file:///docs/profiles/newcomer");
});

it("an account erase never throws, even with no cache directory to name", async () => {
  jest.resetModules();
  jest.doMock("expo-file-system/legacy", () => ({
    cacheDirectory: null,
    documentDirectory: null,
    deleteAsync: async () => undefined,
    readDirectoryAsync: async () => [],
    getInfoAsync: async () => ({ exists: false }),
  }));
  const { eraseAccountFiles: erase } =
    await import("@/features/settings/services/eraseAccountFiles");
  await expect(erase("alice")).resolves.toBeUndefined();
});

describe("what an attachment row names, when its fields are a sender's", () => {
  const row = (over: Record<string, unknown>) =>
    ({
      message_id: "m1",
      attachment_type: "IMAGE",
      file_name: "a.jpg",
      encrypted_file_url: "ipfs://QmA",
      mime_type: "image/jpeg",
      thumbnail_url: null,
      file_hash: null,
      client_local_path: null,
      ...over,
    }) as never;

  it("a voice memo's index key is in its own namespace — a message id cannot name a CID's entry", async () => {
    setMediaAccount("alice");
    const files = filesOfAttachment(
      row({ attachment_type: "AUDIO", message_id: "ipfs://QmOther" }),
      "alice",
    );
    expect(files.message.cacheKeys).toEqual(["audio:ipfs://QmOther"]);
    // And its file name cannot reach past its file.
    expect(files.message.paths).toEqual([`${mediaRootFor("alice")}audio-ipfs___QmOther.m4a`]);
  });

  it("an attachment with neither CID nor hash drops its fallback key — only when the id cannot impersonate another namespace", () => {
    setMediaAccount("alice");
    const plain = filesOfAttachment(
      row({ encrypted_file_url: null, file_hash: null, message_id: "m1", file_name: "a.jpg" }),
      "alice",
    );
    expect(plain.blob.cacheKeys).toContain("m1-a.jpg");
    const forged = filesOfAttachment(
      row({ encrypted_file_url: null, file_hash: null, message_id: "linkpreview:https://x" }),
      "alice",
    );
    expect(forged.blob.cacheKeys).toEqual([]);
  });

  it("only content-address keys are dropped — never a link preview's or a voice memo's", async () => {
    setMediaAccount("alice");
    const files = filesOfAttachment(
      row({ thumbnail_url: "linkpreview:https://x", file_hash: "audio:m9" }),
      "alice",
    );
    expect(files.blob.cacheKeys).not.toContain("linkpreview:https://x");
    expect(files.blob.cacheKeys.every(k => /^(ipfs:\/\/)?[A-Za-z0-9]+$/.test(k))).toBe(true);
  });
});

it("an erase drops only the cache entries whose file is its account's — never a group avatar's", async () => {
  setMediaAccount("alice");
  const entries: Record<string, { uri: string }> = {
    "ipfs://QmMine": { uri: `${mediaRootFor("alice")}attachment-QmMine.jpg` },
    QmGroupAvatar: { uri: "file:///cache/avatar-QmGroupAvatar.jpg" },
  };
  const deleted: string[] = [];
  const out = await forgetOwnCacheEntries(
    {
      get: async k => entries[k] ?? null,
      delete: async (k, uri) => {
        expect(uri).toBe(entries[k].uri);
        deleted.push(k);
      },
    },
    ["ipfs://QmMine", "QmGroupAvatar", "QmAbsent"],
    "alice",
    () => undefined,
  );
  expect(deleted).toEqual(["ipfs://QmMine"]);
  expect(out).toEqual({ dropped: 1, kept: 1 });
});

it("names a sender chose cannot make this app write a file its erase must refuse", () => {
  setMediaAccount("alice");
  // The user's own "Invoice #12.pdf", kept as the sent original.
  const sent = sentOriginalPath("att-1", "Invoice #12?.pdf");
  expect(isErasablePath(sent, "alice")).toBe(true);
  // A received attachment whose name carries a `#` in its extension.
  const files = filesOfAttachment(
    {
      message_id: "m1",
      attachment_type: "FILE", // how documents are stored
      file_name: "x.p#df",
      encrypted_file_url: "ipfs://QmA",
      mime_type: null,
      thumbnail_url: null,
      file_hash: null,
      client_local_path: null,
    } as never,
    "alice",
  );
  expect(files.refused).toBe(0);
});

it("two keys that share a prefix name two different decrypted files", () => {
  setMediaAccount("alice");
  const a = filesOfAttachment(
    {
      message_id: "m1",
      attachment_type: "IMAGE",
      file_name: "a.jpg",
      encrypted_file_url: "ipfs://QmSamePrefix-victim",
      mime_type: null,
      thumbnail_url: null,
      file_hash: null,
      client_local_path: null,
    } as never,
    "alice",
  );
  const b = filesOfAttachment(
    {
      message_id: "m2",
      attachment_type: "IMAGE",
      file_name: "a.jpg",
      encrypted_file_url: "ipfs://QmSamePrefix-crafted",
      mime_type: null,
      thumbnail_url: null,
      file_hash: null,
      client_local_path: null,
    } as never,
    "alice",
  );
  expect(a.blob.paths[0]).not.toBe(b.blob.paths[0]);
});

it("a document row names its rendered first page and no preview directory", () => {
  setMediaAccount("alice");
  const files = filesOfAttachment(
    {
      message_id: "m-doc",
      attachment_type: "FILE", // how documents are stored
      file_name: null,
      encrypted_file_url: "ipfs://QmD",
      mime_type: null,
      thumbnail_url: null,
      file_hash: null,
      client_local_path: null,
    } as never,
    "alice",
  );
  // A previewer's copy lives under plain/ while it is shown: not the row's to
  // erase, so a row names files and no directory at all.
  expect(Object.keys(files).sort()).toEqual(["blob", "message", "refused"]);
  // And its rendered first page.
  expect(files.blob.paths).toContain(`${mediaRootFor("alice")}.docthumbs/QmD.png`);
});

describe("the notification directory goes with the account's files", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const notify = require("anchat-notify") as {
    __directories: Map<string, string>;
    __failNext: (message: string) => void;
    __reset: () => void;
  };
  beforeEach(() => {
    notify.__reset();
    notify.__directories.set("alice", "{}");
    notify.__directories.set("bob", "{}");
  });

  it("an account erase takes that account's directory and no other", async () => {
    await eraseAccountFiles("alice");
    expect([...notify.__directories.keys()]).toEqual(["bob"]);
  });

  it("a refused directory erase neither throws nor stops the rest of the erase", async () => {
    notify.__failNext("keystore refused");
    await expect(eraseAccountFiles("alice")).resolves.toBeUndefined();
    expect(mockDeleted).toContain(mediaRootFor("alice"));
  });

  const restored = async () => undefined;

  it("the launch sweep erases every directory but the signed-in account's", async () => {
    await sweepNotificationDirectories(restored, () => "alice");
    expect([...notify.__directories.keys()]).toEqual(["alice"]);
  });

  it("the launch sweep reads who is signed in only once the restore has answered", async () => {
    let answer!: () => void;
    const restore = new Promise<void>(r => (answer = r));
    let signedIn: string | null = null;
    const sweep = sweepNotificationDirectories(
      () => restore,
      () => signedIn,
    );
    await new Promise(r => setImmediate(r));
    // MUTATION: no wait — before the restore nobody is signed in, and alice's directory goes.
    expect(notify.__directories.size).toBe(2);
    signedIn = "alice";
    answer();
    await sweep;
    expect([...notify.__directories.keys()]).toEqual(["alice"]);
  });

  it("the launch sweep erases everything when nobody is signed in", async () => {
    await sweepNotificationDirectories(restored, () => null);
    expect(notify.__directories.size).toBe(0);
  });

  it("a refused erase in the sweep neither throws nor stops the next", async () => {
    notify.__failNext("keystore refused");
    await expect(sweepNotificationDirectories(restored, () => null)).resolves.toBeUndefined();
    // The erase was the call that failed: nothing erased, said, tried again next launch.
    expect(notify.__directories.size).toBe(2);
  });
});
