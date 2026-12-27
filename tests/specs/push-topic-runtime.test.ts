/**
 * The keeper's real parts (`pushTopicRuntime.ts`):
 *   - An iPhone without notification permission still registers its topics: PushKit rings
 *     never depend on the alert permission, and iOS hands out the APNs token without it;
 *   - The one topic call that carries a session — the cap MINT — presents the RENEWING
 *     credential (`gatewayCredential`), never the in-memory token a background wake finds expired;
 *     a registration carries the cap and nothing else (push-relayed-no-bearer);
 *   - The accounts on the phone are the device account registry's user ids, and "could not
 *     tell" (a record without its user id, a registry never written) is null, never none.
 */
const mockPlatform = { OS: "ios" };
jest.mock("react-native", () => ({
  Platform: {
    get OS() {
      return mockPlatform.OS;
    },
  },
}));
jest.mock("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
  getItemAsync: async () => null,
  setItemAsync: async () => undefined,
}));
jest.mock("anchat-notify", () => ({
  writePushTags: async () => undefined,
  logTagOf: () => "#nokey",
}));
const mockAlert = { registration: null as null | { provider: string; token: string } };
jest.mock("@/channels/push", () => ({
  pushChannel: {
    provider: "apns",
    resolveRegistration: async () => mockAlert.registration,
  },
}));
const mockVoip = { token: null as string | null };
jest.mock("@/calling/native/CallKeepService", () => ({
  __esModule: true,
  default: { getInstance: () => ({ getVoIPToken: () => mockVoip.token }) },
}));
const mockApns = { asked: 0, token: "apns-unprompted" as string | null };
jest.mock("@/services/PushNotificationService", () => ({
  PushNotificationService: {
    getApnsTokenWithoutAlertPermission: async () => {
      mockApns.asked += 1;
      return mockApns.token;
    },
  },
}));
const mockLayer = { renewed: 0 };
jest.mock("@/infrastructure/sync/connection/ConnectionLayer", () => ({
  getConnectionLayer: () => ({
    getCurrentGateway: () => "https://gw.example",
    getJwt: () => "stale-jwt",
    gatewayCredential: async () => {
      mockLayer.renewed += 1;
      return "renewed-jwt";
    },
  }),
}));
const mockFetches: Array<{ url: string; init: { headers: Record<string, string>; body: string } }> =
  [];
jest.mock("@/infrastructure/sdk/noStoreFetch", () => ({
  noStoreFetch: async (url: string, init: { headers: Record<string, string>; body: string }) => {
    mockFetches.push({ url, init });
    return {
      status: 200,
      json: async () => ({
        namespace: "ns",
        caps: [{ id: "ab".repeat(16), token: "cap-x", expires_at: 2_000_000_000 }],
      }),
    };
  },
}));
const mockRegistry = { accounts: null as null | Array<{ userId?: string }> };
jest.mock("@/data/crypto/mnemonic/SeedStorage", () => ({
  SeedStorage: { readDeviceAccountsIfWritten: async () => mockRegistry.accounts },
}));

import { pushTokensOfPhone, topicCapsWire } from "@/infrastructure/notify/pushTopicRuntime";
import { mintTopicCaps, registerRelayedTopic } from "@/infrastructure/notify/topicCaps";

beforeEach(() => {
  mockPlatform.OS = "ios";
  mockAlert.registration = null;
  mockVoip.token = null;
  mockApns.asked = 0;
  mockApns.token = "apns-unprompted";
  mockFetches.length = 0;
  mockLayer.renewed = 0;
});

describe("an iPhone's rings do not depend on the alert permission", () => {
  it("no permission, a PushKit token: the topics are registered with the unprompted APNs token", async () => {
    mockVoip.token = "voip-1";
    // MUTATION: no alert registration read as no tokens — no VoIP topic, the phone never rings.
    expect(await pushTokensOfPhone("acct-a")).toEqual({
      provider: "apns",
      token: "apns-unprompted",
      voipToken: "voip-1",
    });
  });

  it("with the permission, the channel's registration and the PushKit token", async () => {
    mockAlert.registration = { provider: "apns", token: "apns-1" };
    mockVoip.token = "voip-1";
    expect(await pushTokensOfPhone("acct-a")).toEqual({
      provider: "apns",
      token: "apns-1",
      voipToken: "voip-1",
    });
    expect(mockApns.asked).toBe(0);
  });

  it("neither a permission nor a PushKit token yet: nothing to register yet", async () => {
    expect(await pushTokensOfPhone("acct-a")).toBeNull();
    expect(mockApns.asked).toBe(0);
  });
});

describe("the mint presents the renewing credential; a registration presents none", () => {
  it("mints under `gatewayCredential`, never the in-memory token", async () => {
    const caps = await mintTopicCaps(topicCapsWire, 8, 604_800);
    // MUTATION: `getJwt()` — a background wake's mint goes out expired.
    expect(mockLayer.renewed).toBe(1);
    expect(mockFetches[0].url).toBe("https://gw.example/v1/push/topic-caps");
    expect(mockFetches[0].init.headers.Authorization).toBe("Bearer renewed-jwt");
    expect(JSON.parse(mockFetches[0].init.body)).toEqual({ count: 8, ttl_seconds: 604_800 });
    expect(caps).toEqual([{ id: "ab".repeat(16), token: "cap-x", expiresAtMs: 2_000_000_000_000 }]);
  });

  it("registers at the relayed route with the cap alone: no session is asked for", async () => {
    await registerRelayedTopic(topicCapsWire, "cap-x", "ab".repeat(32), "apns", "apns-1", true);
    // MUTATION: the session renewed and sent beside the cap — 400 TOPIC_CAP_NOT_ALONE.
    expect(mockLayer.renewed).toBe(0);
    expect(mockFetches[0].url).toBe("https://gw.example/v1/push/topics/relayed");
    expect(mockFetches[0].init.headers).toEqual({
      "Content-Type": "application/json",
      "X-Orama-Topic-Cap": "cap-x",
    });
    expect(JSON.parse(mockFetches[0].init.body)).toEqual({
      topic_secret: "ab".repeat(32),
      provider: "apns",
      token: "apns-1",
      shared_token: true,
    });
  });
});

describe("the accounts on the phone are the registry's", () => {
  it("the registry's user ids; null when they cannot be told", async () => {
    const { pushTopicKeeper } = await import("@/infrastructure/notify/pushTopicRuntime");
    const deps = (pushTopicKeeper() as unknown as { deps: { accountsOnPhone(): Promise<unknown> } })
      .deps;
    mockRegistry.accounts = [{ userId: "acct-a" }, { userId: "acct-b" }];
    expect(await deps.accountsOnPhone()).toEqual(["acct-a", "acct-b"]);
    // MUTATION: a record without its user id skipped — its account's row dropped.
    mockRegistry.accounts = [{ userId: "acct-a" }, {}];
    expect(await deps.accountsOnPhone()).toBeNull();
    mockRegistry.accounts = null;
    expect(await deps.accountsOnPhone()).toBeNull();
  });
});
