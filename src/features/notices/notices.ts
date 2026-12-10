/**
 * Notices: the informational messages behind the plus button.
 *
 * A notice is something the user should know and need not act on this minute (a
 * trial or subscription ending soon). What needs action now (the grace banner,
 * the call quota, requests, device and session banners) keeps its place on the
 * screen. Notices are DERIVED from local state, never stored: `noticesOf` is a
 * pure function of the subscription, so the list can never disagree with the
 * fact it states, and a fact that stops holding drops its notice by itself.
 *
 * `Notice` is a union discriminated by `source` so the readers (the badge, the
 * page) need not learn where a notice came from: "derived" (above) and "system",
 * AnChat's own notices to this account (`systemNoticesOf` in
 * ./systemNotices), which ARE stored, because they come from the server.
 */

import { isInformationalExpiryWindow } from "@/features/subscription/expiryWindow";
import type { Subscription, SubscriptionState, Tier } from "@/features/subscription/types";
import { plansHref } from "@/features/plans/plansRoute";

type PurchaseTier = "PREMIUM" | "VIP";

/** A button that opens the in-app Plans screen on `tier`. */
export interface PlansNoticeAction {
  kind: "plans";
  label: string;
  /** The sentence that invites the tap ("" for none: a system notice's body says it). */
  prompt: string;
  tier: PurchaseTier;
}

/**
 * A button that opens a public group in the app by its slug: the `/g/<slug>`
 * route a group link opens (its preview to join, or the chat for a member).
 * Only AnChat's own notices carry one (`group:<slug> <label>`, systemNotices.ts),
 * and the label is the notice's, drawn as plain text.
 */
export interface GroupNoticeAction {
  kind: "group";
  slug: string;
  label: string;
}

/**
 * A new build announced by AnChat (`update:<build>`, systemNotices.ts): the
 * card draws the build's OWN way to update (updateOffer.ts), never an address
 * from the notice, and only while the installed build is older than `build`.
 */
export interface UpdateNoticeAction {
  kind: "update";
  /** The build the notice announces: a positive integer. */
  build: number;
}

/** A button that opens a place IN the app. */
export type InAppNoticeAction = PlansNoticeAction | GroupNoticeAction;

/**
 * What the notice's button does: a place IN the app, or the update this build
 * itself knows where to get. Never a link the notice carries.
 */
export type NoticeAction = InAppNoticeAction | UpdateNoticeAction;

/** The public group's in-app route: the one a group link opens (src/app/g/[slug].tsx). */
export function publicGroupHref(slug: string): `/g/${string}` {
  return `/g/${encodeURIComponent(slug)}`;
}

/** The in-app route a notice's button opens. */
export function noticeActionHref(
  action: InAppNoticeAction,
): ReturnType<typeof plansHref> | ReturnType<typeof publicGroupHref> {
  return action.kind === "plans" ? plansHref(action.tier) : publicGroupHref(action.slug);
}

type NoticeKind = "trial_ending" | "subscription_ending" | "system";

/**
 * The kinds that ALSO show as a closable banner on Chats: the trial notices and AnChat's own notices, "From AnChat", as the requests row
 * does. Every notice is in the Notices list; a paid subscription's notice and whatever
 * comes later are listed there only, until the owner names them.
 */
const BANNER_KINDS: ReadonlySet<NoticeKind> = new Set<NoticeKind>(["trial_ending", "system"]);

interface DerivedNotice {
  source: "derived";
  /** Names the INSTANCE of the fact, so a renewal or a new trial is a new notice. */
  key: string;
  kind: Exclude<NoticeKind, "system">;
  /** ms: when the notice stops holding (the subscription's expiry): its seen mark's `until`. */
  endsAt: number;
  title: string;
  body: string;
  action?: NoticeAction;
}

/**
 * AnChat's own notice to this account: from the admin-only path on
 * the server, never from another account. The page marks it "From AnChat".
 */
export interface SystemNotice {
  source: "system";
  /** `system:<notice_id>`: the seen set's key. */
  key: string;
  kind: "system";
  /** ms: the notice's `expires_at`: its seen mark's `until`. */
  endsAt: number;
  title: string;
  body: string;
  action?: NoticeAction;
  publishedAt: number;
}

export type Notice = DerivedNotice | SystemNotice;

interface NoticesInput {
  subscription: Subscription | null;
  state: SubscriptionState;
  daysUntilExpiry: number | null;
  tier: Tier;
  /** The moment the notices are read for: the first-day rule below is judged at it. */
  nowMs: number;
}

/**
 * A subscription says nothing about its end on its first day: a 7-day trial sits inside the 7-day "ends soon" window from the moment
 * it starts, and a notice that its trial ends soon, shown as it begins, reads as
 * a mistake. Paid rows run a month or more, so for them this changes nothing.
 */
export const ENDING_NOTICE_QUIET_MS = 24 * 60 * 60 * 1000;

/** The key of a "subscription ends soon" notice: the row AND its expiry, so a renewal is new. */
export function subscriptionEndingKey(subscriptionId: string, expiresAt: string): string {
  return `sub_ending:${subscriptionId}:${expiresAt}`;
}

/**
 * The notices that hold now. Grace is not here: an expired subscription needs
 * action, so its banner stays on Chats. Lifetime rows and NFT tiers (no row, or
 * no `expires_at`) end never, and have none.
 */
