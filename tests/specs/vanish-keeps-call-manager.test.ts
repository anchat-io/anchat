/**
 * A vanish ends the live call once it is queued but keeps the CallManager
 * until the erase really runs.
 *
 * The call must not run on behind the blank cover of a duress vanish while the
 * confirmation is awaited (up to 60 s). But a vanish can still be left pending
 * or never confirmed, and the app then carries on with this account: resetting
 * the manager would leave it unable to take a call until restart. The erase
 * that commits is the floor that resets it. A vanish that cannot even be sent
 * (refused, or retried on every reconnect) touches the call not at all.
 *
 * Runs the REAL CallManager, `vanishAccountEverywhere` and
 * `eraseVanishedAccountHere` together; the neighbours are fakes.
 *
 * RULE FOR THIS FILE: every assertion traces to a shipped bug
 * or to an invariant stated in a code comment.
 */

// Whether this device has an identity to sign the vanish with.
let mockCanSign = false;
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => ({
    outboxRepo: { clearBackoffForCurrentUser: async () => ({ updated: 0 }) },
    outboxFlusher: {
      flushAndWait: async () => ({ drained: true, leftover: 0 }),
      stop: async () => undefined,
    },
    rpc: { stop: async () => undefined },
    syncEngine: { stop: async () => undefined },
    quiesce: async () => undefined,
    // The vanish signer's first read.
    devicePrekeySecretRepo: {
      findIdentity: async () => (mockCanSign ? { device_id: "d1" } : null),
    },
    ownRosterRepo: { find: async () => ({ roster_version: 1, self_lapsed_at: null }) },
    db: { execute: async () => ({ rowsAffected: 0 }), wipeAccount: async () => undefined },
    // The contacts the vanish tells; the use case itself is mocked.
    relations: { doors: {} },
  }),
}));
jest.mock("@/data/crypto", () => ({ SeedStorage: {} }));
jest.mock("@/calling/state/callStore", () => ({
  clearCallStoreForAccountChange: async () => undefined,
}));
// expo-notifications and expo-crypto ship ESM and cannot load under Node; the
// teardown imports these modules statically.
jest.mock("@/features/settings/services/lapseWarnings", () => ({
  cancelLapseWarnings: async () => undefined,
}));
jest.mock("@/shared/persistentCache", () => ({
  __esModule: true,
  default: { clearAll: async () => undefined },
}));
jest.mock("@/shared/avatarCache", () => ({ clearAllCachedAvatars: async () => undefined }));
jest.mock("@/infrastructure/sync/connection", () => ({
  getConnectionLayer: () => ({ logout: async () => undefined }),
}));
jest.mock("@/infrastructure/auth", () => ({
  getJwtSessionManager: () => ({ requestRefresh: async () => undefined }),
}));
jest.mock("@/data/crypto/keys/KeyStore", () => ({
  keyStore: { clearPersisted: async () => undefined, clearMemory: () => undefined },
}));
jest.mock("@/presentation/hooks/useMessages", () => ({ clearMessageCaches: () => undefined }));
jest.mock("@/presentation/hooks/useConversation", () => ({
  clearConversationHeaderCache: () => undefined,
}));
jest.mock("@/features/settings/services/vanishUserService", () => ({
  vanishUserAccount: async () => undefined,
}));
jest.mock("@/shared/purgeLedger", () => ({
  PENDING_PURGE_KEY: "@anchat:pending-purge:v1",
  armPendingPurge: async () => undefined,
}));
jest.mock("@/features/settings/services/walletArtifacts", () => ({
  purgeWalletArtifactsDurable: async () => undefined,
}));
jest.mock("@/core/use-cases/settings", () => ({
  vanishAccount: async () => ({ idempotencyKey: "k1" }),
}));
jest.mock("@/data/crypto/v2/selfAccountIdentity", () => ({
  getSelfAccountPublicKey: async () => "pk",
  signOwnRenewal: async () => undefined,
}));
jest.mock("@/core/use-cases/deviceIdentity/reviewOwnRoster", () => ({
  reviewOwnRoster: async () => ({ verdict: { kind: "current" } }),
}));
jest.mock("@/core/use-cases/deviceIdentity/ownRosterChange", () => ({
  loadThisDeviceCosigner: async () => ({
    secretKey: new Uint8Array(1),
    credential: {
      suite: 1,
      ed25519Pub: new Uint8Array(32),
      x25519Pub: new Uint8Array(32),
      mlkemPub: new Uint8Array(1184),
    },
  }),
}));
jest.mock("@/data/crypto/v2/secretStore", () => ({ getWrapKey: async () => "wrap" }));
// The server never confirms the vanish.
jest.mock("@/features/settings/services/vanishConfirm", () => ({
  ...jest.requireActual("@/features/settings/services/vanishConfirm"),
  confirmVanishLanded: async () => "unconfirmed",
}));
jest.mock("@/features/settings/services/forgetSelfRevoke", () => ({
  revokeThisDeviceBeforeForget: async () => undefined,
}));
jest.mock("@/calling/managers/CallSignaling", () => ({
  CallSignaling: class {},
  sendBestEffort: (_s: string, p?: Promise<void>) => p?.catch(() => undefined),
}));
jest.mock("@/calling/audio/CallAudioController", () => ({ CallAudioController: class {} }));
jest.mock("@/calling/services/CallHistoryService", () => ({ deriveStatus: () => "COMPLETED" }));
jest.mock("@/infrastructure/turn", () => ({ TurnUnavailableError: class extends Error {} }));
jest.mock("@/calling/native/CallKeepService", () => {
  const noop = () => undefined;
  const keep = new Proxy({}, { get: () => noop });
  return { getCallKeepService: () => keep };
});
jest.mock("expo-audio", () => ({}));
jest.mock("expo-image-picker", () => ({}));
jest.mock("@/auth/getAuthToken", () => ({ getAuthToken: async () => null }));
jest.mock("react-native-webrtc", () => ({
  MediaStream: class {},
  RTCPeerConnection: class {},
  RTCSessionDescription: class {},
  RTCIceCandidate: class {},
  mediaDevices: { getUserMedia: jest.fn() },
}));

