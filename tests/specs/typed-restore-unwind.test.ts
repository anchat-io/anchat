/**
 * The undo of a typed restore that made no account (`typedRestoreUnwind.ts`),
 * by itself: every module it reaches is a recorder, so what it did, and in
 * which order, is the assertion.
 *
 *   - The pointers go back BEFORE anything is erased.
 *   - An account this device lists, or may list (the registry unreadable), is
 *     never erased and its device never revoked.
 *   - A pointer that already named the phrase's root id is not put back to it
 *     when that root is erased; a pointer that could not be read is left alone.
 *   - A failing step stops nothing after it, and the undo never throws.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";

const mockCalls: string[] = [];
const ROOT_ID = "abababababababab";
const MOCK_PRIOR_ROOT_ID = "cdcdcdcdcdcdcdcd";
const ADDRESS = "SoLAddress111111111111111111111111111111111";
const MOCK_ACTIVE_KEY = "active-wallet";

let mockListed: string[] | Error = [];
let mockGatewayEnd: unknown = { ended: true, how: "revoked" };
let mockPurgeFails = false;
let mockPrefixRootId = MOCK_PRIOR_ROOT_ID;
let mockSessionAccount: string | null = MOCK_PRIOR_ROOT_ID;

jest.mock("@/data/crypto/mnemonic/SeedStorage", () => {
  const storage = jest.requireActual("@react-native-async-storage/async-storage").default;
  return {
    ACTIVE_WALLET_KEY: "active-wallet",
    SeedStorage: {
      setActiveWallet: async (rootId: string) => {
        mockCalls.push(`setActiveWallet:${rootId}`);
        await storage.setItem(MOCK_ACTIVE_KEY, rootId);
      },
    },
  };
});
jest.mock("@/infrastructure/sdk/PrefixedWalletStorage", () => ({
  walletStorage: {
    getRootId: () => mockPrefixRootId,
    setPrefix: (rootId: string) => mockCalls.push(`setPrefix:${rootId}`),
  },
}));
jest.mock("@/infrastructure/sync/connection/ConnectionLayer", () => ({
  getConnectionLayer: () => ({
    getSessionAccount: () => mockSessionAccount,
    setSessionAccount: (rootId: string | null) => mockCalls.push(`setSessionAccount:${rootId}`),
    clearSessionKeysForRootId: async (rootId: string) =>
      mockCalls.push(`clearSessionKeysForRootId:${rootId}`),
    getClient: () => ({
      auth: {
        logout: async (opts: { server: boolean; keepApiKey: boolean }) =>
          mockCalls.push(`logout:server=${opts.server},keepApiKey=${opts.keepApiKey}`),
      },
    }),
  }),
}));
jest.mock("@/infrastructure/auth/deviceSessionKey", () => ({
  heldDeviceKeyDid: async () => "did-1",
  endOwnGatewaySession: async (_auth: unknown, address: string, did: string) => {
    mockCalls.push(`endOwnGatewaySession:${address}:${did}`);
    return mockGatewayEnd;
  },
  forgetDeviceKey: async (address: string) => mockCalls.push(`forgetDeviceKey:${address}`),
}));
jest.mock("@/features/settings/services/walletArtifacts", () => ({
  purgeWalletArtifacts: async (rootId: string) => {
    mockCalls.push(`purgeWalletArtifacts:${rootId}`);
    if (mockPurgeFails) throw new Error("wallet artifacts still on device");
  },
}));
jest.mock("@/features/settings/services/eraseAccountFiles", () => ({
  readAccountsOnDevice: async () => {
    if (mockListed instanceof Error) throw mockListed;
    return { rootIds: mockListed };
  },
}));
jest.mock("@/features/auth/appLock/authOrigin", () => ({
  clearAuthOrigin: async (rootId: string) => mockCalls.push(`clearAuthOrigin:${rootId}`),
}));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import {
  noteBeforeTypedRestore,
  unwindTypedRestore,
  type BeforeTypedRestore,
} from "@/features/auth/services/typedRestoreUnwind";
import { authStore } from "@/state/stores/authStore";
import { logger } from "@/infrastructure/logger";

const storage = AsyncStorage as unknown as {
  __store: Map<string, string>;
  __failReads: (message: string | null) => void;
};

const lockWallet = () => {
  mockCalls.push("lockWallet");
};

/** The pointers before the attempt, then moved to the phrase's root as the restore does. */
async function attempt(prior: string | null): Promise<BeforeTypedRestore> {
  if (prior) await AsyncStorage.setItem(MOCK_ACTIVE_KEY, prior);
  mockPrefixRootId = prior ?? "default";
  mockSessionAccount = prior;
  authStore.setState({
    status: "unauthenticated",
    userId: null,
    rootId: prior,
    walletAddress: null,
    chainType: null,
  });
  const before = await noteBeforeTypedRestore();
  await AsyncStorage.setItem(MOCK_ACTIVE_KEY, ROOT_ID);
  authStore.setState({ ...authStore.getState(), rootId: ROOT_ID });
  return before;
}

