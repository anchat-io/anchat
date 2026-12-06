/**
 * useAccountActivation — self-heals an account stuck at `is_active = 0`.
 *
 * A brand-new user is created with `is_active = 0` and is flipped to `1` by
 * `user.finalize` when signup completes. `is_active = 1` is the one signal that
 * an account is finished: `user.search` — the discovery list AND the pair-code
 * lookup — returns only active accounts, and the server takes no write past
 * signup from an account that is not. A signup whose finalize never
 * landed (the RPC failed, the app was killed at that moment) leaves an account
 * nobody can find and that can write nothing.
 *
 * This hook reconciles that, on two signals:
 *   - when the account goes live (`useLocalFirstBootstrap().live`), if the
 *     local row is not active;
 *   - whenever the outbox is refused because the account never finished
 *     (`ACCOUNT_UNFINISHED`) — the server's own word, which holds even when
 *     this device has no local row for the account yet. The refused write
 *     waits; it goes through once finalize lands.
 * It runs the SAME `user.finalize` RPC and mirrors `is_active = 1` locally.
 * Idempotent — the server answers `activated: false` for an account it already
 * finalized. One at a time.
 *
 * Only once the account is live — its signup finished ON THIS DEVICE
 * (`authenticated`, `useLocalFirstBootstrap().live`). During
 * onboarding (`pending_encryption`) the infra already runs and the account is
 * unfinished on purpose: a refusal then is the rule working, and finalizing on
 * it would mark the account finished before its recovery words were confirmed
 * — `is_active` would stop meaning what it says. A fresh signup, a recovery
 * and a sign-in run their own finalize before `authenticated`; a resumed or
 * restored session does not, and this hook covers it — and any finalize that
 * did not land — and releases what waited for it.
 */

import { useEffect, useRef } from "react";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { ACCOUNT_UNFINISHED } from "@/infrastructure/sync/OutboxFlusher";
import { logger } from "@/infrastructure/logger";

/** The server's code for the refusal; the outbox records it as the row's reason. */
const ACCOUNT_UNFINISHED_CODE = "ACCOUNT_UNFINISHED";

interface UseAccountActivationOptions {
  userId: string | undefined;
  /** The account is live (`useLocalFirstBootstrap().live`) — signup finished on this device. */
  ready: boolean;
}

/** How long after "already finished" a refusal is read as lag, not as news. */
const REFUSAL_AFTER_FINISHED_MS = 30_000;

export function useAccountActivation({ userId, ready }: UseAccountActivationOptions): void {
  /** The account a finalize is running for, or null: one at a time, per account. */
  const runningRef = useRef<string | null>(null);
  /** A refusal heard while finalize ran: its row may have been deferred after the release. */
  const refusedMeanwhileRef = useRef(false);
  /**
   * When the server last answered "already finished" (`activated: false`). A
   * refusal soon after is the gate's read lagging the activation, not an
   * unfinished account: finalizing and releasing again on it would loop at
   * the outbox's pace. Those rows wait their own 30 seconds instead.
   */
  const alreadyFinishedAtRef = useRef(0);

  // Null once the account's stack is torn down: nothing to finalize on.
  const infra = useInfra();

  useEffect(() => {
    if (!userId || !ready || !infra) return;
    let cancelled = false;

    const finalize = async (why: "boot" | "refused") => {
      if (runningRef.current === userId) {
        refusedMeanwhileRef.current = true;
        return;
      }
      if (
        why === "refused" &&
        Date.now() - alreadyFinishedAtRef.current < REFUSAL_AFTER_FINISHED_MS
      ) {
        logger.info("account.activation.refusal_after_finished", { userId });
        return;
      }
      runningRef.current = userId;
      refusedMeanwhileRef.current = false;
      let finalized = false;
      try {
        const { authRpcInvoke } = await import("@/auth/authRpc");
        const { activated } = await authRpcInvoke<{ user_id: string }, { activated: boolean }>(
          "user.finalize",
          { user_id: userId },
        );
        if (cancelled) return;
        if (!activated) alreadyFinishedAtRef.current = Date.now();
        // Mirror activation locally so this device's search/profile sees it
        // immediately (user.finalize emits no sync event).
        await infra.db.execute(`UPDATE users SET is_active = 1, updated_at = ? WHERE user_id = ?`, [
          new Date().toISOString(),
          userId,
        ]);
        infra.emitter.emit("users_changed", { userId });
        // What waited on it goes now, not when its 30-second wait runs out.
        const { updated } = await infra.outboxRepo.releaseWaiting({
          reason: ACCOUNT_UNFINISHED_CODE,
        });
        logger.info("account.activation.finalized", { userId, why, released: updated });
        finalized = true;
        infra.outboxFlusher.kick();
      } catch (err) {
        // Surfaced, not swallowed — asked again at the next refusal or boot.
        logger.warn("account.activation.failed", {
          why,
          err: err instanceof Error ? err.message : String(err),
        });
      } finally {
        if (runningRef.current === userId) runningRef.current = null;
      }
      // A write refused while finalize ran was deferred after the release
      // above: release it too, rather than let it wait its 30 seconds.
      if (finalized && refusedMeanwhileRef.current && !cancelled) {
        refusedMeanwhileRef.current = false;
        await infra.outboxRepo.releaseWaiting({ reason: ACCOUNT_UNFINISHED_CODE });
        infra.outboxFlusher.kick();
      }
    };

    void (async () => {
      try {
        const user = await infra.userRepo.findById(userId);
        if (cancelled) return;
        // No local row yet is not "finished": the server's refusal is the
        // signal for that case.
        if (user && Number(user.is_active) !== 1) {
          await finalize("boot");
        } else if (user) {
          // Finished by the flow's own finalize: what onboarding wrote and the
          // server refused goes now, not when its 30-second wait runs out.
          const { updated } = await infra.outboxRepo.releaseWaiting({
            reason: ACCOUNT_UNFINISHED_CODE,
          });
          if (cancelled) return;
          if (updated > 0) {
            logger.info("account.activation.released", { userId, released: updated });
            infra.outboxFlusher.kick();
          }
        }
      } catch (err) {
        logger.warn("account.activation.failed", {
          why: "boot",
          err: err instanceof Error ? err.message : String(err),
        });
      }
    })();

    const off = infra.emitter.on(ACCOUNT_UNFINISHED, () => void finalize("refused"));
    return () => {
      cancelled = true;
      off();
    };
  }, [userId, ready, infra]);
}