export function noticesOf(input: NoticesInput): Notice[] {
  const { subscription, state, daysUntilExpiry, tier, nowMs } = input;
  if (!subscription || !subscription.expires_at) return [];
  // A store line that renews by itself does not end: nothing to act on (the
  // server's own reminders skip it too).
  if (subscription.auto_renew === 1) return [];
  if (!isInformationalExpiryWindow(state, daysUntilExpiry) || daysUntilExpiry === null) return [];
  const startedMs = Date.parse(subscription.starts_at);
  if (!Number.isFinite(startedMs)) {
    throw new Error(
      `[notices] subscription ${subscription.subscription_id} has no readable starts_at`,
    );
  }
  if (nowMs - startedMs < ENDING_NOTICE_QUIET_MS) return [];
  const endsAt = Date.parse(subscription.expires_at);
  if (!Number.isFinite(endsAt)) {
    throw new Error(
      `[notices] subscription ${subscription.subscription_id} has no readable expires_at`,
    );
  }

  const tierName = tier === "VIP" ? "VIP" : "Premium";
  const isTrial = subscription.source === "TRIAL";
  // Only a paid line is renewed (crypto, or a store line whose renewal is off);
  // a trial, a gift or an ADMIN grant (the development tier switch) is offered
  // the tier instead.
  const isPaid =
    subscription.source === "CRYPTO" ||
    subscription.source === "APPLE" ||
    subscription.source === "GOOGLE";
  const purchaseTier: PurchaseTier = tier === "VIP" ? "VIP" : "PREMIUM";
  const days = `${daysUntilExpiry} day${daysUntilExpiry === 1 ? "" : "s"} remaining.`;

  return [
    {
      source: "derived",
      key: subscriptionEndingKey(subscription.subscription_id, subscription.expires_at),
      kind: isTrial ? "trial_ending" : "subscription_ending",
      endsAt,
      // The trial is the namespace's offer, of either tier.
      title: isTrial
        ? `${tierName} trial ends soon`
        : isPaid
          ? "Subscription ends soon"
          : `${tierName} ends soon`,
      body: days,
      action: {
        kind: "plans",
        label: isPaid ? "Renew" : `Get ${tierName}`,
        prompt: isPaid ? "Renew now." : `Get ${tierName} to keep your features.`,
        tier: purchaseTier,
      },
    },
  ];
}

/**
 * The notices the user has not deleted from this phone (`notices_deleted`, 0326).
 * useNotices applies it to everything it returns, so the Notices list, the Chats
 * banner and the plus button's badge all leave a deleted notice out. Identity: a
 * notice with a new key (a new trial, a new system notice) is shown.
 */
export function notDeletedNoticesOf(
  notices: readonly Notice[],
  deletedKeys: ReadonlySet<string>,
): Notice[] {
  return notices.filter(notice => !deletedKeys.has(notice.key));
}

/**
 * How many notices the user has not seen: the plus button's badge. Identity,
 * never a time: a notice is unread when its key is not in the recorded set.
 */
export function unreadCountOf(notices: readonly Notice[], seenKeys: ReadonlySet<string>): number {
  let unread = 0;
  for (const notice of notices) if (!seenKeys.has(notice.key)) unread += 1;
  return unread;
}

/**
 * Whether every notice listed now is in the seen set. The page records what it lists
 * while open, so a notice appearing under the user's eyes is seen. The set may hold MORE
 * than is listed (the account's record: a mark another device made for a notice deleted
 * here, or not delivered here yet), which needs no write.
 */
export function noticesSeenIsCurrent(
  notices: readonly Notice[],
  seenKeys: ReadonlySet<string>,
): boolean {
  return notices.every(notice => seenKeys.has(notice.key));
}

/**
 * Every listed notice of a banner kind, closed or not. What a close records is
 * THIS set's keys, so closing one banner never reopens another that was closed
 * before (the dismissed set is replaced whole).
 */
export function bannerKindNoticesOf(notices: readonly Notice[]): Notice[] {
  return notices.filter(n => BANNER_KINDS.has(n.kind));
}

/**
 * The notices that show as a banner on Chats now: of a banner kind and not closed.
 * The ONE answer the screen draws from. Closing a banner hides it here and nowhere
 * else: the notice stays in `noticesOf` (the Notices list) and its unread state is
 * `unreadCountOf`'s, which a close does not touch. Chats' All view only: like the
 * requests row, a notice about the account is not part of any folder.
 */
export function bannerNoticesOf(input: {
  notices: readonly Notice[];
  dismissedKeys: ReadonlySet<string>;
  /** Seen in the Notices list: its banner goes too. */
  seenKeys: ReadonlySet<string>;
  inFolder: boolean;
}): Notice[] {
  if (input.inFolder) return [];
  return bannerKindNoticesOf(input.notices).filter(
    n => !input.dismissedKeys.has(n.key) && !input.seenKeys.has(n.key),
  );
}

/**
 * Where a tap on the banner goes. The banner carries no button: the whole card
 * is the tap. A notice with a plans action opens the Plans screen on its tier, in
 * every build (the Plans screen sells through the build's own channel). Any
 * other notice opens the Notices list, a group or an update button included:
 * that button belongs on the notice's card only, never on the banner, so the
 * banner leads to the card that carries it.
 */
export function noticeBannerTap(notice: Notice): {
  target: { kind: "plans"; tier: PurchaseTier } | { kind: "notices" };
} {
  const { action } = notice;
  if (action?.kind === "plans") {
    return { target: { kind: "plans", tier: action.tier } };
  }
  return { target: { kind: "notices" } };
}