import { authStore } from "@/state/stores/authStore";
import { getCallManager, peekCallManager, resetCallManager } from "@/calling/managers/CallManager";
import {
  eraseVanishedAccountHere,
  vanishAccountEverywhere,
} from "@/features/settings/services/accountTeardown";
import { CallDirection, CallState, CallType } from "@/calling/types/CallTypes";

function seatLiveCall() {
  const manager = getCallManager({
    userId: "u1",
    turnService: () => ({}) as never,
    rpc: () => ({ invoke: async () => ({}) }) as never,
    spaces: () => ({ rpc: { invoke: async () => ({}) } }) as never,
    hasInfra: () => true,
  } as never);
  (manager as unknown as { signaling: unknown }).signaling = {
    hasCallContext: () => true,
    sendEnd: async () => undefined,
    sendParticipantLeave: async () => undefined,
    clearPeer: () => undefined,
    cleanup: () => undefined,
  };
  const call = manager.createCallObject({
    callId: "c1",
    conversationId: "dm-1",
    callType: CallType.VIDEO,
    direction: CallDirection.OUTGOING,
    callerId: "u1",
    calleeId: "bob",
    isGroupCall: false,
  });
  call.state = CallState.CONNECTED;
  call.connectedAt = Date.now();
  manager.setCurrentCall(call);
  const ended = jest.fn();
  manager.on("call:ended", ended);
  return { manager, ended };
}

beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});

beforeEach(() => {
  mockCanSign = false;
  authStore.setState({
    status: "authenticated",
    userId: "u1",
    rootId: "r1",
    walletAddress: null,
    chainType: null,
  });
});

afterEach(() => {
  resetCallManager();
});

describe("a vanish that cannot be sent", () => {
  it("leaves the live call and the manager untouched", async () => {
    const { manager, ended } = seatLiveCall();
    mockCanSign = false;

    // The device has no identity to sign with: the vanish is refused. A
    // pending vanish retried on every reconnect comes through here too.
    await expect(
      vanishAccountEverywhere({ userId: "u1", silent: true, lockWallet: () => undefined }),
    ).rejects.toThrow();

    // MUTATION: the call end before signing — every retry, and a refused
    // vanish, hung up the owner's call.
    expect(ended).not.toHaveBeenCalled();
    expect(manager.getCurrentCall()).not.toBeNull();
    expect(peekCallManager()).toBe(manager);
  });
});

describe("a vanish that is queued but not confirmed", () => {
  it("ends the call but leaves the manager able to take calls", async () => {
    const { manager, ended } = seatLiveCall();
    mockCanSign = true;

    await expect(
      vanishAccountEverywhere({ userId: "u1", silent: true, lockWallet: () => undefined }),
    ).rejects.toThrow("didn't confirm");

    // MUTATION: resetting the manager in the vanish's early end — an
    // unconfirmed vanish left the app unable to take a call until restart.
    expect(ended).toHaveBeenCalledTimes(1);
    expect(manager.getCurrentCall()).toBeNull();
    expect(peekCallManager()).toBe(manager);
  });
});

describe("the erase that commits", () => {
  it("resets the manager, as the floor under the vanish", async () => {
    const { ended } = seatLiveCall();

    await eraseVanishedAccountHere({
      userId: "u1",
      rootId: "r1",
      silent: true,
      lockWallet: () => undefined,
    });

    // MUTATION: the erase ending the call but keeping the manager.
    expect(ended).toHaveBeenCalledTimes(1);
    expect(peekCallManager()).toBeNull();
  });
});
