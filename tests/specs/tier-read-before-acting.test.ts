/**
 * Another account's tier asked before this device acts for its account is no answer, and is
 * asked again the moment the device starts to act.
 *
 * After a cold start every chat row asked its contact's tier before the session was bound:
 * the read answered "not yet", the service turned that into a stated FREE (returned and kept
 * as the warm seed), and nothing asked again until some later sync touched a user row. Every
 * tier badge of the chats list was missing at once. Now an unanswered read is unknown — never
 * FREE, never kept — and the stack announces `DEVICE_ACTING`, on which every reader asks again.
 *
 * The service is the real `subscriptionService`; the hooks are rendered with their effects
 * (react-dom/client over a stub container, as in user-tier-changed.test.ts).
 */
import * as React from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setLocalFirstInfra } from "@/infrastructure/infraSingleton";

jest.mock("@/infrastructure/CompositionRoot", () =>
  jest.requireActual("@/infrastructure/infraSingleton"),
);
// The auth store names ANOTHER account: the own account is the stack's, never the store's.
jest.mock("@/state/stores/authStore", () => ({
  authStore: { getState: () => ({ userId: "someone-else" }) },
}));
jest.mock("@/infrastructure/delivery/planeOf", () => ({
  ...jest.requireActual("@/infrastructure/delivery/planeOf"),
  readRelationOf: jest.fn(async () => "account"),
}));

import { subscriptionService } from "@/features/subscription/services/SubscriptionService";
import { useSubscription } from "@/features/subscription/hooks/useSubscription";
import { useTierBadgeColors } from "@/features/subscription/hooks/useTierBadgeColors";
import { DEVICE_ACTING } from "@/infrastructure/sync/deviceMembership";
import { readRelationOf } from "@/infrastructure/delivery/planeOf";
import { useGroupManagementGate } from "@/features/subscription/hooks/useGroupManagementGate";
import { useWalletShareFriends } from "@/features/wallet/hooks/useWalletShareFriends";
import {
  ADMIN_NEEDS_PAID_HINT,
  ADMIN_OPEN,
  publicAdminButtonState,
} from "@/features/profile/memberAdminGate";

const ROOT = join(__dirname, "..", "..");
const { createRoot } = jest.requireActual("react-dom/client") as {
  createRoot(container: unknown): { render(el: React.ReactElement): void; unmount(): void };
};
const act = (React as unknown as { act(fn: () => Promise<void>): Promise<void> }).act;

type Listener = (payload?: unknown) => void;

