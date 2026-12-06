/**
 * The server announces a change of an account's tier
 * (`user.tier_changed`), and a list that stays mounted draws the new badge.
 *
 * The Pixel switched its tier; on the iPhone the friends,
 * calls and profile screens (mounted after the change) showed it, the chats list
 * (mounted all along) kept the old badge until the app restarted. The tier of
 * another account is the server's word, cached five minutes; a row asks once and
 * again only on `users_changed` for that user, and nothing told the device the
 * tier had moved. Now the server tells it, and these hold the chain on the
 * device: the event is applied, the cached answer is dropped, the readers ask
 * again.
 *
 * The service is the real `subscriptionService`; the hooks are rendered with
 * their effects (react-dom/client over a stub container, as in
 * premium-tier-refresh.test.ts).
 */
import * as React from "react";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { setLocalFirstInfra } from "@/infrastructure/infraSingleton";

jest.mock("@/infrastructure/CompositionRoot", () =>
  jest.requireActual("@/infrastructure/infraSingleton"),
);
jest.mock("@/state/stores/authStore", () => ({
  authStore: { getState: () => ({ userId: "me" }) },
}));
// The tier service asks the relation from the device's own rows (`readRelationOf`), not from the relations runtime: everyone here shares a group and is
// no contact, so every tier is `user.tiers`'.
jest.mock("@/infrastructure/delivery/planeOf", () => ({
  ...jest.requireActual("@/infrastructure/delivery/planeOf"),
  readRelationOf: async () => "account",
}));

import { subscriptionService } from "@/features/subscription/services/SubscriptionService";
import { useTierBadgeColors } from "@/features/subscription/hooks/useTierBadgeColors";
import {
  applyUserTierChanged,
  registerAccountApplyHandlers,
} from "@/infrastructure/sync/applyHandlers/account";
import { isLiveEvent } from "@/infrastructure/sync/SyncEngine";
import { makeEvent, makeTx } from "../helpers/applyHarness";

/** Nobody here is a contact: every tier is `user.tiers`'. */
const ACCOUNT_PLANE_ONLY = {
  relationOf: async () => "account",
  profiles: {
    read: async () => {
      throw new Error("no contact here");
    },
  },
};

const ROOT = join(__dirname, "..", "..");
const { createRoot } = jest.requireActual("react-dom/client") as {
  createRoot(container: unknown): { render(el: React.ReactElement): void; unmount(): void };
};
const act = (React as unknown as { act(fn: () => Promise<void>): Promise<void> }).act;

type Listener = (payload?: unknown) => void;

/** An infra whose `user.tiers` is scripted, with the emitter the hooks listen on. */
function fakeInfra(answers: Array<Record<string, string> | Promise<Record<string, string>>>) {
  const asked: string[][] = [];
  const listeners = new Map<string, Set<Listener>>();
  const infra = {
    db: { getAll: async () => [] },
    rpc: {
      invoke: async (op: string, payload: { user_ids: string[] }) => {
        expect(op).toBe("user.tiers");
        asked.push(payload.user_ids);
        const next = answers.shift();
        return { tiers: (await next) ?? {} };
      },
    },
    emitter: {
      on: (topic: string, cb: Listener) => {
        const set = listeners.get(topic) ?? new Set<Listener>();
        set.add(cb);
        listeners.set(topic, set);
        return () => set.delete(cb);
      },
    },
    isThisDeviceMember: () => true,
    relations: ACCOUNT_PLANE_ONLY,
  };
  setLocalFirstInfra(infra as never);
  return {
    asked,
    emit: (topic: string, payload?: unknown) => {
      for (const cb of [...(listeners.get(topic) ?? [])]) cb(payload);
    },
    listenerCount: (topic: string) => listeners.get(topic)?.size ?? 0,
  };
}

const users = (...ids: string[]) => ids.map(user_id => ({ user_id }));

afterEach(() => setLocalFirstInfra(null));

