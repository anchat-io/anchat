/**
 * useTierLapseReset — when a subscription lapses, turn every paid setting off.
 *
 * ── WHY THE CLIENT AND NOT A CRON ───────────────────────────────────────────
 *
 * This app is local-first: the client writes, the outbox carries it, the server
 * fans it out. Every other settings change already works that way, so a
 * server-side job writing these rows directly would be a second, foreign
 * mechanism for something the app already knows how to do — and it would have
 * to be registered as a cron trigger, which is exactly what nobody did for
 * `subscription-expiry-reminders` (deployed, self-described as a daily cron,
 * zero triggers).
 *
 * The write path this uses is the SAME one a manual toggle uses. That is the
 * whole point: local row, outbox, server function, feed event — so the reset
 * reaches the user's other devices and, for the flags peers can see, the peers
 * themselves. It is not raw SQL, and it must never become raw SQL again (see
 * below).
 *
 * ── WHY IT LIVES HERE AND NOT IN useSubscription ────────────────────────────
 *
 * `useSubscription` is instantiated with OTHER users' ids all over the app —
 * one per chat row, one per member row, one per pinned orb, plus the profile
 * screens. The reset used to sit inside that hook, so every one of those
 * instances carried it, aimed at whoever that instance was about. It was latent
 * while the write was local-only; the moment the write goes through the outbox
 * it becomes a device enqueuing a settings write on someone else's behalf, which
 * the server rejects and the outbox then retries.
 *
 * So this is mounted ONCE, in BootstrapProvider, for the authenticated user.
 *
 * ── WHY IT ASKS THE SERVER, AND WHY THE LOCAL TIER IS NOT THE TRIGGER ──────
 *
 * The local `subscriptions` table is stale in BOTH directions, and the trigger
 * has to survive both.
 *
 * Stale FREE: `resolveTier` reads that table and returns FREE when there is no
 * row — which is also what a fresh login or a not-yet-synced device looks like.
 * Acting on that would wipe a paying user's settings and push the zeros to the
 * server. So the decision is never made from local data: `resolveTierStrict`
 * returns the server's answer or nothing, and never a FREE it invented from an
 * outage.
 *
 * Stale PREMIUM, which is the one that is easy to miss: `sync-backfill` returns
 * only subscriptions that are STILL ACTIVE. An expired row is not sent — it is
 * filtered out of the result — so a device that was logged out or offline when
 * the subscription lapsed is never told. Its local row keeps its old expiry and
 * keeps resolving PREMIUM indefinitely. A reset that waited for the local tier
 * to read FREE would therefore never fire on exactly the case it exists for.
 *
 * So the trigger is not the tier. It is: SOMETHING PAID IS STILL ON. That is a
 * cheap local read, and only when it comes back true does this ask the server
 * what the user is actually entitled to. A user with nothing on costs nothing;
 * a user with features on pays one `user.tiers` call.
 *
 * When the server says FREE, the local subscription rows are expired too — not
 * as a server write, but because the authority just said they are wrong, and
 * every gate, badge and banner downstream reads them. Without that the reset
 * would turn the features off while the app still believed the user could turn
 * them straight back on.
 *
 * ── WHAT IS DELIBERATELY NOT RESET ──────────────────────────────────────────
 *
 * GROUP backgrounds. `conversations.background_id` is ONE shared value that
 * every member sees (migration 0023), so clearing a lapsed owner's group
 * background would change the app for people who are paying. DM backgrounds are
 * per-user private state on the setter's own feed — those are his, and they go.
 *
 * Group membership and admin roles are untouched too: a group over the FREE
 * limits keeps its members, and `canManageGroup` already stops the lapsed owner
 * from managing it while letting a PREMIUM/VIP admin carry on.
 */