const unwind = (before: BeforeTypedRestore, address: string | null = ADDRESS) =>
  unwindTypedRestore({ rootId: ROOT_ID, address, before, lockWallet });

beforeEach(() => {
  mockCalls.length = 0;
  mockListed = [];
  mockGatewayEnd = { ended: true, how: "revoked" };
  mockPurgeFails = false;
  storage.__store.clear();
  storage.__failReads(null);
  jest.clearAllMocks();
});

describe("a phrase no account on this device uses", () => {
  it("ends the session, puts the pointers back, then erases", async () => {
    // MUTATION: an erase moved above the pointers — a kill half-way leaves
    // the prior account's active-wallet pointer gone.
    await unwind(await attempt(MOCK_PRIOR_ROOT_ID));
    expect(mockCalls).toEqual([
      `endOwnGatewaySession:${ADDRESS}:did-1`,
      "logout:server=false,keepApiKey=true",
      `clearSessionKeysForRootId:${ROOT_ID}`,
      `setSessionAccount:${MOCK_PRIOR_ROOT_ID}`,
      `setActiveWallet:${MOCK_PRIOR_ROOT_ID}`,
      `setPrefix:${MOCK_PRIOR_ROOT_ID}`,
      "lockWallet",
      `forgetDeviceKey:${ADDRESS}`,
      `purgeWalletArtifacts:${ROOT_ID}`,
      `clearAuthOrigin:${ROOT_ID}`,
    ]);
    expect(authStore.getState().rootId).toBe(MOCK_PRIOR_ROOT_ID);
    expect(storage.__store.get(MOCK_ACTIVE_KEY)).toBe(MOCK_PRIOR_ROOT_ID);
  });

  it("no active wallet before: the pointer is removed, not set", async () => {
    // MUTATION: the pointer left naming the erased root.
    await unwind(await attempt(null));
    expect(storage.__store.has(MOCK_ACTIVE_KEY)).toBe(false);
    expect(mockCalls.filter(c => c.startsWith("setActiveWallet"))).toEqual([]);
    expect(mockCalls).toContain("setSessionAccount:null");
    expect(mockCalls).toContain("setPrefix:default");
    expect(authStore.getState().rootId).toBeNull();
  });

  it("pointers that already named the phrase's root are not put back to it", async () => {
    // An earlier attempt with the same words failed half-way and left them.
    // MUTATION: they are restored to the root just erased.
    await unwind(await attempt(ROOT_ID));
    expect(storage.__store.has(MOCK_ACTIVE_KEY)).toBe(false);
    expect(mockCalls).toContain("setSessionAccount:null");
    expect(mockCalls).toContain("setPrefix:default");
    expect(mockCalls).not.toContain(`setPrefix:${ROOT_ID}`);
    expect(authStore.getState().rootId).toBeNull();
    expect(mockCalls).toContain(`purgeWalletArtifacts:${ROOT_ID}`);
  });

  it("an active-wallet pointer that could not be read is left as it is", async () => {
    // MUTATION: a failed read taken for "none" — the pointer is removed.
    storage.__failReads("unreadable");
    const before = await noteBeforeTypedRestore();
    storage.__failReads(null);
    expect(before.activeWallet).toEqual({ read: false });
    await AsyncStorage.setItem(MOCK_ACTIVE_KEY, "eeeeeeeeeeeeeeee");
    await unwind(before);
    expect(storage.__store.get(MOCK_ACTIVE_KEY)).toBe("eeeeeeeeeeeeeeee");
    expect(mockCalls.filter(c => c.startsWith("setActiveWallet"))).toEqual([]);
  });

  it("the gateway not ending the session stops nothing after it", async () => {
    // MUTATION: the steps run in sequence without isolation.
    mockGatewayEnd = { ended: false, code: null, httpStatus: null, message: "offline" };
    await expect(unwind(await attempt(MOCK_PRIOR_ROOT_ID))).resolves.toBeUndefined();
    expect(mockCalls).toContain(`purgeWalletArtifacts:${ROOT_ID}`);
    expect(mockCalls).toContain(`forgetDeviceKey:${ADDRESS}`);
    expect(logger.error).toHaveBeenCalledWith("auth.restore.unwind_incomplete", undefined, {
      failed: "gateway-session",
    });
  });

  it("a step that throws stops nothing after it, and the undo does not throw", async () => {
    mockPurgeFails = true;
    await expect(unwind(await attempt(MOCK_PRIOR_ROOT_ID))).resolves.toBeUndefined();
    expect(mockCalls.slice(-2)).toEqual([
      `purgeWalletArtifacts:${ROOT_ID}`,
      `clearAuthOrigin:${ROOT_ID}`,
    ]);
    expect(logger.error).toHaveBeenCalledWith("auth.restore.unwind_incomplete", undefined, {
      failed: "wallet-artifacts",
    });
  });

  it("a sign-in that never got an address: no gateway or device-key step", async () => {
    await unwind(await attempt(MOCK_PRIOR_ROOT_ID), null);
    expect(mockCalls.filter(c => /Gateway|DeviceKey/.test(c))).toEqual([]);
    expect(mockCalls).toContain(`purgeWalletArtifacts:${ROOT_ID}`);
  });
});