describe("forgetTier", () => {
  it("makes the next resolve ask the server again, though the answer was cached for five minutes", async () => {
    const net = fakeInfra([{ pal: "FREE" }, { pal: "VIP" }]);
    expect((await subscriptionService.resolveTiersForUsers(users("pal"))).get("pal")).toBe("FREE");
    // Inside the cache window: not asked again.
    await subscriptionService.resolveTiersForUsers(users("pal"));
    expect(net.asked).toHaveLength(1);

    subscriptionService.forgetTier("pal");
    // MUTATION: forgetting only the warm seed (tierCache) leaves the 5-minute
    // answer in place, and the list draws FREE until it lapses.
    expect((await subscriptionService.resolveTiersForUsers(users("pal"))).get("pal")).toBe("VIP");
    expect(net.asked).toHaveLength(2);
    expect(subscriptionService.peekTier("pal")).toBe("VIP");
  });

  it("drops the warm seed, so a screen opened next paints nothing rather than the old tier", async () => {
    fakeInfra([{ seed: "PREMIUM" }]);
    await subscriptionService.resolveTiersForUsers(users("seed"));
    expect(subscriptionService.peekTier("seed")).toBe("PREMIUM");
    subscriptionService.forgetTier("seed");
    // MUTATION: only the rpc cache dropped — useSubscription seeds from this.
    expect(subscriptionService.peekTier("seed")).toBeUndefined();
  });

  it("does not keep an answer asked before the announcement and settled after it", async () => {
    let settle!: (v: Record<string, string>) => void;
    const slow = new Promise<Record<string, string>>(resolve => (settle = resolve));
    const net = fakeInfra([slow, { late: "VIP" }]);
    const inFlight = subscriptionService.resolveTiersForUsers(users("late"));
    await Promise.resolve();
    subscriptionService.forgetTier("late");
    settle({ late: "FREE" });
    // The asker is shown what the server said when it was asked...
    expect((await inFlight).get("late")).toBe("FREE");
    // ...but it is not remembered: the next resolve asks again and gets the new tier.
    // MUTATION: caching the late answer puts the pre-change tier back for five minutes.
    expect((await subscriptionService.resolveTiersForUsers(users("late"))).get("late")).toBe("VIP");
    expect(net.asked).toHaveLength(2);
  });
});

describe("the apply handler", () => {
  const deps = (self: string | null) => ({
    forgetTier: jest.fn(),
    selfUserId: () => self,
  });

  it("forgets the account's tier and wakes its readers after the commit", async () => {
    const d = deps("me");
    const tx = makeTx();
    await applyUserTierChanged(d as never)(
      { user_id: "pal" },
      tx,
      makeEvent({ type: "user.tier_changed" }),
    );
    // MUTATION: no forget (the readers re-ask and are answered from the cache), or
    // no emit (nothing re-asks).
    expect(d.forgetTier).toHaveBeenCalledWith("pal");
    expect(tx.emitted).toEqual([{ topic: "users_changed", payload: { userId: "pal" } }]);
    expect(tx.executed).toEqual([]);
  });

  it("also wakes the own-tier readers when the account is this one (a row that expired has no other event)", async () => {
    const d = deps("me");
    const tx = makeTx();
    await applyUserTierChanged(d as never)({ user_id: "me" }, tx, makeEvent());
    expect(tx.emitted).toEqual([
      { topic: "users_changed", payload: { userId: "me" } },
      { topic: "subscription_changed", payload: { userId: "me" } },
    ]);
  });

  it("refuses an event that names no account, loudly", async () => {
    await expect(
      applyUserTierChanged(deps("me") as never)({}, makeTx(), makeEvent()),
    ).rejects.toThrow("user.tier_changed: no user_id");
  });

  it("is registered for the event the server writes, and is never applied from a live frame", () => {
    const types: string[] = [];
    registerAccountApplyHandlers(
      { registerHandler: (type: string) => void types.push(type) } as never,
      deps("me") as never,
    );
    expect(types).toContain("user.tier_changed");
    // The server's constant and the client's key are one string.
    const go = readFileSync(join(ROOT, "serverless", "oramahost", "tierchanged.go"), "utf8");
    expect(/TierChangedEvent = "([^"]+)"/.exec(go)?.[1]).toBe("user.tier_changed");
    // A live frame cannot say who wrote it: the event is read from the
    // log, where only the server writes. MUTATION: adding it to LIVE_EVENTS lets
    // any signed-in user make a device drop a tier cache on demand.
    expect(isLiveEvent("user.tier_changed", "user/me/feed", { user_id: "pal" })).toBe(false);
  });
});

