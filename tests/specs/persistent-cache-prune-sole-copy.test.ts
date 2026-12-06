/**
 * The cache's own LRU prune — run before every cached download — does
 * not evict a file the storage network no longer holds a copy of.
 *
 * `prune` is the second deleter of the index, beside CacheCleanup, and the one
 * a user never sees: every attachment, avatar, voice memo and link preview
 * written calls it. A guard on the cleanup alone left it deleting the same files.
 */
const mockStore: Record<string, string> = {};
jest.mock("@react-native-async-storage/async-storage", () => ({
  __esModule: true,
  default: {
    getItem: async (k: string) => (k in mockStore ? mockStore[k] : null),
    setItem: async (k: string, v: string) => {
      mockStore[k] = v;
    },
    removeItem: async (k: string) => {
      delete mockStore[k];
    },
  },
}));
const mockDeleted: string[] = [];
jest.mock("expo-file-system/legacy", () => ({
  cacheDirectory: "file:///cache/",
  deleteAsync: async (uri: string) => {
    mockDeleted.push(uri);
  },
  getInfoAsync: async () => ({ exists: true, size: 1000 }),
}));

import persistentCache from "@/shared/persistentCache";
import { registerSoleCopyReader } from "@/shared/soleCopyGuard";

// The index holds the bound account's files only.
// The account the index is bound to; null is the unscoped bucket, which holds
// library files only.
let ROOT = "file:///cache/accounts/a/";
const bind = async (account: string | null) => {
  ROOT = account ? `file:///cache/accounts/${account}/` : "file:///cache/ImagePicker/";
  await persistentCache.setAccount(account);
};
const put = (key: string, timestamp: number) =>
  persistentCache.set(key, {
    uri: `${ROOT}${key}`,
    timestamp,
    fileSize: 1000,
    type: "image",
  } as never);

beforeEach(() => {
  mockDeleted.length = 0;
});

it("prune evicts around a sole copy, the oldest entry included", async () => {
  await bind("a");
  await put("ipfs://QmReleased", 1);
  await put("ipfs://QmHeld1", 2);
  await put("ipfs://QmHeld2", 3);
  const unregister = registerSoleCopyReader(async () => new Set(["ipfs://QmReleased"]));

  // 3000 bytes against a 1500 cap: down to 1200, i.e. one entry left.
  await persistentCache.prune(1500, "media");

  // MUTATION: the guard removed — the oldest entry, the only copy, goes first.
  expect(mockDeleted).toEqual([`${ROOT}ipfs://QmHeld1`, `${ROOT}ipfs://QmHeld2`]);
  expect(await persistentCache.peek("ipfs://QmReleased")).not.toBeNull();
  unregister();
});

it("prune with nobody to ask evicts nothing, for an index bound to an account", async () => {
  await bind("b");
  await put("ipfs://QmA", 1);
  await put("ipfs://QmB", 2);
  await expect(persistentCache.prune(1500, "media")).rejects.toThrow(/refusing to evict/);
  expect(mockDeleted).toEqual([]);
});

it("a prune that needs no eviction asks nothing", async () => {
  await bind("c");
  await put("ipfs://QmA", 1);
  await expect(persistentCache.prune(10_000, "media")).resolves.toBeUndefined();
});

it("an index bound to no account holds no attachments and prunes without asking", async () => {
  await bind(null);
  await put("https://example.invalid/a.png", 1);
  await put("https://example.invalid/b.png", 2);
  await persistentCache.prune(1500, "media");
  expect(mockDeleted).toEqual([`${ROOT}https://example.invalid/a.png`]);
});

it("a stack closing after the next account's opened leaves the next reader in place", async () => {
  const first = registerSoleCopyReader(async () => new Set(["first"]));
  const second = registerSoleCopyReader(async () => new Set(["second"]));
  first(); // the old stack's disposer runs late
  await bind("d");
  await put("second", 1);
  await put("other", 2);
  await persistentCache.prune(1500, "media");
  // MUTATION: the disposer clearing unconditionally — the prune would throw.
  expect(mockDeleted).toEqual([`${ROOT}other`]);
  second();
});

it("a pool's bound evicts only its own files", async () => {
  // An avatar download held the WHOLE index to the avatars' bound: with the
  // attachments past it, every avatar fetched evicted the oldest files of any
  // kind — the avatars of the chat being opened among them.
  await bind("e");
  const avatar = (key: string, timestamp: number) =>
    persistentCache.set(key, {
      uri: `${ROOT}avatars/${key}.jpg`,
      timestamp,
      fileSize: 1000,
      type: "image",
    } as never);
  await avatar("user_avatar_u1", 1);
  await put("ipfs://QmMedia1", 2);
  await put("ipfs://QmMedia2", 3);
  await avatar("user_avatar_u2", 4);
  const unregister = registerSoleCopyReader(async () => new Set());

  // 2000 bytes of avatars against 2500: nothing to do, whatever the media hold.
  // MUTATION: the pool filter removed — 4000 bytes, the oldest avatar and a medium go.
  await persistentCache.prune(2500, "avatars");
  expect(mockDeleted).toEqual([]);

  // The media's bound evicts media, never an avatar older than them.
  await persistentCache.prune(1500, "media");
  expect(mockDeleted).toEqual([`${ROOT}ipfs://QmMedia1`]);
  expect(await persistentCache.peek("user_avatar_u1")).not.toBeNull();

  await persistentCache.prune(1500, "avatars");
  expect(mockDeleted).toEqual([`${ROOT}ipfs://QmMedia1`, `${ROOT}avatars/user_avatar_u1.jpg`]);
  unregister();
});
