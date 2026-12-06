/**
 * A cache-index delete that outlives its account does not write over the next
 * account's index.
 *
 * `delete` awaits the file delete before it touches the in-memory map and
 * persists it. An erase's delete in flight while the next account's stack
 * binds the index used to persist that account's freshly cleared map — an
 * empty index written over its real one.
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
jest.mock("@/shared/plainMedia", () => ({
  ...jest.requireActual("../helpers/cacheIndexCodec").identitySeal,
  PlainMediaError: class extends Error {},
}));
let mockReleaseDelete: () => void = () => undefined;
jest.mock("expo-file-system/legacy", () => ({
  cacheDirectory: "file:///cache/",
  deleteAsync: () =>
    new Promise<void>(resolve => {
      mockReleaseDelete = resolve;
    }),
  getInfoAsync: async () => ({ exists: true, size: 1 }),
}));

import persistentCache from "@/shared/persistentCache";
import { storedIndex } from "../helpers/cacheIndexCodec";

it("a delete in flight across an account switch leaves the next account's index alone", async () => {
  await persistentCache.setAccount("a");
  await persistentCache.set("ipfs://Qm1", {
    uri: "file:///cache/accounts/a/x",
    timestamp: 1,
    fileSize: 1,
    type: "image",
  } as never);

  // B's index, already on disk.
  const bKey = Object.keys(mockStore)[0].replace(/a$/, "b");
  mockStore[bKey] = storedIndex({ version: 1, entries: { "ipfs://QmB": { uri: "u" } } });
  const before = mockStore[bKey];

  const pending = persistentCache.delete("ipfs://Qm1");
  await new Promise(r => setTimeout(r, 0));
  await persistentCache.setAccount("b"); // the next account's stack binds the index
  mockReleaseDelete();
  await pending;

  expect(mockStore[bKey]).toBe(before);
});

it("a delete for a judged file leaves an entry rewritten since to name another", async () => {
  await persistentCache.setAccount("c");
  await persistentCache.set("ipfs://Qm2", {
    uri: "file:///cache/accounts/c/new",
    timestamp: 1,
    fileSize: 1,
    type: "image",
  } as never);
  await persistentCache.delete("ipfs://Qm2", "file:///cache/accounts/c/old");
  expect(await persistentCache.peek("ipfs://Qm2")).not.toBeNull();
});
