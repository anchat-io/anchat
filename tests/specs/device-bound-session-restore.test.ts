/**
 * The typed-seed sign-in binds its session to the
 * account's own slot exactly as before the QR link shared its body.
 *
 * The restore's writes moved into `restoreFromPhrase` (useAuthFlow.ts), which a
 * link's grant mockCalls with its own inputs. The owner's condition: the typed path
 * behaves as before. This runs the REAL hook on React's server render pass and
 * mockCalls `handleRestoreMnemonic` as the screen does; every module it reaches is a
 * recorder, so the order of what it did is the assertion: the session slot is
 * named for the import's root id before anything is imported or signed in, the
 * keys' debt an earlier Forget left (owed-account-erase) is paid before
 * anything is written for that root id, and the sign-in is the ordinary one (no
 * link expectation reaches it).
 */
import * as React from "react";

const { renderToString } = jest.requireActual("react-dom/server") as {
  renderToString(element: React.ReactElement): string;
};

const mockCalls: string[] = [];
const mockRootHash = new Uint8Array(32).fill(0xab);
const ROOT_ID = "abababababababab";
const MOCK_ADDRESS = "SoLAddress111111111111111111111111111111111";
const MOCK_ACCOUNT = {
  id: "acct-1",
  addresses: { solana: MOCK_ADDRESS, evm: "0xe", bitcoin: "bc1" },
};

// Declarations, not consts: the mock factories below run when the hook is
// imported, which babel hoists above every const of this file.
function mockRecord(name: string, answer?: unknown) {
  return (...args: unknown[]) => {
    mockCalls.push(`${name}${args.length && typeof args[0] === "string" ? `:${args[0]}` : ""}`);
    return answer;
  };
}
function mockRecordAsync(name: string, answer?: unknown) {
  return async (...args: unknown[]) => mockRecord(name, answer)(...args);
}

let mockLookupAnswer: unknown = null;
/** The accounts this device lists before the restore. */
let mockListedRootIds: string[] = [];
/** The wallet import throws (a write of the attempt failing). */
let mockImportFails = false;
/** The account the pointers named before the restore moved them. */
const MOCK_PRIOR_ROOT_ID = "cdcdcdcdcdcdcdcd";

