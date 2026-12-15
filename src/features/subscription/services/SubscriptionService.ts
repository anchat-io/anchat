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
import { logger } from "@/infrastructure/logger";

class SubscriptionServiceImpl {
  /**
   * Last resolved tier per user, kept in memory so consumers can seed their
   * initial state synchronously and avoid a FREE→PREMIUM/VIP flash (e.g. the
   * gold avatar ring on a profile opened from a chat that already showed the
   * badge). Every STATED answer is written here — the own account's, and the
   * server's word on another — never the placeholder of an unknown one; the async
   * resolve + realtime PubSub keep each entry fresh, so a stale seed self-corrects
   * on the next load.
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
  // `tier: null` is "no tier for you": the id is outside the caller's relation
  // (`user.tiers` leaves it out and counts it) or a contact with no open door — or,
  // with `failed`, no answer at all. It is cached so a list re-render does not
  // re-ask, and it is NEVER read as FREE.
  // `failed`: the read itself failed (the network, the server, a door) — no answer from the
  // server at all, kept only to spare a server that is down a re-ask per render, and dropped when
  // the connection comes back (`forgetFailedReads`).
  private rpcTierCache = new Map<
    string,
    { tier: Tier | null; expiresAt: number; failed: boolean }
  >();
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
  private async askTiers(ids: string[]): Promise<{
    tiers: Record<string, Tier>;
    dropped: number;
    /** Ids no door was asked for (the relations ended before they were wired). */
    unasked: Set<string>;
    /** Ids whose read failed (the call or the door): the server said nothing about them. */
    failed: Set<string>;
  }> {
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
    return {
      tiers: { ...byAccount.tiers, ...byDoor.tiers },
      dropped: byAccount.dropped,
      unasked: byDoor.unasked,
      failed: new Set([...byDoor.failed, ...byAccount.failed]),
    };
  }

  /**
   * Contacts' tiers through their doors (`door.profile`); one failing is that contact's.
   * `unasked`: the contacts no door was asked for at all (the relations ended before they were
   * wired), which is no answer to remember.
   */
  private async askDoorTiers(
    ids: string[],
  ): Promise<{ tiers: Record<string, Tier>; unasked: Set<string>; failed: Set<string> }> {
    const tiers: Record<string, Tier> = {};
    const failed = new Set<string>();
    if (ids.length === 0) return { tiers, unasked: new Set(), failed };
    // A contact's door is read through the account's relations, which are built only once the
    // delivery plane is wired for it (the device admitted, its mailbox registered). A read asked
    // at launch came before that and failed `RelationsNotWiredError` for every contact: it waits for that fact instead. Torn down first: these ids stay unknown, said.
    // MUTATION: no wait — the launch's tier read fails RelationsNotWiredError per contact.
    const infra = getLocalFirstInfra();
    if (!(await infra.whenRelationsWired())) {
      logger.info("subscription.tiers_not_asked", { reason: "relations_ended", count: ids.length });
      return { tiers, unasked: new Set(ids), failed };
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
        failed.add(id);
        logger.warn("subscription.tier_door_read_failed", {
          userId: id,
          error: err instanceof Error ? err.name : "unknown",
        });
      }
    }
    return { tiers, unasked: new Set(), failed };
  }

  /** Co-members' tiers from `user.tiers`; a failure leaves them unknown, said as failed. */
  private async askAccountTiers(
    viaAccount: string[],
  ): Promise<{ tiers: Record<string, Tier>; dropped: number; failed: Set<string> }> {
    const tiers: Record<string, Tier> = {};
    if (viaAccount.length === 0) return { tiers, dropped: 0, failed: new Set() };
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
      return { tiers, dropped: 0, failed: new Set(viaAccount) };
    }
    for (const id of viaAccount) {
      const tier = resp.tiers?.[id];
      if (tier !== undefined) tiers[id] = tier;
    }
    return { tiers, dropped: resp.dropped ?? 0, failed: new Set() };
  }

  /**
   * Fetch server-authoritative tiers for users the device cannot resolve
   * locally. Batched + TTL-cached. The server answers only for the caller and
   * the accounts it is related to, a contact through its door: an id it leaves out is UNKNOWN —
   * not in `tiers`, and never FREE. Best-effort: on RPC failure the
   * caller keeps its local baseline — the SERVER gate (TIER_GATE) stays the
   * authority, so a missed tier only affects a display badge / optimistic
   * pre-check, never correctness.
   *
   * `unanswered`: the ids the server could say NOTHING about this time — the device does not act
   * for its account yet, the relations ended before a door was asked, or the read failed. That is
   * not "the server left it out" (an answer: no tier for you), and a reader may keep the last
   * stated tier for them until it can ask again (`DEVICE_ACTING`, the connection coming back).
   */
  private async fetchAuthoritativeTiers(
    ids: string[],
  ): Promise<{ tiers: Map<string, Tier>; unanswered: Set<string> }> {
    const out = new Map<string, Tier>();
    const unanswered = new Set<string>();
    const now = Date.now();
    const stale: string[] = [];
    for (const id of ids) {
      const cached = this.rpcTierCache.get(id);
      if (cached && now < cached.expiresAt) {
        if (cached.tier !== null) out.set(id, cached.tier);
        else if (cached.failed) unanswered.add(id);
      } else {
        stale.push(id);
      }
    }
    if (stale.length === 0) return { tiers: out, unanswered };
    // A device that does not act for its account yet (not a member, or its session not bound) is
    // refused this read: no answer, and nothing kept for it. The screens ask again when the
    // stack announces `DEVICE_ACTING`.
    if (!getLocalFirstInfra().isThisDeviceMember()) {
      for (const id of stale) unanswered.add(id);
      return { tiers: out, unanswered };
    }
    const askedAtForget = this.forgetCount;
    try {
      const resp = await this.askTiers(stale);
      const tiers = resp.tiers;
      const expiresAt = now + SubscriptionServiceImpl.RPC_TIER_TTL_MS;
      for (const id of stale) {
        const tier = tiers[id] ?? null;
        if (tier !== null) out.set(id, tier);
        // Never asked (the relations ended before they were wired): no answer, and none to keep,
        // so the next ask — the admission that wires them again — reaches the door.
        // MUTATION: cached like an answer — a contact's badge stays hidden after the relations
        // come up again.
        if (resp.unasked.has(id)) {
          unanswered.add(id);
          continue;
        }
        const failed = resp.failed.has(id);
        if (failed) unanswered.add(id);
        // Asked before this account's tier was announced as changed: the answer
        // is shown to whoever asked, and never kept.
        if ((this.forgottenAt.get(id) ?? 0) > askedAtForget) continue;
        this.rpcTierCache.set(id, {
          tier,
          failed,
          expiresAt:
            tier === null ? now + SubscriptionServiceImpl.RPC_TIER_UNKNOWN_TTL_MS : expiresAt,
        });
        if (tier !== null) this.tierCache.set(id, tier);
        // Answered without a tier: the last stated one no longer holds for anyone.
        else if (!failed) this.tierCache.delete(id);
      }
      if (resp.dropped) {
        logger.info("subscription.tiers_unrelated", { dropped: resp.dropped, asked: stale.length });
      }
    } catch (err) {
      // No answer at all: kept briefly so a per-render re-resolve does not re-invoke while the
      // server is down, as a failure, which the connection coming back drops.
      const expiresAt = now + SubscriptionServiceImpl.RPC_TIER_UNKNOWN_TTL_MS;
      for (const id of stale) {
        unanswered.add(id);
        this.rpcTierCache.set(id, { tier: null, failed: true, expiresAt });
      }
      logger.warn("subscription.tiers_rpc_failed", { count: stale.length, error: String(err) });
    }
    return { tiers: out, unanswered };
  }

  /**
   * The connection came back: the reads that failed while it was down are no answer to keep, and
   * the next resolve asks again at once instead of waiting out the failure's short window.
   * MUTATION: kept — a badge hidden by a failed read stays hidden for up to 30 s after the
   * reconnect, and nothing asks again after that.
   */
  forgetFailedReads(): void {
    for (const [id, entry] of this.rpcTierCache) if (entry.failed) this.rpcTierCache.delete(id);
  }

  /**
   * The server's answer, or nothing. For DESTRUCTIVE decisions only.
   *
   * `fetchAuthoritativeTiers` above caches "unknown" briefly when the read fails, and
   * a badge draws unknown like FREE. That is the right trade for a badge — show
   * nothing and move on — and the wrong one for anything that DELETES: a momentary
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
      if (userId !== getLocalFirstInfra().selfUserId()) {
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
    /**
     * Whether `tier` is a stated answer: the account's own local rows, or the server's word on
     * another account. False when nobody answered: `tier` is then the FREE placeholder, to be
     * drawn as unknown (no badge) and never decided on as Free.
     */
    known: boolean;
    /**
     * Unknown because the server could say nothing this time: the device does not act for its
     * account yet, the relations ended before a door was asked, or the read failed. Nothing new
     * is known about the account, so a reader may keep the last stated tier until it can ask
     * again (`DEVICE_ACTING`, the connection coming back). False when the server answered
     * without a tier (outside the relation, no open door): the last word no longer holds.
     */
    notYet: boolean;
    subscription: Subscription | null;
  }> {
    const infra = getLocalFirstInfra();
    // The account this stack was built for, not the auth store's current user: the store can
    // name another account (or none) while this stack's database is still the one being read,
    // and the own account must never be asked about as a stranger.
    const selfId = infra.selfUserId();
    const readAll = <T>(sql: string, args: string[]): Promise<T[]> =>
      options.fresh ? infra.db.getAllFresh<T>(sql, args) : infra.db.getAll<T>(sql, args);

    const users = await readAll<Pick<User, "user_id" | "preferences">>(TIER_USER_SQL, [userId]);
    const user = users[0];
    // Another account this device holds no row of: nothing to say about it locally.
    if (!user) return { tier: "FREE", known: userId === selfId, notYet: false, subscription: null };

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
    if (userId !== selfId && tier === "FREE") {
      const fetched = await this.fetchAuthoritativeTiers([userId]);
      const authoritative = fetched.tiers.get(userId);
      // No answer (the device not acting yet, an account outside the relation, a failed read):
      // UNKNOWN, never FREE — not returned as known and not kept as the warm seed, which a
      // later mount would paint as a stated FREE.
      // MUTATION: the placeholder written to `tierCache` — every row mounted after it starts as
      // a known FREE, and a badge that was never refused stays hidden.
      if (authoritative === undefined) {
        // The server could say nothing this time (not acting yet, never asked, a failed read):
        // nothing new is known, and the last stated tier may stand until it can ask again.
        const notYet = fetched.unanswered.has(userId);
        // Asked and answered without a tier (outside the relation, a contact whose door closed,
        // a lapse whose announcement was missed): the last stated tier no longer holds, and no
        // later mount is seeded with it.
        // MUTATION: kept — a lapsed contact's paid seal stays on until the app restarts.
        // MUTATION: dropped for every unknown — a failed read or a never-asked contact takes
        //   down a badge the server never withdrew.
        if (!notYet) this.tierCache.delete(userId);
        return { tier: "FREE", known: false, notYet, subscription: null };
      }
      this.tierCache.set(userId, authoritative);
      return { tier: authoritative, known: true, notYet: false, subscription: null };
    }

    this.tierCache.set(userId, tier);
    return { tier, known: true, notYet: false, subscription };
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

    const selfId = getLocalFirstInfra().selfUserId();
    const others = ids.filter(id => id !== selfId);
    if (selfId && ids.includes(selfId)) {
      result.set(selfId, (await this.resolveTier(selfId)).tier);
    }
    if (others.length > 0) {
      const fetched = await this.fetchAuthoritativeTiers(others);
      for (const [id, tier] of fetched.tiers) result.set(id, tier);
      // The ones the server could say nothing about this time keep their last stated tier, as a
      // single reader does (`useSubscription`): a list asked before the device acts, or while
      // the network is down, does not take down a badge nobody withdrew.
      // MUTATION: left out — the calls list drops a paid seal the chat row keeps.
      for (const id of fetched.unanswered) {
        const last = this.tierCache.get(id);
        if (last !== undefined && !result.has(id)) result.set(id, last);
      }
    }
    return result;
  }

  /** PubSub topic where Orama publishes when a subscription row changes. */
  topicFor(userId: string): string {
    return `user/${userId}/subscription-updated`;
  }
}

export const subscriptionService = new SubscriptionServiceImpl();