describe("a list that stays mounted follows the announcement", () => {
  let root: { render(el: React.ReactElement): void; unmount(): void };
  let colours: Map<string, string | null>;

  function Probe({ ids }: { ids: string[] }): null {
    colours = useTierBadgeColors(ids);
    return null;
  }
  const fakeContainer = (): unknown => {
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
  };
  const settle = () =>
    act(async () => {
      for (let i = 0; i < 40; i++) await Promise.resolve();
    });

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
    setLocalFirstInfra(null);
    root = createRoot(fakeContainer());
  });
  afterEach(async () => {
    await act(async () => root.unmount());
  });

  /** What the engine does with the event: apply it, then flush the emits after the commit. */
  async function announce(net: ReturnType<typeof fakeInfra>, userId: string) {
    const tx = makeTx();
    await applyUserTierChanged({
      forgetTier: (id: string) => subscriptionService.forgetTier(id),
      selfUserId: () => "me",
    } as never)({ user_id: userId }, tx, makeEvent());
    await act(async () => {
      for (const e of tx.emitted) net.emit(e.topic, e.payload);
    });
    await settle();
  }

  it("redraws the badge when the server says the tier moved, with the same ids", async () => {
    const net = fakeInfra([{ moved: "FREE" }, { moved: "VIP" }]);
    await act(async () => root.render(React.createElement(Probe, { ids: ["moved"] })));
    await settle();
    expect(colours.get("moved")).toBeNull();

    await announce(net, "moved");
    // MUTATION: the hook keyed on the id set alone — the colour stays as first drawn.
    expect(colours.get("moved")).not.toBeNull();
    expect(net.asked).toHaveLength(2);
  });

  it("leaves the list alone when another account's tier moved", async () => {
    const net = fakeInfra([{ still: "FREE" }]);
    await act(async () => root.render(React.createElement(Probe, { ids: ["still"] })));
    await settle();
    await announce(net, "stranger");
    expect(net.asked).toHaveLength(1);
  });

  it("stops listening when it unmounts", async () => {
    const net = fakeInfra([{ gone: "FREE" }]);
    await act(async () => root.render(React.createElement(Probe, { ids: ["gone"] })));
    await settle();
    expect(net.listenerCount("users_changed")).toBe(1);
    await act(async () => root.unmount());
    expect(net.listenerCount("users_changed")).toBe(0);
    root = createRoot(fakeContainer());
  });
});

// Every reader that lists several accounts and asks `resolveTiersForUsers` asks
// once per set of ids; one that does not name the refresh tick keeps its first
// answer for as long as it stays mounted (the bug). A new reader that fits
// nowhere in this list is a new place for it.
describe("every reader of other accounts' tiers hears the announcement", () => {
  /** Readers that ask again by another route, with the route. */
  const OTHER_ROUTE: Record<string, string> = {
    // Reloaded on focus and by pull, with the send list it sits beside.
    "src/features/wallet/hooks/useWalletShareFriends.ts": "refresh() on focus and pull",
    // The hook itself, and the service.
    "src/features/subscription/hooks/useTierBadgeColors.ts": "uses the tick (checked below)",
    "src/features/subscription/services/SubscriptionService.ts": "the service",
  };

  function sourceFiles(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) sourceFiles(path, out);
      else if (/\.tsx?$/.test(name)) out.push(path);
    }
    return out;
  }

  it("names the tick, or the other route it asks again by", () => {
    const readers = sourceFiles(join(ROOT, "src"))
      .filter(f => /\.resolveTiersForUsers\(|\buseTierBadgeColors\(/.test(readFileSync(f, "utf8")))
      .map(f => f.slice(ROOT.length + 1));
    expect(readers.length).toBeGreaterThanOrEqual(8);
    const lacking = readers.filter(f => {
      if (OTHER_ROUTE[f]) return false;
      const src = readFileSync(join(ROOT, f), "utf8");
      // Using the tier-badge hook is hearing it (the hook names the tick).
      return !/useTierRefreshTick\(|useTierBadgeColors\(/.test(src);
    });
    // MUTATION: a reader that asks once per mounted set, naming no tick.
    expect(lacking).toEqual([]);
    expect(
      readFileSync(join(ROOT, "src/features/subscription/hooks/useTierBadgeColors.ts"), "utf8"),
    ).toMatch(/useTierRefreshTick\(/);
  });
});