/** An infra whose `user.tiers` is scripted, whose standing can change, with its emitter. */
function fakeInfra(
  answers: Array<Record<string, string> | Error>,
  opts: {
    acting?: boolean;
    noRow?: string[];
    friends?: string[];
    wired?: boolean;
    friendsHeld?: Promise<void>;
  } = {},
) {
  const asked: string[][] = [];
  const friendLoads: number[] = [];
  const listeners = new Map<string, Set<Listener>>();
  const standing = { acting: opts.acting ?? false };
  const connection = { state: "connected", handlers: new Set<(s: string) => void>() };
  // The own account has its local row (FREE, no line); peers have one too, but `noRow`.
  const read = async (sql: string, args: string[]) => {
    if (/JOIN conversation_participants cp1/.test(sql)) {
      friendLoads.push(1);
      if (opts.friendsHeld) await opts.friendsHeld;
      return (opts.friends ?? []).map(user_id => ({ user_id, display_name: user_id }));
    }
    if (/FROM users/.test(sql) && !(opts.noRow ?? []).includes(args[0])) {
      return [{ user_id: args[0], preferences: null }];
    }
    return [];
  };
  const infra = {
    db: { getAll: read, getAllFresh: read },
    rpc: {
      getConnectionState: () => connection.state,
      onStateChange: (h: (s: string) => void) => {
        connection.handlers.add(h);
        return () => connection.handlers.delete(h);
      },
      invoke: async (op: string, payload: { user_ids: string[] }) => {
        expect(op).toBe("user.tiers");
        asked.push(payload.user_ids);
        const next = answers.shift();
        if (next instanceof Error) throw next;
        return { tiers: next ?? {} };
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
    selfUserId: () => "me",
    isThisDeviceMember: () => standing.acting,
    whenRelationsWired: async () => opts.wired ?? true,
    relations: { relationOf: async () => "account", profiles: { read: async () => null } },
  };
  setLocalFirstInfra(infra as never);
  return {
    asked,
    friendLoads,
    standing,
    /** The connection drops and comes back. */
    reconnect: () => {
      for (const h of [...connection.handlers]) h("disconnected");
      connection.state = "connected";
      for (const h of [...connection.handlers]) h("connected");
    },
    emit: (topic: string, payload?: unknown) => {
      for (const cb of [...(listeners.get(topic) ?? [])]) cb(payload);
    },
    listenerCount: (topic: string) => listeners.get(topic)?.size ?? 0,
  };
}

const users = (...ids: string[]) => ids.map(user_id => ({ user_id }));
let n = 0;
/** A fresh id per case: the service is one instance, and its caches outlive a case. */
const peer = () => `peer-${++n}`;

afterEach(() => setLocalFirstInfra(null));

describe("the service, before the device acts", () => {
  it("answers nothing for another account, asks no one, and keeps nothing", async () => {
    const id = peer();
    const net = fakeInfra([{ [id]: "VIP" }]);
    expect((await subscriptionService.resolveTiersForUsers(users(id))).has(id)).toBe(false);
    expect(net.asked).toEqual([]);
    // Once it acts the server is asked at once.
    // MUTATION: "not yet" cached as unknown — the answer is hidden for 30 s after admission.
    net.standing.acting = true;
    expect((await subscriptionService.resolveTiersForUsers(users(id))).get(id)).toBe("VIP");
  });

  it("resolveTier: unknown, not FREE, and no warm seed written", async () => {
    const id = peer();
    fakeInfra([]);
    const r = await subscriptionService.resolveTier(id);
    // MUTATION: unknown returned as a stated FREE.
    expect(r).toEqual({ tier: "FREE", known: false, notYet: true, subscription: null });
    // MUTATION: the placeholder written to the warm cache — the next mount starts as a known FREE.
    expect(subscriptionService.peekTier(id)).toBeUndefined();
  });

  it("acting: a FREE the server states is known and kept; an id it leaves out stays unknown", async () => {
    const stated = peer();
    const omitted = peer();
    fakeInfra([{ [stated]: "FREE" }, {}], { acting: true });
    // MUTATION: a stated FREE taken for unknown.
    expect(await subscriptionService.resolveTier(stated)).toMatchObject({
      tier: "FREE",
      known: true,
    });
    expect(subscriptionService.peekTier(stated)).toBe("FREE");
    expect(await subscriptionService.resolveTier(omitted)).toMatchObject({ known: false });
    expect(subscriptionService.peekTier(omitted)).toBeUndefined();
  });

  it("a peer this device holds no row of is unknown, not FREE", async () => {
    const id = peer();
    fakeInfra([], { acting: true, noRow: [id] });
    expect(await subscriptionService.resolveTier(id)).toEqual({
      tier: "FREE",
      known: false,
      notYet: false,
      subscription: null,
    });
  });

  it("acting, the server leaves out an account it stated before: the last word is dropped", async () => {
    const id = peer();
    fakeInfra([{ [id]: "VIP" }, {}], { acting: true });
    expect((await subscriptionService.resolveTier(id)).tier).toBe("VIP");
    subscriptionService["rpcTierCache"].delete(id);
    // MUTATION: the last word kept for every unknown — a lapsed contact keeps the seal.
    expect(await subscriptionService.resolveTier(id)).toMatchObject({
      known: false,
      notYet: false,
    });
    expect(subscriptionService.peekTier(id)).toBeUndefined();
  });

  it("forgetting failed reads lets the next ask reach the server at once", async () => {
    const id = peer();
    const net = fakeInfra([new Error("refused"), { [id]: "VIP" }], { acting: true });
    expect(await subscriptionService.resolveTier(id)).toMatchObject({ known: false, notYet: true });
    // Inside the failure's window: answered from it, nobody asked.
    await subscriptionService.resolveTier(id);
    expect(net.asked).toHaveLength(1);
    // MUTATION: `forgetFailedReads` keeps the failures — the re-ask is answered from one.
    subscriptionService.forgetFailedReads();
    expect((await subscriptionService.resolveTier(id)).tier).toBe("VIP");
    expect(net.asked).toHaveLength(2);
  });

  it("acting, a read that fails says nothing new: the last tier stands, in a row and in a list", async () => {
    const id = peer();
    fakeInfra([{ [id]: "VIP" }, new Error("network down")], { acting: true });
    expect((await subscriptionService.resolveTier(id)).tier).toBe("VIP");
    subscriptionService["rpcTierCache"].delete(id);
    // MUTATION: a failed read taken as the server leaving the account out — the seal goes.
    expect(await subscriptionService.resolveTier(id)).toMatchObject({ known: false, notYet: true });
    expect(subscriptionService.peekTier(id)).toBe("VIP");
    // A list asked in the same failure window keeps it too.
    // MUTATION: the list leaves unanswered ids out — the calls list drops a seal the row keeps.
    expect((await subscriptionService.resolveTiersForUsers(users(id))).get(id)).toBe("VIP");
  });

  it("a contact never asked (the relations ended before they were wired) keeps its last tier", async () => {
    const id = peer();
    fakeInfra([{ [id]: "PREMIUM" }], { acting: true });
    expect((await subscriptionService.resolveTier(id)).tier).toBe("PREMIUM");
    subscriptionService["rpcTierCache"].delete(id);
    // The next read finds it a contact, with the relations ended before they were wired.
    fakeInfra([], { acting: true, wired: false });
    (readRelationOf as jest.Mock).mockResolvedValueOnce("delivery");
    // MUTATION: a never-asked contact treated as answered — its seal is dropped.
    expect(await subscriptionService.resolveTier(id)).toMatchObject({ known: false, notYet: true });
    expect(subscriptionService.peekTier(id)).toBe("PREMIUM");
  });

  it("the strict read takes the own account from the stack: the account plane, never a door", async () => {
    const net = fakeInfra([{ me: "PREMIUM" }], { acting: true });
    (readRelationOf as jest.Mock).mockClear();
    // MUTATION: self from the auth store — the own account is asked through a relation.
    expect(await subscriptionService.resolveTierStrict("me")).toBe("PREMIUM");
    expect(net.asked).toEqual([["me"]]);
    expect(readRelationOf).not.toHaveBeenCalled();
  });

  it("the own account is the stack's, whatever the auth store says: read locally, nobody asked", async () => {
    const net = fakeInfra([], { acting: true });
    (readRelationOf as jest.Mock).mockClear();
    // MUTATION: self taken from the auth store — the own account is asked about as a stranger.
    expect(await subscriptionService.resolveTier("me")).toMatchObject({
      tier: "FREE",
      known: true,
    });
    expect((await subscriptionService.resolveTiersForUsers(users("me"))).get("me")).toBe("FREE");
    expect(net.asked).toEqual([]);
    expect(readRelationOf).not.toHaveBeenCalled();
  });
});

describe("the readers ask again when the device starts to act", () => {
  let root: { render(el: React.ReactElement): void; unmount(): void };
  let sub: ReturnType<typeof useSubscription>;
  let colours: Map<string, string | null>;
  function SubProbe({ id }: { id: string }): null {
    sub = useSubscription(id);
    return null;
  }
  function BadgeProbe({ ids }: { ids: string[] }): null {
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

  /** The stack's announcement: the device acts now. */
  async function admit(net: ReturnType<typeof fakeInfra>) {
    net.standing.acting = true;
    await act(async () => net.emit(DEVICE_ACTING));
    await settle();
  }

  it("a chat row mounted before: unknown and not loading, then the stated tier, asked once", async () => {
    const id = peer();
    const net = fakeInfra([{ [id]: "PREMIUM" }]);
    await act(async () => root.render(React.createElement(SubProbe, { id })));
    await settle();
    expect(sub.tierKnown).toBe(false);
    expect(sub.loading).toBe(false);
    expect(net.asked).toEqual([]);

    // MUTATION: the event not heard — the badge stays hidden until some later sync.
    await admit(net);
    expect(sub.tier).toBe("PREMIUM");
    expect(sub.tierKnown).toBe(true);
    expect(net.asked).toEqual([[id]]);
  });

  it("a second row mounted after the first was answered 'not yet' starts unknown, not as a FREE", async () => {
    const id = peer();
    fakeInfra([]);
    await act(async () => root.render(React.createElement(SubProbe, { id })));
    await settle();
    await act(async () => root.unmount());
    root = createRoot(fakeContainer());
    await act(async () => root.render(React.createElement(SubProbe, { id })));
    // MUTATION: the placeholder kept as the warm seed — the new row starts as a known FREE.
    expect(sub.tierKnown).toBe(false);
  });

  it("a stated tier survives a read that cannot be made, and goes when the server announces a change", async () => {
    const id = peer();
    const net = fakeInfra([{ [id]: "VIP" }], { acting: true });
    await act(async () => root.render(React.createElement(SubProbe, { id })));
    await settle();
    expect(sub.tier).toBe("VIP");

    // The device stops acting (a re-bind), and a user row lands: the read cannot be made.
    net.standing.acting = false;
    subscriptionService["rpcTierCache"].delete(id);
    await act(async () => net.emit("users_changed", { userId: id }));
    await settle();
    // MUTATION: the placeholder applied as an answer — a paid contact loses the badge.
    expect(sub.tier).toBe("VIP");
    expect(sub.tierKnown).toBe(true);

    // The server announced the tier moved: the old word is dropped, and nothing replaces it yet.
    subscriptionService.forgetTier(id);
    await act(async () => net.emit("users_changed", { userId: id }));
    await settle();
    expect(sub.tierKnown).toBe(false);
  });

  it("a read that failed offline is asked again when the connection comes back", async () => {
    const id = peer();
    const net = fakeInfra([{ [id]: "VIP" }, new Error("offline"), { [id]: "FREE" }], {
      acting: true,
    });
    await act(async () => root.render(React.createElement(SubProbe, { id })));
    await settle();
    expect(sub.tier).toBe("VIP");
    // A user row lands while offline: the read fails, the seal stays.
    subscriptionService["rpcTierCache"].delete(id);
    await act(async () => net.emit("users_changed", { userId: id }));
    await settle();
    expect(sub.tier).toBe("VIP");
    expect(net.asked).toHaveLength(2);
    // The connection comes back: asked again at once, though the failure's window is not out.
    // MUTATION: the reconnect not heard, or the failure kept for its window — not asked again.
    await act(async () => net.reconnect());
    await settle();
    expect(net.asked).toHaveLength(3);
    expect(sub.tier).toBe("FREE");
    expect(sub.tierKnown).toBe(true);
  });

  it("the wallet's share list ends its loading when the account leaves mid-load", async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    let share!: ReturnType<typeof useWalletShareFriends>;
    function ShareProbe({ who }: { who: string | null }): null {
      share = useWalletShareFriends(who);
      return null;
    }
    fakeInfra([], { friends: [peer()], friendsHeld: held });
    await act(async () => root.render(React.createElement(ShareProbe, { who: "me" })));
    expect(share.loading).toBe(true);
    await act(async () => root.render(React.createElement(ShareProbe, { who: null })));
    release();
    await settle();
    // MUTATION: the sign-out branch leaves loading to the older load, which no longer ends it.
    expect(share.loading).toBe(false);
  });

  it("a list of badges mounted before: no colour, then the colour once the device acts", async () => {
    const id = peer();
    const net = fakeInfra([{ [id]: "VIP" }]);
    await act(async () => root.render(React.createElement(BadgeProbe, { ids: [id] })));
    await settle();
    expect(colours.get(id) ?? null).toBeNull();
    // MUTATION: the refresh tick does not hear the event.
    await admit(net);
    expect(colours.get(id)).not.toBeNull();
  });

  it("the group management gate ends loading for the own account, acting or not", async () => {
    let gate!: ReturnType<typeof useGroupManagementGate>;
    function GateProbe(): null {
      gate = useGroupManagementGate({ conversation_id: "g1", is_public: 0 } as never, "me");
      return null;
    }
    fakeInfra([]);
    await act(async () => root.render(React.createElement(GateProbe)));
    await settle();
    // MUTATION: loading held while the own tier is unknown — the own account is always stated,
    // so an offline cold start would lock nothing; a never-ending loading would show here.
    expect(gate.loading).toBe(false);
  });

  it("the wallet's share list asks only the tiers again, quietly, when the device acts", async () => {
    const friend = peer();
    let share!: ReturnType<typeof useWalletShareFriends>;
    const loadingSeen: boolean[] = [];
    function ShareProbe(): null {
      share = useWalletShareFriends("me");
      loadingSeen.push(share.loading);
      return null;
    }
    const net = fakeInfra([{ [friend]: "VIP" }], { friends: [friend] });
    await act(async () => root.render(React.createElement(ShareProbe)));
    await settle();
    expect(net.friendLoads).toHaveLength(1);
    expect(share.hasFriends).toBe(true);
    const seenBefore = loadingSeen.length;

    await admit(net);
    // MUTATION: asked only on focus and pull — the friend's tier is never asked again.
    expect(net.asked).toEqual([[friend]]);
    // MUTATION: the whole refresh on the tick — the rows reloaded and "loading" shown again.
    expect(net.friendLoads).toHaveLength(1);
    expect(loadingSeen.slice(seenBefore).every(l => l === false)).toBe(true);
  });

  it("stops listening when it unmounts", async () => {
    const id = peer();
    const net = fakeInfra([]);
    await act(async () => root.render(React.createElement(SubProbe, { id })));
    await settle();
    expect(net.listenerCount(DEVICE_ACTING)).toBe(1);
    await act(async () => root.unmount());
    expect(net.listenerCount(DEVICE_ACTING)).toBe(0);
    root = createRoot(fakeContainer());
  });
});

describe("the stack announces it", () => {
  const src = (rel: string) => readFileSync(join(ROOT, "src", rel), "utf8");

  it("from the admission (member AND bound), dropping failed reads first, and stops at teardown", () => {
    const root = src("infrastructure/CompositionRoot.ts");
    // MUTATION: emitted from the binding alone — bound is not a member.
    // MUTATION: failed reads kept — the re-ask after a rebind is answered from the failure.
    expect(root).toMatch(
      /const unwireActingNews = membership\.onAdmitted\(\(\) => \{\s+subscriptionService\.forgetFailedReads\(\);\s+emitter\.emit\(DEVICE_ACTING\);/,
    );
    expect(root).toContain("actingNews: unwireActingNews,");
  });

  it("the Make Admin button is decided on a stated tier only", () => {
    const paid = (t: string) => t !== "FREE";
    // Unknown (the FREE placeholder): open, never "needs a paid plan".
    // MUTATION: decided once loading ends — a paid member shown as needing a plan.
    expect(publicAdminButtonState("FREE", false, paid)).toEqual(ADMIN_OPEN);
    // A stated FREE is refused, a stated paid tier is open.
    expect(publicAdminButtonState("FREE", true, paid)).toEqual({
      blocked: true,
      hint: ADMIN_NEEDS_PAID_HINT,
    });
    expect(publicAdminButtonState("VIP", true, paid)).toEqual(ADMIN_OPEN);
    expect(src("features/profile/hooks/useMemberAdminGate.ts")).toContain(
      "return publicAdminButtonState(tier, tierKnown, canBeGroupAdmin);",
    );
  });
});