jest.mock("@/data/crypto", () => ({
  keyStore: {},
  SeedStorage: {
    setActiveWallet: mockRecordAsync("setActiveWallet"),
    saveSeed: mockRecordAsync("saveSeed"),
    markSeedConfirmed: mockRecordAsync("markSeedConfirmed"),
  },
  MnemonicManager: {
    normalizeMnemonic: (m: string) => m.trim(),
    mnemonicToSeed: async () => new Uint8Array(64).fill(7),
  },
}));
jest.mock("@rootwallet-io/root", () => ({ computeIdentityHash: () => mockRootHash }));
jest.mock("@rootwallet-io/root/react", () => ({
  useWallet: () => ({
    isInitialized: true,
    isUnlocked: true,
    import: async () => {
      mockCalls.push("importWallet");
      if (mockImportFails) throw new Error("the import failed");
      return MOCK_ACCOUNT;
    },
    lock: mockRecord("lockWallet"),
  }),
  useAccount: () => ({ activeAccount: null }),
  useMessageSigning: () => ({
    signMessage: mockRecordAsync("signMessage", { signature: "sig", address: MOCK_ADDRESS }),
  }),
  useWalletContext: () => ({ wallet: null }),
}));
jest.mock("@/infrastructure/sync/connection/ConnectionLayer", () => ({
  getConnectionLayer: () => ({
    setSessionAccount: mockRecord("setSessionAccount"),
    getSessionAccount: () => MOCK_PRIOR_ROOT_ID,
    clearSessionKeysForRootId: mockRecordAsync("clearSessionKeysForRootId"),
    getClient: () => ({
      auth: {
        logout: async (opts: { server: boolean; keepApiKey: boolean }) => {
          mockCalls.push(`sessionLogout:server=${opts.server},keepApiKey=${opts.keepApiKey}`);
        },
      },
    }),
  }),
}));
jest.mock("@/infrastructure/sdk/PrefixedWalletStorage", () => ({
  walletStorage: { setPrefix: mockRecord("setPrefix"), getRootId: () => MOCK_PRIOR_ROOT_ID },
  PrefixedWalletStorage: { clearForRootId: mockRecordAsync("clearForRootId") },
}));
// What the undo of a typed phrase with no account reaches.
jest.mock("@/data/crypto/mnemonic/SeedStorage", () => ({
  ACTIVE_WALLET_KEY: "active-wallet",
  SeedStorage: { setActiveWallet: mockRecordAsync("setActiveWallet") },
}));
jest.mock("@/infrastructure/auth/deviceSessionKey", () => ({
  heldDeviceKeyDid: async () => "did-1",
  endOwnGatewaySession: async (_auth: unknown, address: string, did: string) => {
    mockCalls.push(`endOwnGatewaySession:${address}:${did}`);
    return { ended: true, how: "revoked" };
  },
  forgetDeviceKey: mockRecordAsync("forgetDeviceKey"),
}));
jest.mock("@/features/settings/services/eraseAccountFiles", () => ({
  readAccountsOnDevice: async () => ({ rootIds: mockListedRootIds }),
}));
jest.mock("@/features/auth/services/WalletAuthService", () => ({
  getInternalPassword: async () => "pwd",
  requestSignInMessage: mockRecordAsync("requestSignInMessage", "message"),
  signatureForGateway: () => "sig-for-gateway",
  verifySignIn: (input: { address: string }) => mockRecordAsync("verifySignIn")(input.address),
  getUserByWallet: async (address: string) => {
    mockCalls.push(`getUserByWallet:${address}`);
    if (mockLookupAnswer === "stop") throw new Error("stop after the lookup");
    return mockLookupAnswer;
  },
  siweReauth: jest.fn(),
}));
jest.mock("@/features/auth/appLock/clearAppLockState", () => ({
  settleLockClearBeforeImport: mockRecordAsync("settleLockClearBeforeImport"),
}));
jest.mock("@/features/settings/services/walletArtifacts", () => ({
  settleOwedPurgeBeforeAdd: mockRecordAsync("settleOwedPurgeBeforeAdd"),
  purgeWalletArtifacts: mockRecordAsync("purgeWalletArtifacts"),
}));
jest.mock("@/features/auth/appLock/authOrigin", () => ({
  setAuthOrigin: mockRecordAsync("setAuthOrigin"),
  clearAuthOrigin: mockRecordAsync("clearAuthOrigin"),
}));
jest.mock("@/features/auth/services/refusedSignIn", () => ({
  eraseAccountRefusedAsRemoved: async () => "not_a_removal",
}));
jest.mock("@/data/crypto/v2/linkedDeviceKeys", () => ({
  holdLinkedDeviceKeys: mockRecord("holdLinkedDeviceKeys"),
  dropLinkedDeviceKeys: mockRecord("dropLinkedDeviceKeys"),
}));
jest.mock("@/data/crypto/v2/deviceLink", () => ({
  DeviceLinkError: class DeviceLinkError extends Error {
    reason: string;
    constructor(why: string) {
      super(why);
      this.reason = why;
    }
  },
}));
jest.mock("@/features/auth/services/signupSteps", () => ({
  reportingStep: () => (_step: string, run: () => unknown) => run(),
}));
jest.mock("@/state/stores/authStore", () => {
  let state: Record<string, unknown> = { status: "unauthenticated", userId: null };
  return {
    authStore: {
      getState: () => state,
      setState: (next: Record<string, unknown>) => {
        state = next;
      },
    },
  };
});
jest.mock("@/providers/EncryptionSetupContext", () => ({
  useEncryptionSetup: () => ({ needsRecovery: false, clearRecovery: jest.fn() }),
}));
jest.mock("@/shared/hooks/useGuardedRouter", () => ({
  useGuardedRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
}));
// The way to /login after a teardown (navigateAfterTeardown) holds the imperative router.
jest.mock("expo-router", () => ({ router: { replace: jest.fn() } }));
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: jest.fn() }));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("@/shared/presenceSender", () => ({ farewellPresence: jest.fn() }));
jest.mock("@/features/auth/services/autoUnlockTarget", () => ({ autoUnlockTarget: jest.fn() }));
jest.mock("@/auth/authRpc", () => ({ authRpcInvoke: mockRecordAsync("authRpcInvoke") }));
jest.mock("@/features/subscription", () => ({ subscriptionService: {} }));
jest.mock("@/shared/ownAvatar", () => ({ ownAvatarOf: jest.fn() }));
jest.mock("@/features/auth/services/pickerAccounts", () => ({ pickerAccountsOf: jest.fn() }));
jest.mock("@/shared/errorMessages", () => ({
  formatUserError: (m: string) => m,
  humanizeDeviceKeyError: () => null,
  misbehavingGatewayRemovalMessage: () => "m",
  unprovenRemovalMessage: () => "u",
  isWrongWalletPassword: () => false,
}));
jest.mock("@/infrastructure/auth/SessionRecoveryController", () => ({
  sessionRecoveryController: {},
}));
jest.mock("@/calling/state/callStore", () => ({ clearCallStoreForAccountChange: jest.fn() }));
jest.mock("@/features/auth/services/EncryptionSetupService", () => ({ seedLoads: jest.fn() }));
jest.mock("@/features/auth/services/signupNotice", () => ({ outcomeOfSignupNotice: jest.fn() }));
jest.mock("@/features/auth/services/restorePhraseDialogs", () => ({
  tellNoAccountFound: mockRecordAsync("tellNoAccountFound"),
}));

