/**
 * The informational notices behind the plus button.
 *
 * `noticesOf` derives them from the subscription (nothing is stored), keyed by
 * the INSTANCE of the fact; the badge is the notices whose key the seen set does
 * not hold. Grace, lifetime and no subscription give none.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { noticesAction } from "@/features/notices/noticesEntry";
import {
  noticesOf,
  noticesSeenIsCurrent,
  subscriptionEndingKey,
  unreadCountOf,
} from "@/features/notices/notices";
import type { Subscription, SubscriptionState, Tier } from "@/features/subscription/types";
import { subscriptionLine } from "../helpers/subscriptionLine";

const EXPIRES = "2026-11-08T00:00:00.000Z";

function sub(over: Partial<Subscription> = {}): Subscription {
  return subscriptionLine({
    source: "CRYPTO",
    starts_at: "2026-10-08T00:00:00.000Z",
    expires_at: EXPIRES,
    access_until: "2026-11-15T00:00:00.000Z",
    created_at: "2026-10-08T00:00:00.000Z",
    updated_at: "2026-10-08T00:00:00.000Z",
    ...over,
  });
}

/** Two days after the fixture's starts_at: past the first-day quiet. */
const SECOND_DAY = Date.parse("2026-10-10T00:00:00.000Z");

function derive(
  subscription: Subscription | null,
  state: SubscriptionState,
  days: number | null,
  tier: Tier = "PREMIUM",
) {
  return noticesOf({ subscription, state, daysUntilExpiry: days, tier, nowMs: SECOND_DAY });
}

describe("noticesOf", () => {
  it("says nothing about the end on the subscription's first day", () => {
    const started = Date.parse("2026-10-08T00:00:00.000Z");
    const at = (ms: number) =>
      noticesOf({
        subscription: sub(),
        state: "ACTIVE",
        daysUntilExpiry: 6,
        tier: "PREMIUM",
        nowMs: ms,
      });
    // MUTATION: the quiet dropped, or measured from the wrong end.
    expect(at(started + 60_000)).toEqual([]);
    expect(at(started + 24 * 60 * 60 * 1000 - 1)).toEqual([]);
    expect(at(started + 24 * 60 * 60 * 1000)).toHaveLength(1);
  });

  it("an unreadable starts_at is refused by name, never read as old", () => {
    expect(() =>
      noticesOf({
        subscription: sub({ starts_at: "not a date" }),
        state: "ACTIVE",
        daysUntilExpiry: 5,
        tier: "PREMIUM",
        nowMs: SECOND_DAY,
      }),
    ).toThrow("no readable starts_at");
  });

  it("a paid subscription 1-7 days from its end gives 'Subscription ends soon' with Renew", () => {
    const [n] = derive(sub(), "ACTIVE", 5);
    expect(n).toMatchObject({
      source: "derived",
      kind: "subscription_ending",
      title: "Subscription ends soon",
      body: "5 days remaining.",
      action: { label: "Renew", prompt: "Renew now.", tier: "PREMIUM" },
    });
  });

  it("one day left is singular", () => {
    expect(derive(sub(), "ACTIVE", 1)[0].body).toBe("1 day remaining.");
  });

  it("a trial gives a 'trial ends soon' notice offering the tier, of either tier", () => {
    const [premium] = derive(sub({ source: "TRIAL" }), "ACTIVE", 3, "PREMIUM");
    expect(premium).toMatchObject({
      kind: "trial_ending",
      title: "Premium trial ends soon",
      action: { label: "Get Premium", tier: "PREMIUM" },
    });
    const [vip] = derive(sub({ source: "TRIAL", tier: "VIP" }), "ACTIVE", 3, "VIP");
    expect(vip).toMatchObject({
      title: "VIP trial ends soon",
      action: { label: "Get VIP", tier: "VIP" },
    });
  });

  it("an admin grant is offered the tier, not a renewal", () => {
    const [n] = derive(sub({ source: "ADMIN" }), "ACTIVE", 2);
    expect(n).toMatchObject({ title: "Premium ends soon", action: { label: "Get Premium" } });
  });

  it("gives none outside the window: far from the end, on the last day, expired", () => {
    expect(derive(sub(), "ACTIVE", 8)).toEqual([]);
    expect(derive(sub(), "ACTIVE", 0)).toEqual([]);
    expect(derive(sub(), "EXPIRED", -20)).toEqual([]);
  });

  it("GRACE gives no notice: it needs action and keeps its banner", () => {
    expect(derive(sub(), "GRACE", -2)).toEqual([]);
  });

  it("gives none without a subscription, or for a lifetime row", () => {
    expect(derive(null, "EXPIRED", null, "FREE")).toEqual([]);
    expect(derive(sub({ expires_at: null }), "ACTIVE", null)).toEqual([]);
    // A row with no end has no key to name, whatever days a caller computed.
    expect(derive(sub({ expires_at: null }), "ACTIVE", 5)).toEqual([]);
  });

  it("the key names the row and its expiry, so a renewal is a NEW notice", () => {
    const before = derive(sub(), "ACTIVE", 5)[0].key;
    expect(before).toBe(subscriptionEndingKey("sub-1", EXPIRES));
    // The same row renewed: a later expiry.
    const renewed = derive(sub({ expires_at: "2026-12-08T00:00:00.000Z" }), "ACTIVE", 5)[0].key;
    // A new trial after an old one: another row.
    const newTrial = derive(sub({ subscription_id: "sub-2" }), "ACTIVE", 5)[0].key;
    expect(new Set([before, renewed, newTrial]).size).toBe(3);
  });

  it("is stable: the same fact gives the same key as the days tick down", () => {
    expect(derive(sub(), "ACTIVE", 6)[0].key).toBe(derive(sub(), "ACTIVE", 2)[0].key);
  });
});

