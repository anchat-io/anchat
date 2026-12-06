/**
 * A download that began under account A and settles after the phone
 * switched to account B writes nothing into B's directory or B's index.
 *
 * `cacheAvatarFromDataUri` resolves its path and writes across several awaits
 * (prune, ensureDir, the sealed write). The bytes are sealed under the OPEN
 * account's key, so a write that lands after the switch would put A's picture,
 * sealed for B, into B's tree. It takes the account it began under and refuses
 * to write once another is open. (The link-preview image cache that shared this
 * rule is gone: a preview's picture travels in the message.)
 */
const mockWrites: string[] = [];
let mockWriteGate: Promise<void> | null = null;
jest.mock("@/shared/plainMedia", () => ({
  ...jest.requireActual("../helpers/cacheIndexCodec").identitySeal,
  PlainMediaError: class extends Error {},
  writeSealedMediaBase64: async (path: string) => {
    mockWrites.push(path);
    await mockWriteGate;
    return 1;
  },
}));
let mockMkdirGate: Promise<void> | null = null;
jest.mock("expo-file-system/legacy", () => ({
  cacheDirectory: "file:///cache/",
  documentDirectory: "file:///docs/",
  // Directories are absent until made; files exist with size 1.
  getInfoAsync: async (uri: string) =>
    uri.endsWith("/") ? { exists: false, isDirectory: false } : { exists: true, size: 1 },
  makeDirectoryAsync: async () => {
    await mockMkdirGate;
  },
  deleteAsync: async () => undefined,
}));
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
jest.mock("@/infrastructure/logger", () => ({ logger: { warn: jest.fn() } }));

import { cacheAvatarFromDataUri } from "@/shared/avatarCache";
import { mediaRootFor, setMediaAccount } from "@/shared/mediaPaths";
import { readStoredIndex } from "../helpers/cacheIndexCodec";
import persistentCache from "@/shared/persistentCache";

const A = "late-a";
const B = "late-b";
const DATA_URI = "data:image/jpeg;base64,QUJD";

async function openAccount(account: string) {
  setMediaAccount(account);
  await persistentCache.setAccount(account);
}

/** The phone switches to B while a write of A's is held by `hold`. */
async function switchWhileHeld(hold: "mkdir" | "write", run: () => Promise<unknown>) {
  let release!: () => void;
  const gate = new Promise<void>(r => (release = r));
  if (hold === "mkdir") mockMkdirGate = gate;
  else mockWriteGate = gate;
  const pending = run();
  const outcome = expect(pending).rejects.toThrow(/media account changed/);
  // Let the download reach the held step.
  await new Promise<void>(r => setImmediate(r));
  await openAccount(B);
  release();
  await outcome;
}

beforeEach(async () => {
  mockWrites.length = 0;
  mockWriteGate = null;
  mockMkdirGate = null;
  for (const k of Object.keys(mockStore)) delete mockStore[k];
  await openAccount(A);
});

describe("an avatar download that settles after the switch", () => {
  it("held at the directory: nothing is written, nothing is indexed for B", async () => {
    await switchWhileHeld("mkdir", () => cacheAvatarFromDataUri("QmXr1", DATA_URI));
    expect(mockWrites).toEqual([]);
    expect([...(await persistentCache.getAll()).keys()]).toEqual([]);
  });

  it("held at the write: the bytes went to A's own path, and B's index is not touched", async () => {
    await switchWhileHeld("write", () => cacheAvatarFromDataUri("QmXr1", DATA_URI));
    expect(mockWrites).toHaveLength(1);
    expect(mockWrites[0].startsWith(mediaRootFor(A))).toBe(true);
    expect(mockWrites.some(p => p.startsWith(mediaRootFor(B)))).toBe(false);
    expect([...(await persistentCache.getAll()).keys()]).toEqual([]);
    const stored = mockStore[`@anchat:attachment_cache:${B}`];
    expect(stored === undefined || Object.keys(readStoredIndex(stored).entries).length === 0).toBe(
      true,
    );
  });

  it("with no switch it writes and indexes under the account", async () => {
    const path = await cacheAvatarFromDataUri("QmXr1", DATA_URI);
    expect(path.startsWith(mediaRootFor(A))).toBe(true);
    expect([...(await persistentCache.getAll()).keys()]).toEqual(["QmXr1"]);
  });
});
