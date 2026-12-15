/**
 * A premium lifetime by NFT showed in the profile, and cleared the chat
 * list's expiry banner, only after a new login.
 *
 * The tier reaches the screen in three steps, and each held the old answer:
 *
 *   1. `nft.reconcile` writes `users.preferences.nft_collection_type`; the sync
 *      apply handler commits it and emits `users_changed`.
 *   2. `useSubscription` hears that and reads the tier again. The read went
 *      through the plain READ connection, which can still answer from before the
 *      commit — the notification arrives while the reader is stale and
 *      nothing asks again. And a hook that mounted before the infra was built
 *      never registered its listeners at all.
 *   3. The answer named the account's TRIAL row as its subscription, though the
 *      NFT's tier does not end, so the expiry banner went on counting the trial
 *      down.
 *
 * The service is the real `subscriptionService`; the hook is the real
 * `useSubscription`, rendered with its effects (react-dom/client over a stub
 * container, as in presence-lock-provider.test.ts). The database is a fake with
 * the one property that matters here: two views of the same data, the plain
 * reader trailing the write connection until it is told to catch up.
 */
import * as React from "react";
import { setLocalFirstInfra } from "@/infrastructure/infraSingleton";

jest.mock("@/infrastructure/CompositionRoot", () =>
  jest.requireActual("@/infrastructure/infraSingleton"),
);
// The account the device is signed in as. A spec of the unknown-tier state needs
// an account the service's warm tier cache has not seen, hence a variable.
const mockSelf = { id: "me" };
jest.mock("@/state/stores/authStore", () => ({
  authStore: { getState: () => ({ userId: mockSelf.id }) },
}));
jest.mock("@/features/subscription/scheduling/expiryReminders", () => ({
  cancelLocalExpiryReminders: async () => undefined,
}));

import { subscriptionService } from "@/features/subscription/services/SubscriptionService";
import {
  useSubscription,
  type UseSubscriptionReturn,
} from "@/features/subscription/hooks/useSubscription";
import { daysUntilExpiry, getSubscriptionState } from "@/features/subscription/tier";
import { subscriptionLine } from "../helpers/subscriptionLine";

const { createRoot } = jest.requireActual("react-dom/client") as {
  createRoot(container: unknown): { render(el: React.ReactElement): void; unmount(): void };
};
const act = (React as unknown as { act(fn: () => Promise<void>): Promise<void> }).act;

interface Data {
  preferences: string | null;
  subscriptions: Array<Record<string, unknown>>;
}

const DAY_MS = 86_400_000;
const trialRow = (daysLeft: number) => {
  const ends = new Date(Date.now() + daysLeft * DAY_MS).toISOString();
  return subscriptionLine({
    subscription_id: "sub-trial",
    source: "TRIAL",
    expires_at: ends,
    access_until: ends,
  }) as unknown as Record<string, unknown>;
};
// A PREMIUM grant proved a moment ago: it counts 8 days from its proof (NFT_VERIFIED_FOR_MS).
const NFT_PREMIUM = JSON.stringify({ nft_collection_type: "700", nft_verified_at: Date.now() });

/**
 * The account's database as the tier read sees it. `committed` is the write
 * connection; `reader` is what the plain read connection still holds, until
 * `catchUp()`. `holdPlainReads` parks every plain read so a spec can settle it
 * after a newer answer.
 */
