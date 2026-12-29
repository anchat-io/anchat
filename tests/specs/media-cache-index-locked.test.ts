/**
 * The cache index while the phone is locked: its media key is not held, so the index is not
 * written (never in the clear). That is a designed state and is said as such; any other failure
 * to seal it is still an error.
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
let mockSealFailure: Error | null = null;
jest.mock("@/shared/plainMedia", () => {
  const actual = jest.requireActual("@/shared/plainMedia");
  return {
    PlainMediaError: actual.PlainMediaError,
    openAccountBytes: (_account: string, bytes: Uint8Array) => bytes,
    sealAccountBytes: (_account: string, bytes: Uint8Array) => {
      if (mockSealFailure) throw mockSealFailure;
      return bytes;
    },
  };
});
jest.mock("expo-file-system/legacy", () => ({
  cacheDirectory: "file:///cache/",
  deleteAsync: async () => undefined,
  getInfoAsync: async () => ({ exists: true, size: 1 }),
}));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import persistentCache from "@/shared/persistentCache";
import { PlainMediaError } from "@/shared/plainMedia";
import { logger } from "@/infrastructure/logger";

const entry = {
  uri: "file:///cache/accounts/a/x",
  timestamp: 1,
  fileSize: 1,
  type: "image",
} as never;

beforeEach(async () => {
  mockSealFailure = null;
  await persistentCache.setAccount(null);
  await persistentCache.setAccount("a");
  await persistentCache.set("ipfs://Qm1", entry);
  jest.clearAllMocks();
});

it("a delete while the phone is locked writes nothing and is said as the designed state", async () => {
  const before = { ...mockStore };
  mockSealFailure = new PlainMediaError("media.locked", "the device is locked");
  await persistentCache.delete("ipfs://Qm1");
  expect(mockStore).toEqual(before);
  // MUTATION: logged as an error — a red box in dev builds for a designed state.
  expect(logger.error).not.toHaveBeenCalled();
  expect(logger.info).toHaveBeenCalledWith("media.cache_index_held_until_unlock", {});
});

it("any other failure to seal the index is still an error", async () => {
  mockSealFailure = new Error("seal broke");
  await persistentCache.delete("ipfs://Qm1");
  // MUTATION: every failure turned to info — a broken seal goes unseen.
  expect(logger.error).toHaveBeenCalledWith(
    "media.cache_index_not_sealed",
    mockSealFailure,
    {},
  );
});
