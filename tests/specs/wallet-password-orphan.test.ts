/**
 * A layout-1 wallet password (stored in the clear) that guards no wallet storage
 * is deleted and replaced on the create path; one that still guards a wallet is
 * refused by name; a wallet no listed account names counts for nothing (every new account was refused on phones whose accounts were all
 * erased, the device-wide password having outlived them).
 */
const mockStore = new Map<string, string>();
jest.mock("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 0,
  getItemAsync: async (k: string) => mockStore.get(k) ?? null,
  deleteItemAsync: async (k: string) => {
    mockStore.delete(k);
  },
}));
jest.mock("@/infrastructure/keychain/secureStoreWrite", () => ({
  secureStoreSetItem: async (k: string, v: string) => {
    mockStore.set(k, v);
  },
}));
const mockAsync = new Map<string, string>();
jest.mock("@react-native-async-storage/async-storage", () => ({
  getAllKeys: async () => [...mockAsync.keys()],
  setItem: async (k: string, v: string) => {
    mockAsync.set(k, v);
  },
}));
const mockKey = new Uint8Array(32).fill(7);
let mockListed: string[] = [];
jest.mock("@/data/crypto/mnemonic/SeedStorage", () => ({
  SeedStorage: {
    readDeviceAccountsStrict: async () => mockListed.map(rootId => ({ rootId })),
  },
}));
jest.mock("@/data/crypto/v2/historyVault", () => ({
  ensureHistoryKey: async () => mockKey,
  HistoryLockedError: class extends Error {},
}));
jest.mock("@/infrastructure/keychain/historyKeyNative", () => ({
  nativeHistoryKeySource: { read: async () => mockKey },
}));
jest.mock("@/data/crypto/v2/secretStore", () => ({
  sealBytes: (b: Uint8Array) => Buffer.from(b).toString("base64"),
  openSealed: (s: string) => new Uint8Array(Buffer.from(s, "base64")),
}));
jest.mock("@/data/crypto/core", () => ({
  randomBytes: (n: number) => new Uint8Array(n).fill(9),
}));
jest.mock("@rootwallet-io/root", () => ({ passwordPolicyProblem: () => null }));
jest.mock("@/infrastructure/sdk/client", () => ({ getClient: jest.fn() }));
jest.mock("@/infrastructure/auth/deviceSessionKey", () => ({}));
jest.mock("@/infrastructure/auth/deviceAttestation", () => ({}));
jest.mock("@/features/auth/services/signupSteps", () => ({}));
jest.mock("@/config/env", () => ({ ENV: {} }));
jest.mock("@/auth/authRpc", () => ({}));
jest.mock("react-native", () => ({ AppState: { currentState: "active" } }));

import {
  getInternalPassword,
  InternalPasswordLayoutError,
  SEALED_INTERNAL_PASSWORD_PREFIX,
} from "@/features/auth/services/WalletAuthService";

const KEY = "anchat-wallet-key";

beforeEach(() => {
  mockStore.clear();
  mockAsync.clear();
  mockListed = [];
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

it("replaces a layout-1 password when no wallet storage remains", async () => {
  mockStore.set(KEY, "old-plain-password");
  mockStore.set("anchat-wallet-key-migrating", "old-plain-password");
  const pwd = await getInternalPassword();
  expect(pwd).not.toBe("old-plain-password");
  expect(mockStore.get(KEY)?.startsWith(SEALED_INTERNAL_PASSWORD_PREFIX)).toBe(true);
  expect(mockStore.has("anchat-wallet-key-migrating")).toBe(false);
});

it("refuses a layout-1 password while a listed account holds a wallet", async () => {
  mockStore.set(KEY, "old-plain-password");
  mockListed = ["abc"];
  mockAsync.set("wallet_abc:wallet:data", "x");
  await expect(getInternalPassword()).rejects.toBeInstanceOf(InternalPasswordLayoutError);
  expect(mockStore.get(KEY)).toBe("old-plain-password");
});

it("replaces it when the only wallet left is one no listed account names", async () => {
  mockStore.set(KEY, "old-plain-password");
  mockListed = ["other"];
  mockAsync.set("wallet_abc:wallet:data", "x");
  const pwd = await getInternalPassword();
  expect(pwd).not.toBe("old-plain-password");
});

it("refuses when the registry cannot be read", async () => {
  mockStore.set(KEY, "old-plain-password");
  const { SeedStorage } = jest.requireMock("@/data/crypto/mnemonic/SeedStorage");
  const spy = jest
    .spyOn(SeedStorage, "readDeviceAccountsStrict")
    .mockRejectedValueOnce(new Error("unreadable"));
  await expect(getInternalPassword()).rejects.toThrow("unreadable");
  expect(mockStore.get(KEY)).toBe("old-plain-password");
  spy.mockRestore();
});

it("keeps a layout-2 password", async () => {
  const first = await getInternalPassword();
  expect(await getInternalPassword()).toBe(first);
});