describe("a root id this device lists", () => {
  it("keeps its data and its device: only the session in memory and the pointers", async () => {
    // MUTATION: the erase runs without asking the registry.
    mockListed = [ROOT_ID];
    await unwind(await attempt(MOCK_PRIOR_ROOT_ID));
    expect(mockCalls).toEqual([
      "logout:server=false,keepApiKey=true",
      `setSessionAccount:${MOCK_PRIOR_ROOT_ID}`,
      `setActiveWallet:${MOCK_PRIOR_ROOT_ID}`,
      `setPrefix:${MOCK_PRIOR_ROOT_ID}`,
      "lockWallet",
    ]);
  });

  it("its own root as the prior pointer is put back to it", async () => {
    mockListed = [ROOT_ID];
    await unwind(await attempt(ROOT_ID));
    expect(storage.__store.get(MOCK_ACTIVE_KEY)).toBe(ROOT_ID);
    expect(authStore.getState().rootId).toBe(ROOT_ID);
  });
});

describe("a registry that cannot be read", () => {
  it("erases nothing and revokes no device, but ends the session and clears its slot", async () => {
    // MUTATION: "could not tell" read as "not listed" (an erase), or the
    // session left standing at the gateway with its refresh token on the phone.
    mockListed = new Error("registry unreadable");
    await unwind(await attempt(MOCK_PRIOR_ROOT_ID));
    expect(mockCalls).toEqual([
      "logout:server=true,keepApiKey=true",
      `clearSessionKeysForRootId:${ROOT_ID}`,
      `setSessionAccount:${MOCK_PRIOR_ROOT_ID}`,
      `setActiveWallet:${MOCK_PRIOR_ROOT_ID}`,
      `setPrefix:${MOCK_PRIOR_ROOT_ID}`,
      "lockWallet",
    ]);
  });
});