function fakeInfra(initial: Data) {
  let committed: Data = structuredClone(initial);
  let reader: Data = structuredClone(initial);
  const listeners = new Map<string, Set<(p?: unknown) => void>>();
  const parked: Array<() => void> = [];
  let holdPlainReads = false;
  const calls = { plain: 0, fresh: 0 };

  const answer = (view: Data, sql: string): unknown[] => {
    if (sql.includes("FROM users")) {
      return [{ user_id: mockSelf.id, preferences: view.preferences }];
    }
    if (sql.includes("FROM subscriptions")) return structuredClone(view.subscriptions);
    // No test tier (the development tier switch's, devnet only).
    if (sql.includes("FROM tier_overrides")) return [];
    throw new Error(`unexpected query: ${sql}`);
  };

  return {
    infra: {
      db: {
        getAll: async (sql: string) => {
          calls.plain++;
          const snapshot = answer(reader, sql);
          if (holdPlainReads) await new Promise<void>(resolve => parked.push(resolve));
          return snapshot;
        },
        getAllFresh: async (sql: string) => {
          calls.fresh++;
          return answer(committed, sql);
        },
      },
      rpc: { getConnectionState: () => "connected", onStateChange: () => () => undefined },
      emitter: {
        on: (topic: string, cb: (p?: unknown) => void) => {
          const set = listeners.get(topic) ?? new Set();
          set.add(cb);
          listeners.set(topic, set);
          return () => set.delete(cb);
        },
      },
      selfUserId: () => mockSelf.id,
      isThisDeviceMember: () => true,
    },
    /** The write connection commits; the plain reader has not seen it yet. */
    commit: (next: Partial<Data>) => {
      committed = { ...committed, ...structuredClone(next) };
    },
    catchUp: () => {
      reader = structuredClone(committed);
    },
    emit: (topic: string, payload?: unknown) => {
      for (const cb of [...(listeners.get(topic) ?? [])]) cb(payload);
    },
    listenerCount: (topic: string) => listeners.get(topic)?.size ?? 0,
    holdPlain: (hold: boolean) => {
      holdPlainReads = hold;
    },
    releasePlain: () => parked.splice(0).forEach(resolve => resolve()),
    calls,
  };
}

describe("the tier read after a write", () => {
  it("a fresh resolve sees the NFT the read connection has not caught up to", async () => {
    const db = fakeInfra({ preferences: null, subscriptions: [] });
    setLocalFirstInfra(db.infra as never);
    db.commit({ preferences: NFT_PREMIUM });

    // MUTATION: `fresh` ignored (always the plain read) — resolves FREE here.
    const fresh = await subscriptionService.resolveTier("me", { fresh: true });
    expect(fresh.tier).toBe("PREMIUM");
    expect(db.calls.fresh).toBeGreaterThan(0);

    // The default stays on the plain connection: a first load, a list render and
    // a gate check are not read-after-write, and must not queue on the write path.
    const plainBefore = db.calls.plain;
    const plain = await subscriptionService.resolveTier("me");
    expect(plain.tier).toBe("FREE");
    expect(db.calls.plain).toBeGreaterThan(plainBefore);
    setLocalFirstInfra(null);
  });

  it("with an NFT the trial still on file is not the plan, so no expiry is counted", async () => {
    const db = fakeInfra({ preferences: null, subscriptions: [trialRow(3)] });
    setLocalFirstInfra(db.infra as never);

    // Before the NFT: the trial is the plan and the banner has a count to show.
    const trial = await subscriptionService.resolveTier("me");
    expect(trial.subscription?.source).toBe("TRIAL");
    expect(getSubscriptionState(trial.subscription)).toBe("ACTIVE");
    expect(daysUntilExpiry(trial.subscription)).toBe(3);

    db.commit({ preferences: NFT_PREMIUM });
    const lifetime = await subscriptionService.resolveTier("me", { fresh: true });
    expect(lifetime.tier).toBe("PREMIUM");
    // MUTATION: the shadowed row returned as before — the banner counts 3 days.
    expect(lifetime.subscription).toBeNull();
    expect(daysUntilExpiry(lifetime.subscription)).toBeNull();
    expect(getSubscriptionState(lifetime.subscription)).not.toBe("ACTIVE");
    setLocalFirstInfra(null);
  });
});

