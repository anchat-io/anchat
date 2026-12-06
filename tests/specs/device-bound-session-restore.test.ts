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
    import: mockRecordAsync("importWallet", MOCK_ACCOUNT),
  }),
  useAccount: () => ({ activeAccount: null }),
  useMessageSigning: () => ({
    signMessage: mockRecordAsync("signMessage", { signature: "sig", address: MOCK_ADDRESS }),
  }),
  useWalletContext: () => ({ wallet: null }),
}));
jest.mock("@/infrastructure/sync/connection/ConnectionLayer", () => ({
  getConnectionLayer: () => ({ setSessionAccount: mockRecord("setSessionAccount") }),
}));
jest.mock("@/infrastructure/sdk/PrefixedWalletStorage", () => ({
  walletStorage: { setPrefix: mockRecord("setPrefix") },
  PrefixedWalletStorage: { clearForRootId: mockRecordAsync("clearForRootId") },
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
}));
jest.mock("@/features/auth/appLock/authOrigin", () => ({
  setAuthOrigin: mockRecordAsync("setAuthOrigin"),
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
jest.mock("@/auth/authRpc", () => ({ authRpcInvoke: jest.fn() }));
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

import { useAuthFlow } from "@/features/auth/hooks/useAuthFlow";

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

beforeEach(() => {
  mockCalls.length = 0;
  mockLookupAnswer = "stop";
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
    ]);
    // The typed path holds no link keys and drops none.
    expect(mockCalls.filter(c => c.includes("LinkedDeviceKeys"))).toEqual([]);
  });

  it("goes on past an account the lookup does not know: no link expectation reaches the sign-in", async () => {
    // A typed restore of a wallet with no account goes to onboarding; under a
    // link the same answer is `link-account-mismatch`. MUTATION: the typed call
    // passes an expectation — the lookup's null throws and the screen errors.
    mockLookupAnswer = null;
    const flow = renderFlow();
    await flow.handleRestoreMnemonic("one two three");
    expect(mockCalls).toContain(`getUserByWallet:${MOCK_ADDRESS}`);
    // Nothing failed: neither the sign-in nor the restore said an error.
    expect(console.error).not.toHaveBeenCalled();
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
});
