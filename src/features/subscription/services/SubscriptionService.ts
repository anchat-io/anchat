/**
 * SubscriptionService
 *
 * Read-only client-side service that resolves the current tier for a user by
 * combining the synced subscriptions table (Orama-written) with the user's
 * NFT collection type stored in `users.preferences`.
 */

import type { User } from "@/db/types";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { readRelationOf } from "@/infrastructure/delivery/planeOf";
import { getUserTier } from "@/features/subscription/tier";
import {
  GRANTING_LINE_SQL,
  TIER_OVERRIDE_SQL,
  TIER_USER_SQL,
} from "@/features/subscription/tierWithin";
import type { Subscription, Tier } from "@/features/subscription/types";
import { authStore } from "@/state/stores/authStore";
import { logger } from "@/infrastructure/logger";

class SubscriptionServiceImpl {
  /**
   * Last resolved tier per user, kept in memory so consumers can seed their
   * initial state synchronously and avoid a FREE→PREMIUM/VIP flash (e.g. the
   * gold avatar ring on a profile opened from a chat that already showed the
   * badge). Every resolve writes here; the async resolve + realtime PubSub keep
   * each entry fresh, so a stale seed self-corrects on the next load.
   */
  private tierCache = new Map<string, Tier>();

  /**
   * TTL cache for SERVER-authoritative tiers of OTHER users. A device
   * only ever syncs its OWN subscription row (applySubscriptionCreated fires
   * solely on the caller's account topic), so a non-self user's PAID tier is
   * unknowable from local SQLite and resolves FREE — which let a Free user
   * message a Premium user (the list showed FREE), then the server rejected it
   * with TIER_GATE. We ask the server (the tier authority) via the `user.tiers`
   * RPC and cache the answer briefly so list re-renders don't re-fetch.
   */
  // `tier: null` is "the server did not say": the id is outside the caller's
  // relation (`user.tiers` leaves it out and counts it), or the call
  // failed. It is cached so a list re-render does not re-ask, and it is NEVER
  // read as FREE.
  private rpcTierCache = new Map<string, { tier: Tier | null; expiresAt: number }>();
  private static readonly RPC_TIER_TTL_MS = 5 * 60 * 1000;
  // Short window for "unknown": on RPC failure — or an id outside the caller's
  // relation, which becomes related the moment a request is accepted — we
  // remember "unknown" only briefly, so
  // a list that re-resolves every presence tick (e.g. the group add-member
  // picker under realtime presence) doesn't re-invoke `user.tiers`
  // every tick while the server is down — but still retries soon.
  private static readonly RPC_TIER_UNKNOWN_TTL_MS = 30 * 1000;

  /**
   * When each account's tier was last announced as changed (`user.tier_changed`), on a counter of forgets. A `user.tiers` call that was in the air
   * when the announcement arrived carries the answer from before it; it must not
   * put that answer back in the cache after `forgetTier` dropped it.
   */
  private forgetCount = 0;
  private forgottenAt = new Map<string, number>();

  /**
   * The server announced that `userId`'s tier changed (`user.tier_changed`, the
   * apply handler): drop what this device holds of it — the server's answer
   * (5-minute cache) and the warm seed — so the next resolve asks again. The
   * announcement carries no tier on purpose: the answer is `user.tiers`', which
   * judges the relation at read time.
   */
  forgetTier(userId: string): void {
    this.forgetCount += 1;
    this.forgottenAt.set(userId, this.forgetCount);
    this.rpcTierCache.delete(userId);
    this.tierCache.delete(userId);
  }