describe("the badge", () => {
  const notices = derive(sub(), "ACTIVE", 5);
  const [{ key }] = notices;

  it("counts the notices whose key is not in the seen set", () => {
    expect(unreadCountOf(notices, new Set())).toBe(1);
    expect(unreadCountOf(notices, new Set([key]))).toBe(0);
  });

  it("a seen renewal-less notice stays listed but unbadged", () => {
    expect(notices).toHaveLength(1);
    expect(unreadCountOf(notices, new Set([key]))).toBe(0);
  });

  it("the key of a previous renewal does not hide the new one", () => {
    const old = subscriptionEndingKey("sub-1", "2026-10-08T00:00:00.000Z");
    expect(unreadCountOf(notices, new Set([old]))).toBe(1);
  });

  it("nothing listed, nothing unread", () => {
    expect(unreadCountOf([], new Set(["sub_ending:x:y"]))).toBe(0);
  });

  it("the seen set is current when every listed notice is in it", () => {
    expect(noticesSeenIsCurrent(notices, new Set([key]))).toBe(true);
    expect(noticesSeenIsCurrent(notices, new Set())).toBe(false);
    // A mark beyond the list (another device's, a notice deleted here) needs no write.
    expect(noticesSeenIsCurrent(notices, new Set([key, "stale"]))).toBe(true);
    expect(noticesSeenIsCurrent([], new Set())).toBe(true);
  });
});

describe("the plus menu entry", () => {
  it("is the Notices entry, wearing the unread count", () => {
    const open = jest.fn();
    const action = noticesAction(3, open);
    expect(action).toMatchObject({ id: "notices", label: "Notices", badge: 3 });
    action.onPress();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("is offered on Chats only, opening /notices", () => {
    const layout = readFileSync(join(__dirname, "../../src/app/(tabs)/_layout.tsx"), "utf8");
    expect(
      layout.match(/noticesAction\(noticesUnread, \(\) => router\.push\("\/notices"\)\)/g),
    ).toHaveLength(1);
    const chats = layout.slice(layout.indexOf("chats: ["), layout.indexOf("friends: ["));
    expect(chats).toContain("noticesAction(");
  });

  it("sits directly under Search, above New Folder", () => {
    const layout = readFileSync(join(__dirname, "../../src/app/(tabs)/_layout.tsx"), "utf8");
    const chats = layout.slice(layout.indexOf("chats: ["), layout.indexOf("friends: ["));
    const order = [...chats.matchAll(/id: "([a-z-]+)"|(noticesAction)\(/g)].map(
      m => m[1] ?? "notices",
    );
    expect(order).toEqual(["search", "notices", "create-folder", "create-group", "public-groups"]);
  });
});
