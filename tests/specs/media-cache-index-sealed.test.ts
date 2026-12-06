/**
 * The media cache index is not readable from a copy of the
 * container.
 *
 * `@anchat:attachment_cache:<account>` names every attachment the account cached:
 * its content id, kind, size, time and the conversation it came from. It lives in
 * AsyncStorage, which a copy of the app's data reads without any key. It is now
 * stored sealed under the account's media key; an index written before is read
 * once and written back sealed; and an index that cannot be opened (the key not
 * held yet) is never mistaken for an empty one and written over.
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
jest.mock("expo-file-system/legacy", () => ({
  cacheDirectory: "file:///cache/",
  documentDirectory: "file:///docs/",
  deleteAsync: async () => undefined,
  getInfoAsync: async () => ({ exists: true, size: 7 }),
}));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { setMediaAccount } from "@/shared/mediaPaths";
import { dropMediaKey, holdMediaKey } from "@/shared/plainMedia";
import persistentCache from "@/shared/persistentCache";

const WRAP = new Uint8Array(32).fill(7);
const CID = "bafy-canary-cid-5e1f";
const CONV = "conv-canary-9d2";
const key = (account: string) => `@anchat:attachment_cache:${account}`;
const entry = (account: string) => ({
  uri: `file:///cache/accounts/${account}/attachments/x.jpg`,
  timestamp: 1,
  fileSize: 7,
  cid: CID,
  type: "image" as const,
  conversationId: CONV,
  conversationType: "DIRECT" as const,
});

/** Bind an account as the composition root does: the index, then the media account and key. */
async function bind(account: string): Promise<void> {
  await persistentCache.setAccount(account);
  setMediaAccount(account);
  holdMediaKey(account, WRAP);
}

beforeAll(() => runRngHealthCheck());

it("stores the index sealed: no content id and no conversation in the clear", async () => {
  await bind("s1");
  await persistentCache.set(CID, entry("s1"));
  const stored = mockStore[key("s1")];
  expect(stored.startsWith("sealed1:")).toBe(true);
  // MUTATION: encodeIndex returns the JSON — the content id and conversation are readable.
  expect(stored).not.toContain(CID);
  expect(stored).not.toContain(CONV);
  expect(Buffer.from(stored.slice(8), "base64").toString("latin1")).not.toContain(CID);
  // And it reads back for the same account after a switch away and back.
  await bind("s1-other");
  await bind("s1");
  expect((await persistentCache.get(CID))?.conversationId).toBe(CONV);
});

it("reads an index written in the clear once, and writes it back sealed", async () => {
  mockStore[key("s2")] = JSON.stringify({ version: 1, entries: { [CID]: entry("s2") } });
  await bind("s2");
  expect((await persistentCache.get(CID))?.cid).toBe(CID);
  expect(mockStore[key("s2")].startsWith("sealed1:")).toBe(true);
  expect(mockStore[key("s2")]).not.toContain(CONV);
});

it("an index it cannot open yet is not empty: nothing is written over it", async () => {
  await bind("s3");
  await persistentCache.set(CID, entry("s3"));
  await bind("s3-other");
  // As the switch away flushed it.
  const sealed = mockStore[key("s3")];
  // s3 bound again, its key not held yet (the window before `holdMediaKey`).
  await persistentCache.setAccount("s3");
  setMediaAccount("s3");
  dropMediaKey("s3-other");
  await expect(persistentCache.getAll()).rejects.toThrow("media.key_unavailable");
  expect(mockStore[key("s3")]).toBe(sealed);
  // Once the key is held, the same index opens.
  holdMediaKey("s3", WRAP);
  expect([...(await persistentCache.getAll()).keys()]).toEqual([CID]);
});