import { useEffect, useRef } from "react";
import { getLocalFirstInfra, tryGetLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { useInfraTick } from "@/presentation/hooks/useInfraReactivity";
import { logger } from "@/infrastructure/logger";
import { subscriptionService } from "../services/SubscriptionService";
import { resetLapsedPaidState, type PaidState } from "../lapseReset";

/** What a lapsed user is still carrying, if anything. */
async function readPaidState(userId: string): Promise<PaidState | null> {
  const infra = getLocalFirstInfra();
  const [user, settings, hasOverrides] = await Promise.all([
    infra.userRepo.findById(userId),
    infra.userSettingsRepo.findByUserId(userId),
    infra.backgroundRepo.hasAnyForUser(userId),
  ]);
  if (!user && !settings) return null;
  const u = user as { ghost_trail_enabled?: number; screenshot_block_enabled?: number } | null;
  return {
    ghostTrail: Number(u?.ghost_trail_enabled) === 1,
    screenshotBlock: Number(u?.screenshot_block_enabled) === 1,
    touchReveal: Number(settings?.touch_reveal_enabled) === 1,
    voiceMask: Number(settings?.voice_mask_enabled) === 1,
    inviteOnly: Number(settings?.invite_only_enabled) === 1,
    dmBackgrounds: hasOverrides || !!settings?.dm_background_id,
  };
}

/**
 * Bring the local subscription cache in line with the server's FREE verdict.
 *
 * Local-only, no outbox: this is not a claim about the world, it is a cache
 * being corrected by the authority that owns it. The rows are kept rather than
 * deleted so a receipt/history view still has them.
 */
async function expireLocalSubscriptions(userId: string): Promise<void> {
  const infra = getLocalFirstInfra();
  await infra.db.execute(
    `UPDATE subscriptions
        SET expires_at = datetime('now','-30 days')
      WHERE user_id = ?
        AND (expires_at IS NULL OR expires_at > datetime('now','-30 days'))`,
    [userId],
  );
  infra.emitter.emit("subscription_changed", { userId });
}

export function useTierLapseReset(userId: string | null | undefined): void {
  // One run at a time; the writes take long enough for a second pass to start.
  const runningRef = useRef(false);
  // The server confirmed this session that the user is still entitled. Stops a
  // paying user with features on from re-asking on every `users_changed`. A
  // subscription change clears it, because that is exactly when it can go stale.
  const confirmedEntitledRef = useRef(false);
  // Re-runs this effect when the infra is built or replaced. During signup the
  // app renders before the infra exists (pending_encryption), and keyed on
  // `userId` alone the effect ran once, found nothing, and never ran again —
  // the reset was off for the whole session and every signup logged
  // lapse_reset_failed.
  const infraTick = useInfraTick();

  useEffect(() => {
    if (!userId) return;
    const infra = tryGetLocalFirstInfra();
    if (!infra) return; // not built yet — infraTick brings this back when it is
    let cancelled = false;

    const evaluate = async () => {
      if (cancelled || runningRef.current || confirmedEntitledRef.current) return;
      runningRef.current = true;
      try {
        const on = await readPaidState(userId);
        // Nothing to lose — and nothing to ask the server about.
        if (!on || !Object.values(on).some(Boolean)) return;

        const authoritative = await subscriptionService.resolveTierStrict(userId);
        if (authoritative === null) return; // unknown — never guess, try again later
        if (authoritative !== "FREE") {
          confirmedEntitledRef.current = true;
          return;
        }
        if (cancelled) return;

        logger.info("subscription.lapse_reset", { ...on });
        await expireLocalSubscriptions(userId);
        await resetLapsedPaidState(userId, on, getLocalFirstInfra());
      } catch (err) {
        // Logged, not surfaced: the user did not ask for this and cannot act on
        // it. Whatever is still on will be found again on the next signal.
        logger.warn("subscription.lapse_reset_failed", {
          err: err instanceof Error ? err.message : String(err),
        });
      } finally {
        runningRef.current = false;
      }
    };

    void evaluate();

    const isSelf = (p?: { userId?: string }) => !p?.userId || p.userId === userId;
    // The flags themselves arrive by sync on a fresh device, so a check that ran
    // before the backfill landed saw nothing on. Re-check when they arrive.
    const offUsers = infra.emitter.on("users_changed", p => {
      if (isSelf(p as { userId?: string })) void evaluate();
    });
    const offSettings = infra.emitter.on(`user_settings_changed:${userId}`, () => {
      void evaluate();
    });
    const offSubscription = infra.emitter.on("subscription_changed", p => {
      if (!isSelf(p as { userId?: string })) return;
      confirmedEntitledRef.current = false;
      void evaluate();
    });

    return () => {
      cancelled = true;
      offUsers?.();
      offSettings?.();
      offSubscription?.();
    };
  }, [userId, infraTick]);
}