  /**
   * The server's word on these accounts' tiers, by the relation `readRelationOf`
   * names: a CONTACT through its door (`door.profile`'s `tier`; no
   * open door is unknown), a group co-member who is not a contact by
   * `user.tiers`, and an account this device holds NO relation with — a stranger
   * a lookup found, a closed contact — by nothing at all: `user.tiers` would
   * tell the server whom this account looked at. Its tier is unknown (absent,
   * never FREE); a found stranger's badge is the tier its intro door stated
   * with the lookup (`privateLookup`), which is not asked here. One answer
   * each, never two.
   */
  private async askTiers(ids: string[]): Promise<{ tiers: Record<string, Tier>; dropped: number }> {
    const viaDoor: string[] = [];
    const viaAccount: string[] = [];
    let unrelated = 0;
    for (const id of ids) {
      // The decider on the device's own rows, not the relations runtime: that is
      // built when the device is admitted and throws before. A tier is READ, so
      // `readRelationOf`: a contact we asked who has not answered holds no door to
      // read it through, and a public-group co-member in that state is asked by
      // `user.tiers` as the group's member it is.
      // MUTATION: `relationOf` asked — a requested co-member's tier is read through a door it
      //   never handed us, and stays unknown.
      const relation = await readRelationOf(id);
      if (relation === "delivery") viaDoor.push(id);
      // MUTATION: every id that is not a contact sent to `user.tiers` — a
      // stranger is named to the server (a leak).
      else if (relation === "account") viaAccount.push(id);
      else unrelated += 1;
    }
    if (unrelated > 0) {
      logger.info("subscription.tiers_not_asked", { reason: "no_relation", count: unrelated });
    }
    // The two planes are asked side by side: a contact's door waits for the relations, a
    // co-member's `user.tiers` does not wait for them.
    const [byDoor, byAccount] = await Promise.all([
      this.askDoorTiers(viaDoor),
      this.askAccountTiers(viaAccount),
    ]);
    return { tiers: { ...byAccount.tiers, ...byDoor }, dropped: byAccount.dropped };
  }

  /** Contacts' tiers through their doors (`door.profile`); one failing is that contact's. */
  private async askDoorTiers(ids: string[]): Promise<Record<string, Tier>> {
    const tiers: Record<string, Tier> = {};
    if (ids.length === 0) return tiers;
    // A contact's door is read through the account's relations, which are built only once the
    // delivery plane is wired for it (the device admitted, its mailbox registered). A read asked
    // at launch came before that and failed `RelationsNotWiredError` for every contact: it waits for that fact instead. Torn down first: these ids stay unknown, said.
    // MUTATION: no wait — the launch's tier read fails RelationsNotWiredError per contact.
    const infra = getLocalFirstInfra();
    if (!(await infra.whenRelationsWired())) {
      logger.info("subscription.tiers_not_asked", { reason: "relations_ended", count: ids.length });
      return tiers;
    }
    for (const id of ids) {
      // One contact's read failing is that contact's: it stays unknown and the
      // others (and the account plane's ids) are still answered.
      // MUTATION: no per-contact catch — one door failing throws out of the
      // batch and the caller caches "unknown" for every id asked.
      try {
        const reading = await infra.relations.profiles.read(id);
        if (reading.kind === "read" && reading.tier !== null) tiers[id] = reading.tier;
      } catch (err) {
        logger.warn("subscription.tier_door_read_failed", {
          userId: id,
          error: err instanceof Error ? err.name : "unknown",
        });
      }
    }
    return tiers;
  }

  /** Co-members' tiers from `user.tiers`; a failure leaves them unknown. */
  private async askAccountTiers(
    viaAccount: string[],
  ): Promise<{ tiers: Record<string, Tier>; dropped: number }> {
    const tiers: Record<string, Tier> = {};
    if (viaAccount.length === 0) return { tiers, dropped: 0 };
    let resp;
    try {
      resp = await getLocalFirstInfra().rpc.invoke<
        { user_ids: string[] },
        { tiers?: Record<string, Tier>; dropped?: number }
      >("user.tiers", { user_ids: viaAccount });
    } catch (err) {
      // The contacts' answers stand; these ids stay unknown.
      logger.warn("subscription.tiers_rpc_failed", {
        count: viaAccount.length,
        error: String(err),
      });
      return { tiers, dropped: 0 };
    }
    for (const id of viaAccount) {
      const tier = resp.tiers?.[id];
      if (tier !== undefined) tiers[id] = tier;
    }
    return { tiers, dropped: resp.dropped ?? 0 };
  }

