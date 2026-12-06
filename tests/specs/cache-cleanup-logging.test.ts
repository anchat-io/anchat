/**
 * CacheCleanup reports through `logger`, never `console.*`.
 *
 * (The other half, never deleting a file whose copy on this device
 * is the only one, is cache-cleanup-sole-copy.test.ts.)
 */
const mockEntries = new Map<string, unknown>();
const mockDelete = jest.fn(async (key: string) => {
  mockEntries.delete(key);
});
jest.mock("@/shared/persistentCache", () => ({
  __esModule: true,
  default: {
    getAll: async () => new Map(mockEntries),
    getTotalSize: async () => 10 * 1024 * 1024,
    delete: (key: string) => mockDelete(key),
  },
}));
jest.mock("@react-native-async-storage/async-storage", () => ({
  __esModule: true,
  default: { getItem: async () => null },
}));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { cleanupByRetention, cleanupBySize } from "@/features/settings/services/CacheCleanup";
import { DEFAULT_SETTINGS } from "@/features/settings/hooks/useStorageSettings";
import { logger } from "@/infrastructure/logger";
import { registerSoleCopyReader } from "@/shared/soleCopyGuard";

const DAY = 24 * 60 * 60 * 1000;

let unregister: () => void = () => undefined;
beforeEach(() => {
  mockEntries.clear();
  mockDelete.mockClear();
  (logger.info as jest.Mock).mockClear();
  // Nothing released: every entry is a copy of what the network still holds.
  unregister = registerSoleCopyReader(async () => new Set());
});
afterEach(() => unregister());

it("the retention sweep logs through logger, not console", async () => {
  const log = jest.spyOn(console, "log").mockImplementation(() => undefined);
  mockEntries.set("ipfs://old", {
    uri: "file:///a",
    timestamp: Date.now() - 400 * DAY,
    fileSize: 7,
    cid: "ipfs://old",
    type: "image",
    conversationType: "DIRECT",
  });
  const settings = {
    ...DEFAULT_SETTINGS,
    keepMedia: { ...DEFAULT_SETTINGS.keepMedia, privateChats: 7 as const },
  };
  const result = await cleanupByRetention(settings);
  expect(result.deletedItems).toBe(1);
  expect(logger.info).toHaveBeenCalledWith("[CacheCleanup] retention cleanup", {
    deletedItems: 1,
    freedBytes: 7,
  });
  expect(log).not.toHaveBeenCalled();
  log.mockRestore();
});

it("the size sweep logs through logger, not console", async () => {
  const log = jest.spyOn(console, "log").mockImplementation(() => undefined);
  mockEntries.set("ipfs://big", {
    uri: "file:///b",
    timestamp: 1,
    fileSize: 10 * 1024 * 1024,
    cid: "ipfs://big",
    type: "video",
  });
  const result = await cleanupBySize(5 * 1024 * 1024);
  expect(result.deletedItems).toBe(1);
  expect(logger.info).toHaveBeenCalledWith("[CacheCleanup] size cleanup", {
    deletedItems: 1,
    freedBytes: 10 * 1024 * 1024,
  });
  expect(log).not.toHaveBeenCalled();
  log.mockRestore();
});