import { useAuthFlow } from "@/features/auth/hooks/useAuthFlow";
import { authStore } from "@/state/stores/authStore";
import AsyncStorage from "@react-native-async-storage/async-storage";

/** The hook's handlers, from one render on React's real (server) pass. */
function renderFlow(): ReturnType<typeof useAuthFlow> {
  let flow: ReturnType<typeof useAuthFlow> | null = null;
  const Probe = () => {
    flow = useAuthFlow();
    return null;
  };
  renderToString(React.createElement(Probe));
  if (!flow) throw new Error("the probe never rendered");
  return flow;
}

/** The writes and sign-in steps whose order the binding depends on. */
const ORDERED = [
  "settleLockClearBeforeImport",
  "settleOwedPurgeBeforeAdd",
  "holdLinkedDeviceKeys",
  "setPrefix",
  "setSessionAccount",
  "setActiveWallet",
  "clearForRootId",
  "importWallet",
  "saveSeed",
  "markSeedConfirmed",
  "requestSignInMessage",
  "signMessage",
  "verifySignIn",
  "getUserByWallet",
];
const ordered = () => mockCalls.filter(c => ORDERED.includes(c.split(":")[0]));

beforeEach(async () => {
  // The active wallet before the restore, as the snapshot reads it.
  await AsyncStorage.setItem("active-wallet", MOCK_PRIOR_ROOT_ID);
  mockCalls.length = 0;
  mockLookupAnswer = "stop";
  mockListedRootIds = [];
  mockImportFails = false;
  authStore.setState({
    status: "unauthenticated",
    userId: null,
    rootId: MOCK_PRIOR_ROOT_ID,
    walletAddress: null,
    chainType: null,
  });
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe("the typed-seed sign-in (handleRestoreMnemonic)", () => {
  it("names the account's session slot before it imports or signs in, as before the shared body", async () => {
    await renderFlow().handleRestoreMnemonic(" one two three ");
    // MUTATION: settleOwedPurgeBeforeAdd moved below the first write, or skipped
    // — the import's seed is erased by the owed wipe it did not pay first.
    // MUTATION: setSessionAccount moved after the sign-in, or under `if (linked)`
    // — the refresh token lands in the device-wide slot and the first refresh
    // after a restart needs a wallet sign-in.
    expect(ordered()).toEqual([
      `settleLockClearBeforeImport:${ROOT_ID}`,
      `settleOwedPurgeBeforeAdd:${ROOT_ID}`,
      `setPrefix:${ROOT_ID}`,
      `setSessionAccount:${ROOT_ID}`,
      `setActiveWallet:${ROOT_ID}`,
      `clearForRootId:${ROOT_ID}`,
      "importWallet",
      `saveSeed:${ROOT_ID}`,
      `markSeedConfirmed:${ROOT_ID}`,
      `requestSignInMessage:${MOCK_ADDRESS}`,
      "signMessage",
      `verifySignIn:${MOCK_ADDRESS}`,
      `getUserByWallet:${MOCK_ADDRESS}`,
      // The lookup failed: the attempt's pointers go back (the undo's own order
      // is typed-restore-unwind.test.ts).
      `setSessionAccount:${MOCK_PRIOR_ROOT_ID}`,
      `setActiveWallet:${MOCK_PRIOR_ROOT_ID}`,
      `setPrefix:${MOCK_PRIOR_ROOT_ID}`,
    ]);
    // The typed path holds no link keys and drops none.
    expect(mockCalls.filter(c => c.includes("LinkedDeviceKeys"))).toEqual([]);
  });

  /** What the restore did after the lookup answered. */
  const afterLookup = () =>
    mockCalls.slice(mockCalls.indexOf(`getUserByWallet:${MOCK_ADDRESS}`) + 1);

  it("no account for the typed phrase: nothing is made, the attempt is undone, then Back", async () => {
    // A typed phrase is never made into a new account; under a link the same
    // answer is `link-account-mismatch`. MUTATION: the typed call passes an
    // expectation — the lookup's null throws and the screen errors.
    mockLookupAnswer = null;
    await renderFlow().handleRestoreMnemonic("one two three");
    // MUTATION: any step of the undo dropped, or the dialog shown before it.
    expect(afterLookup()).toEqual([
      // The gateway session ends, by the device key the attempt signed in with.
      `endOwnGatewaySession:${MOCK_ADDRESS}:did-1`,
      // The SDK's session on this device only; every other account's tokens stay.
      "sessionLogout:server=false,keepApiKey=true",
      `clearSessionKeysForRootId:${ROOT_ID}`,
      // The pointers back before anything is erased.
      `setSessionAccount:${MOCK_PRIOR_ROOT_ID}`,
      `setActiveWallet:${MOCK_PRIOR_ROOT_ID}`,
      `setPrefix:${MOCK_PRIOR_ROOT_ID}`,
      "lockWallet",
      `forgetDeviceKey:${MOCK_ADDRESS}`,
      // Seed, mnemonic, SDK wallet data and every other root-id artifact.
      `purgeWalletArtifacts:${ROOT_ID}`,
      `clearAuthOrigin:${ROOT_ID}`,
      "tellNoAccountFound",
    ]);
    // No account, no server user: nothing is created or finalized.
    expect(mockCalls.filter(c => c.startsWith("authRpcInvoke"))).toEqual([]);
    expect(authStore.getState()).toMatchObject({
      status: "unauthenticated",
      userId: null,
      rootId: MOCK_PRIOR_ROOT_ID,
    });
    // Nothing failed: neither the sign-in nor the restore said an error.
    expect(console.error).not.toHaveBeenCalled();
  });

  it("an account this device already lists keeps its data; only the pointers go back", async () => {
    // MUTATION: the undo erases by root id without asking the registry — a
    // listed account's seed and device key are taken.
    mockLookupAnswer = null;
    mockListedRootIds = [ROOT_ID];
    await renderFlow().handleRestoreMnemonic("one two three");
    expect(afterLookup()).toEqual([
      "sessionLogout:server=false,keepApiKey=true",
      `setSessionAccount:${MOCK_PRIOR_ROOT_ID}`,
      `setActiveWallet:${MOCK_PRIOR_ROOT_ID}`,
      `setPrefix:${MOCK_PRIOR_ROOT_ID}`,
      "lockWallet",
      "tellNoAccountFound",
    ]);
  });

  it("a sign-in that fails before the lookup answers is undone too, with no dialog", async () => {
    // MUTATION: a failed sign-in leaves the attempt's seed and pointers.
    mockLookupAnswer = "stop";
    await renderFlow().handleRestoreMnemonic("one two three");
    expect(afterLookup()).toEqual([
      `endOwnGatewaySession:${MOCK_ADDRESS}:did-1`,
      "sessionLogout:server=false,keepApiKey=true",
      `clearSessionKeysForRootId:${ROOT_ID}`,
      `setSessionAccount:${MOCK_PRIOR_ROOT_ID}`,
      `setActiveWallet:${MOCK_PRIOR_ROOT_ID}`,
      `setPrefix:${MOCK_PRIOR_ROOT_ID}`,
      "lockWallet",
      `forgetDeviceKey:${MOCK_ADDRESS}`,
      `purgeWalletArtifacts:${ROOT_ID}`,
      `clearAuthOrigin:${ROOT_ID}`,
    ]);
  });

  it("a failed sign-in of an account this device lists erases nothing of it", async () => {
    // MUTATION: the undo erases a listed account's data on a network failure.
    mockLookupAnswer = "stop";
    mockListedRootIds = [ROOT_ID];
    await renderFlow().handleRestoreMnemonic("one two three");
    expect(
      mockCalls.filter(c => /^(purgeWalletArtifacts|forgetDeviceKey|endOwnGatewaySession)/.test(c)),
    ).toEqual([]);
  });

  it("a write of the attempt that throws is undone before the error is said", async () => {
    // MUTATION: the catch rethrows without the undo — the moved pointers stay.
    mockImportFails = true;
    await renderFlow().handleRestoreMnemonic("one two three");
    const tail = mockCalls.slice(mockCalls.indexOf("importWallet") + 1);
    // No sign-in was made, so no gateway session or device key to end.
    expect(tail).toEqual([
      "sessionLogout:server=false,keepApiKey=true",
      `clearSessionKeysForRootId:${ROOT_ID}`,
      `setSessionAccount:${MOCK_PRIOR_ROOT_ID}`,
      `setActiveWallet:${MOCK_PRIOR_ROOT_ID}`,
      `setPrefix:${MOCK_PRIOR_ROOT_ID}`,
      "lockWallet",
      `purgeWalletArtifacts:${ROOT_ID}`,
      `clearAuthOrigin:${ROOT_ID}`,
    ]);
    expect(console.error).toHaveBeenCalled();
  });

  it("an account the lookup finds restores with no dialog and nothing undone", async () => {
    // MUTATION: the no-account answer given for a found account.
    mockLookupAnswer = { user_id: "user-1", is_active: 1 };
    await renderFlow().handleRestoreMnemonic("one two three");
    expect(mockCalls).toContain(`getUserByWallet:${MOCK_ADDRESS}`);
    expect(mockCalls).not.toContain("tellNoAccountFound");
    expect(mockCalls.filter(c => c.startsWith("purgeWalletArtifacts"))).toEqual([]);
    expect(mockCalls).not.toContain("lockWallet");
  });
});

describe("the link's import (handleLinkedImport) is the same writes with its own inputs", () => {
  it("binds the same slot in the same order, holds the link's keys, and refuses another account", async () => {
    mockLookupAnswer = { user_id: "someone-else" };
    const device = { deviceId: "dev-1" } as never;
    await expect(
      renderFlow().handleLinkedImport({ phrase: "one two three", userId: "user-1", device }),
    ).rejects.toMatchObject({ reason: "link-account-mismatch" });
    expect(ordered()).toEqual([
      `settleLockClearBeforeImport:${ROOT_ID}`,
      `settleOwedPurgeBeforeAdd:${ROOT_ID}`,
      // The keys' debt is paid before the link's keys are held (owed-account-erase).
      `holdLinkedDeviceKeys:${ROOT_ID}`,
      `setPrefix:${ROOT_ID}`,
      `setSessionAccount:${ROOT_ID}`,
      `setActiveWallet:${ROOT_ID}`,
      `clearForRootId:${ROOT_ID}`,
      "importWallet",
      `saveSeed:${ROOT_ID}`,
      `markSeedConfirmed:${ROOT_ID}`,
      `requestSignInMessage:${MOCK_ADDRESS}`,
      "signMessage",
      `verifySignIn:${MOCK_ADDRESS}`,
      `getUserByWallet:${MOCK_ADDRESS}`,
    ]);
    // The import drops none of the link's keys on a failure: they are the link
    // session's (its erase drops them; an import kept after an outage is tried
    // again with them, device-link-accept). MUTATION: the
    // restore's catch zeroes them, and a retried import's join no longer matches
    // what the code covered.
    expect(mockCalls).not.toContain(`dropLinkedDeviceKeys:${ROOT_ID}`);
  });

  it("a link whose account the lookup does not know is the link's mismatch, never the typed phrase's answer", async () => {
    // MUTATION: the typed phrase's answer given for any import with no account,
    // above the link's own check — the link's erase is skipped.
    mockLookupAnswer = null;
    const device = { deviceId: "dev-1" } as never;
    await expect(
      renderFlow().handleLinkedImport({ phrase: "one two three", userId: "user-1", device }),
    ).rejects.toMatchObject({ reason: "link-account-mismatch" });
    expect(mockCalls).not.toContain("tellNoAccountFound");
    expect(mockCalls.filter(c => c.startsWith("purgeWalletArtifacts"))).toEqual([]);
  });
});