  /**
   * Fetch server-authoritative tiers for users the device cannot resolve
   * locally. Batched + TTL-cached. The server answers only for the caller and
   * the accounts it is related to, a contact through its door: an id it leaves out is UNKNOWN —
   * not in the returned map, and never FREE. Best-effort: on RPC failure the
   * caller keeps its local baseline — the SERVER gate (TIER_GATE) stays the
   * authority, so a missed tier only affects a display badge / optimistic
   * pre-check, never correctness.
   */
  private async fetchAuthoritativeTiers(ids: string[]): Promise<Map<string, Tier>> {
    const out = new Map<string, Tier>();
    const now = Date.now();
    const stale: string[] = [];
    for (const id of ids) {
      const cached = this.rpcTierCache.get(id);
      if (cached && now < cached.expiresAt) {
        if (cached.tier !== null) out.set(id, cached.tier);
      } else {
        stale.push(id);
      }
    }
    if (stale.length === 0) return out;
    // A device that is not a device of its account is refused this read. Nothing is cached for it: it is not an answer, and the
    // caller's local baseline stands until the device is admitted.
    if (!getLocalFirstInfra().isThisDeviceMember()) return out;
    const askedAtForget = this.forgetCount;
    try {
      const resp = await this.askTiers(stale);
      const tiers = resp.tiers;
      const expiresAt = now + SubscriptionServiceImpl.RPC_TIER_TTL_MS;
      for (const id of stale) {
        const tier = tiers[id] ?? null;
        if (tier !== null) out.set(id, tier);
        // Asked before this account's tier was announced as changed: the answer
        // is shown to whoever asked, and never kept.
        if ((this.forgottenAt.get(id) ?? 0) > askedAtForget) continue;
        this.rpcTierCache.set(id, {
          tier,
          expiresAt:
            tier === null ? now + SubscriptionServiceImpl.RPC_TIER_UNKNOWN_TTL_MS : expiresAt,
        });
        if (tier !== null) this.tierCache.set(id, tier);
      }
      if (resp.dropped) {
        logger.info("subscription.tiers_unrelated", { dropped: resp.dropped, asked: stale.length });
      }
    } catch (err) {
      // Keep the caller's local baseline, but remember "unknown" briefly so a
      // per-tick re-resolve doesn't re-invoke every tick while the server is down.
      const expiresAt = now + SubscriptionServiceImpl.RPC_TIER_UNKNOWN_TTL_MS;
      for (const id of stale) {
        this.rpcTierCache.set(id, { tier: null, expiresAt });
      }
      logger.warn("subscription.tiers_rpc_failed", { count: stale.length, error: String(err) });
    }
    return out;
  }

  /**
   * The server's answer, or nothing. For DESTRUCTIVE decisions only.
   *
   * `fetchAuthoritativeTiers` above negative-caches FREE when the RPC fails, so
   * a FREE from it can mean "the server said FREE" OR "the server was
   * unreachable". That is the right trade for a badge — show the smallest tier
   * and move on — and the wrong one for anything that DELETES: a momentary
   * outage would read as a lapse and take a paying user's settings with it.
   *
   * This asks and reports what came back: a Tier when the server answered about
   * this user, `null` on any failure or a missing entry. Callers must treat
   * `null` as "unknown, do nothing" — never as FREE. Deliberately no cache, in
   * either direction; a destructive decision is worth one round trip.
   *
   * Mirror of `oh.ResolveTierStrict` on the server, which exists for exactly
   * this reason and carries the same warning.
   */
  async resolveTierStrict(userId: string): Promise<Tier | null> {
    if (!userId) return null;
    // Unknown, not FREE: a device that is not a member is refused the read.
    if (!getLocalFirstInfra().isThisDeviceMember()) return null;
    try {
      // The caller's own tier is the account plane's; anyone else's by its plane.
      if (userId !== authStore.getState().userId) {
        return (await this.askTiers([userId])).tiers[userId] ?? null;
      }
      const resp = await getLocalFirstInfra().rpc.invoke<
        { user_ids: string[] },
        { tiers?: Record<string, Tier> }
      >("user.tiers", { user_ids: [userId] });
      return resp.tiers?.[userId] ?? null;
    } catch (err) {
      logger.warn("subscription.tier_strict_failed", { error: String(err) });
      return null;
    }
  }

  /** Synchronous best-effort tier from the warm cache (undefined if unseen). */
  peekTier(userId: string): Tier | undefined {
    return userId ? this.tierCache.get(userId) : undefined;
  }

