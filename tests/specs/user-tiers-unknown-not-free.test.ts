/**
 * `user.tiers` answers only for the accounts the caller is related to,
 * and the ids it leaves out are UNKNOWN on the client — never FREE.
 *
 * The real `subscriptionService`, with an infra whose `user.tiers` is scripted.
 */
import { setLocalFirstInfra } from "@/infrastructure/infraSingleton";

jest.mock("@/infrastructure/CompositionRoot", () =>
  jest.requireActual("@/infrastructure/infraSingleton"),
);
jest.mock("@/infrastructure/delivery/planeOf", () => ({ readRelationOf: async () => "account" }));
jest.mock("@/state/stores/authStore", () => ({
  authStore: { getState: () => ({ userId: "me" }) },
}));

import { subscriptionService } from "@/features/subscription/services/SubscriptionService";

/** Nobody here is a contact: every tier is `user.tiers`'. */
const ACCOUNT_PLANE_ONLY = {
  relationOf: async () => "account",
  profiles: {
    read: async () => {
      throw new Error("no contact here");
    },
  },
};

interface Answer {
  tiers?: Record<string, string>;
  dropped?: number;
}

function infraAnswering(answers: Array<Answer | Error>) {
  const asked: string[][] = [];
  const infra = {
    db: {
      // The local read: nothing known locally.
      getAll: async () => [],
    },
    rpc: {
      invoke: async (op: string, payload: { user_ids: string[] }) => {
        expect(op).toBe("user.tiers");
        asked.push(payload.user_ids);
        const next = answers.shift();
        if (next instanceof Error) throw next;
        return next ?? {};
      },
    },
    selfUserId: () => "me",
    isThisDeviceMember: () => true,
    relations: ACCOUNT_PLANE_ONLY,
  };
  setLocalFirstInfra(infra as never);
  return asked;
}

/** What the service remembers of the server's answer for an id (private on purpose). */
const remembered = (id: string) =>
  (
    subscriptionService as unknown as {
      rpcTierCache: Map<string, { tier: string | null; expiresAt: number }>;
    }
  ).rpcTierCache.get(id);

const users = (...ids: string[]) => ids.map(user_id => ({ user_id }));

describe("an id the server leaves out is unknown, not FREE", () => {
  it("shows the tier of a related contact and leaves a stranger's out of the answer", async () => {
    infraAnswering([{ tiers: { friend: "PREMIUM" }, dropped: 1 }]);
    const tiers = await subscriptionService.resolveTiersForUsers(users("friend", "stranger-1"));
    expect(tiers.get("friend")).toBe("PREMIUM");
    // A stranger the server left out is ABSENT from the answer (the peers'
    // local rows are not consulted, so there is no local baseline of FREE to
    // fall back to); the service did not turn the server's silence into FREE.
    // MUTATION: `result.set(id, tiers.get(id) ?? "FREE")` puts it in the map as FREE.
    expect(tiers.has("stranger-1")).toBe(false);
    // MUTATION: `tiers[id] ?? "FREE"` (the old line) remembers the server as having said FREE.
    expect(remembered("stranger-1")?.tier).toBeNull();
    expect(remembered("friend")?.tier).toBe("PREMIUM");
  });

  it("does not remember an omission as the server saying FREE, so a contact accepted later is asked again soon", async () => {
    const asked = infraAnswering([{ tiers: {}, dropped: 1 }, { tiers: {} }]);
    await subscriptionService.resolveTiersForUsers(users("stranger-2"));
    // Inside the window it is not asked again (a list re-render must not re-ask)...
    await subscriptionService.resolveTiersForUsers(users("stranger-2"));
    expect(asked).toHaveLength(1);
    // ...and the entry is "unknown", for the short window only: a contact accepted a
    // minute later must not wait the five minutes a real answer is kept.
    const entry = remembered("stranger-2")!;
    expect(entry.tier).toBeNull();
    // MUTATION: keeping the omission for the 5-minute answer window delays a new contact's badge that long.
    expect(entry.expiresAt - Date.now()).toBeLessThanOrEqual(30_000);
  });

  it("a failed call is unknown too: nothing is remembered as FREE, and the strict read stays null", async () => {
    infraAnswering([new Error("offline"), new Error("offline")]);
    await subscriptionService.resolveTiersForUsers(users("friend-3"));
    expect(remembered("friend-3")?.tier).toBeNull();
    expect(await subscriptionService.resolveTierStrict("me")).toBeNull();
  });
});

describe("a peer's tier is the server's word, never a field of their profile row", () => {
  it("does not read a peer's local `preferences`: an NFT tier written there is not a tier", async () => {
    // The peer's local row carries a (forged or stale) NFT collection. Nothing may read it.
    const reads: string[] = [];
    const infra = {
      db: {
        getAll: async (sql: string) => {
          reads.push(sql);
          return [];
        },
      },
      rpc: { invoke: async () => ({ tiers: {} }) },
      selfUserId: () => "me",
      isThisDeviceMember: () => true,
      relations: ACCOUNT_PLANE_ONLY,
    };
    setLocalFirstInfra(infra as never);
    const tiers = await subscriptionService.resolveTiersForUsers([{ user_id: "peer-nft" }]);
    // MUTATION: restoring getUserTier(row.preferences) for peers puts "VIP" here, self-asserted.
    expect(tiers.has("peer-nft")).toBe(false);
    expect(reads.filter(sql => /preferences/.test(sql))).toEqual([]);
  });

  it("the caller's own tier is resolved locally, and a peer's from the server in the same call", async () => {
    // The caller's own data: its row and its synced subscription (a PREMIUM, lifetime).
    const asked: string[][] = [];
    const reads: Array<Array<Record<string, unknown>>> = [
      [{ user_id: "me", preferences: null }],
      [{ user_id: "me", tier: "PREMIUM", source: "PAID", expires_at: null }],
    ];
    setLocalFirstInfra({
      db: { getAll: async () => reads.shift() ?? [] },
      rpc: {
        invoke: async (_op: string, payload: { user_ids: string[] }) => {
          asked.push(payload.user_ids);
          return { tiers: { "friend-4": "VIP" } };
        },
      },
      selfUserId: () => "me",
      isThisDeviceMember: () => true,
      relations: ACCOUNT_PLANE_ONLY,
    } as never);
    const tiers = await subscriptionService.resolveTiersForUsers(users("me", "friend-4"));
    // MUTATION: `result.set(selfId, "FREE")` (the caller read as FREE) fails here.
    expect(tiers.get("me")).toBe("PREMIUM");
    expect(tiers.get("friend-4")).toBe("VIP");
    // The server was asked about the friend only: it is the authority for others, not for the caller itself.
    expect(asked).toEqual([["friend-4"]]);
  });
});