describe("useSubscription follows the tier into the local database", () => {
  let root: { render(el: React.ReactElement): void; unmount(): void };
  let seen: UseSubscriptionReturn;

  function Probe(): null {
    seen = useSubscription(mockSelf.id);
    return null;
  }

  function fakeContainer(): unknown {
    const doc: Record<string, unknown> = {
      nodeType: 9,
      activeElement: null,
      body: null,
      addEventListener() {},
      removeEventListener() {},
    };
    doc.ownerDocument = doc;
    return {
      nodeType: 1,
      nodeName: "DIV",
      tagName: "DIV",
      namespaceURI: "http://www.w3.org/1999/xhtml",
      childNodes: [],
      ownerDocument: doc,
      addEventListener() {},
      removeEventListener() {},
    };
  }

  async function settle(): Promise<void> {
    await act(async () => {
      for (let i = 0; i < 40; i++) await Promise.resolve();
    });
  }

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
    setLocalFirstInfra(null);
    mockSelf.id = "me";
    root = createRoot(fakeContainer());
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    setLocalFirstInfra(null);
  });

  const mount = async () => {
    await act(async () => {
      root.render(React.createElement(Probe));
    });
    await settle();
  };

  it("the NFT lands while the screen is open: the plan and the banner follow at once", async () => {
    const db = fakeInfra({ preferences: null, subscriptions: [trialRow(3)] });
    setLocalFirstInfra(db.infra as never);
    await mount();
    expect(seen.subscription?.source).toBe("TRIAL");
    expect(seen.daysUntilExpiry).toBe(3);

    // The apply handler commits the profile update; the read connection trails.
    db.commit({ preferences: NFT_PREMIUM });
    await act(async () => {
      db.emit("users_changed", { userId: mockSelf.id });
    });
    await settle();

    // MUTATION: the event-driven reload on the plain connection — all three
    // stay as they were, which is the screen the owner saw.
    expect(seen.tier).toBe("PREMIUM");
    expect(seen.subscription).toBeNull();
    expect(seen.daysUntilExpiry).toBeNull();
    expect(seen.state).not.toBe("ACTIVE");
  });

  it("the same for a subscription row that lands (subscription_changed)", async () => {
    const db = fakeInfra({ preferences: null, subscriptions: [] });
    setLocalFirstInfra(db.infra as never);
    await mount();
    expect(seen.tier).toBe("FREE");

    db.commit({ subscriptions: [trialRow(30)] });
    await act(async () => {
      db.emit("subscription_changed", { userId: mockSelf.id });
    });
    await settle();
    expect(seen.tier).toBe("PREMIUM");
  });

  it("a hook mounted before the infra exists wakes when it arrives, and then listens", async () => {
    // An account the warm tier cache has never resolved.
    mockSelf.id = "late-account";
    const db = fakeInfra({ preferences: null, subscriptions: [] });
    await mount();
    // Nothing to read from yet: the tier is unknown, not Free.
    expect(seen.tierKnown).toBe(false);

    await act(async () => {
      setLocalFirstInfra(db.infra as never);
    });
    await settle();
    // MUTATION: the infra read once in the effect (try/catch, return) — never
    // known, and no listener is ever registered.
    expect(seen.tierKnown).toBe(true);
    expect(db.listenerCount("users_changed")).toBe(1);
    expect(db.listenerCount("subscription_changed")).toBe(1);

    db.commit({ preferences: NFT_PREMIUM });
    await act(async () => {
      db.emit("users_changed", { userId: mockSelf.id });
    });
    await settle();
    expect(seen.tier).toBe("PREMIUM");
  });

  it("an older read that settles late does not put the old tier back", async () => {
    const db = fakeInfra({ preferences: null, subscriptions: [] });
    setLocalFirstInfra(db.infra as never);
    // The first load is parked inside the plain read, holding the old answer.
    db.holdPlain(true);
    await mount();

    db.commit({ preferences: NFT_PREMIUM });
    await act(async () => {
      db.emit("users_changed", { userId: mockSelf.id });
    });
    await settle();
    expect(seen.tier).toBe("PREMIUM");

    // The parked first load now answers, from before the NFT.
    db.holdPlain(false);
    await act(async () => {
      db.releasePlain();
    });
    await settle();
    // MUTATION: every answer applied as it settles — the old FREE overwrites it.
    expect(seen.tier).toBe("PREMIUM");
  });

  it("events about another user leave the hook alone", async () => {
    const db = fakeInfra({ preferences: null, subscriptions: [] });
    setLocalFirstInfra(db.infra as never);
    await mount();
    const freshBefore = db.calls.fresh;
    await act(async () => {
      db.emit("users_changed", { userId: "someone-else" });
    });
    await settle();
    expect(db.calls.fresh).toBe(freshBefore);
  });
});