  /**
   * Resolve tier for a user by user_id (queries DB): the highest of the
   * account's granting lines and its NFT collection.
   *
   * `fresh` reads through the WRITE connection. A caller woken by a change
   * notification (`users_changed`, `subscription_changed`) asks the question
   * "what did that write make of the tier?", and the plain read connection can
   * still answer from before it: the notification arrives while the
   * reader is stale and nothing asks again, so the screen kept the old tier
   * until a new login. A first load, a list render or a gate check
   * stays on the plain connection, which is what keeps them off the sync write
   * stream.
   */
  async resolveTier(
    userId: string,
    options: { fresh?: boolean } = {},
  ): Promise<{
    tier: Tier;
    subscription: Subscription | null;
  }> {
    const infra = getLocalFirstInfra();
    const readAll = <T>(sql: string, args: string[]): Promise<T[]> =>
      options.fresh ? infra.db.getAllFresh<T>(sql, args) : infra.db.getAll<T>(sql, args);

    const users = await readAll<Pick<User, "user_id" | "preferences">>(TIER_USER_SQL, [userId]);
    const user = users[0];
    if (!user) return { tier: "FREE", subscription: null };

    // The account's entitlement lines, synced into local SQLite (the
    // subscription.created / .updated / .switched handlers and the snapshot).
    // A line grants while its `access_until` is NULL or ahead: the
    // server computed that instant when it wrote the line — a crypto line's
    // 7-day renewal grace, a store's billing grace, a refund's end at once — so
    // this read asks only it, the one rule every server read asks too
    // (`oh.SubscriptionGrantsSQL`). The highest-tier granting line wins.
    // NFT-derived tiers are NOT lines: they resolve from users.preferences
    // (nft-reconcile) and count as one more line in the max (getUserTier).
    // The same statements `tierWithin` reads inside a transaction: one rule.
    const subs = await readAll<Subscription>(GRANTING_LINE_SQL, [userId]);
    const line = subs[0] ?? null;
    // The account's test tier (the development build's tier switch, devnet only)
    // decides above the line and the NFT while it holds (`TIER_OVERRIDE_SQL`).
    const tests = await readAll<{ tier: Tier }>(TIER_OVERRIDE_SQL, [
      userId,
      new Date().toISOString(),
    ]);
    const testTier = tests[0]?.tier ?? null;
    const tier = getUserTier(user, line, testTier);
    // The subscription returned is the line that GRANTS the tier. When the NFT
    // grants it (its tier at least the line's) that is no line at all: the
    // lifetime tier does not end, so a trial or a paid line still on file must
    // not be reported as the plan — the expiry banner counted a trial down to
    // someone whose tier no longer ended. The row stays in the table.
    // A test tier is no line either: the line is the plan only when it is what
    // decides.
    const nftTier = getUserTier(user, null, null);
    const subscription =
      testTier === null && line && line.tier === tier && nftTier !== tier ? line : null;

    // A non-self user resolving FREE may simply be missing their (never-synced)
    // subscription row — confirm with the server. subscription stays
    // null: it drives the SELF subscription card only, while a non-self resolve
    // is used purely for a tier badge / gate.
    const selfId = authStore.getState().userId;
    if (userId !== selfId && tier === "FREE") {
      const authoritative = (await this.fetchAuthoritativeTiers([userId])).get(userId);
      if (authoritative && authoritative !== "FREE") {
        this.tierCache.set(userId, authoritative);
        return { tier: authoritative, subscription: null };
      }
    }

    this.tierCache.set(userId, tier);
    return { tier, subscription };
  }

  /**
   * Batched tier resolution for a list of users.
   *
   * THE TIER OF ANOTHER ACCOUNT IS THE SERVER'S WORD, and only for an account the
   * caller is related to (`askTiers`: a contact's door, else `user.tiers`). The
   * local `users.preferences` of a peer is NOT consulted: the profile blob does
   * not carry a tier (a self-written tier would be forgeable), and nothing syncs
   * the server's `preferences` to a peer any more. An account the server leaves
   * out — outside the relation, or the call failed — is ABSENT from the returned
   * map: unknown, and never FREE. Callers decide what unknown draws (no badge,
   * and no pre-emptive lock: the server's TIER_GATE stays the authority).
   *
   * The caller's own tier is resolved locally (its own subscription row syncs
   * here and its own `preferences` is its own).
   */
  async resolveTiersForUsers(users: Pick<User, "user_id">[]): Promise<Map<string, Tier>> {
    const result = new Map<string, Tier>();
    const ids = [...new Set(users.map(u => u.user_id).filter((id): id is string => !!id))];
    if (ids.length === 0) return result;

    const selfId = authStore.getState().userId;
    const others = ids.filter(id => id !== selfId);
    if (selfId && ids.includes(selfId)) {
      result.set(selfId, (await this.resolveTier(selfId)).tier);
    }
    if (others.length > 0) {
      for (const [id, tier] of await this.fetchAuthoritativeTiers(others)) result.set(id, tier);
    }
    return result;
  }

  /** PubSub topic where Orama publishes when a subscription row changes. */
  topicFor(userId: string): string {
    return `user/${userId}/subscription-updated`;
  }
}

export const subscriptionService = new SubscriptionServiceImpl();
