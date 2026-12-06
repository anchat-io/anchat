/**
 * The review a `DEVICE_REVOKED` refusal owes at once.
 *
 * The router refuses every call of a device its account removed, and that word
 * is a SUSPICION: the fact is our own roster (`self_revoked_at`), recorded by
 * the review of the roster the server serves (`refreshOwnRoster`). Recorded, the
 * roster topic fires and the device quiesces (`quiesceIfRemoved`). The gateway
 * cuts the socket about seven seconds after it starts refusing, and a removed
 * device can no longer fetch the roster after that. So the review is a race the
 * refusal starts, and it must not wait for anything.
 *
 * It used to go through the sender-trust refresher, whose 30 s cooldown (made
 * against a forgery asking in a loop) held it back whenever any review of the
 * own account had run in the 30 s before: a device approving another one asks
 * for exactly that review, and a removal follows it within seconds (refused at 13:22:09, due at 13:22:29, cut at 13:22:16). The cooldown is
 * right for a peer's roster and wrong for this question, so this one does not
 * share it.
 *
 * One review per refusal burst: many calls are refused together, and they join
 * the review running. A review that found the roster still listing this device
 * is the server and this device disagreeing, which is its own fact (said by
 * name) and holds the next review off for a while, so a lasting disagreement is
 * not a review at round-trip rate. A review that FAILED says nothing about the
 * roster: it throws to the caller, holds nothing off, and the next refusal asks
 * again.
 */

import { logger } from "@/infrastructure/logger";
import type { ThisDeviceStop } from "@/infrastructure/crypto/deviceRemoved";

/** After a review that left the device listed, how long before another is made. */
export const REVOKED_REVIEW_HOLD_MS = 30_000;

interface RevokedRosterReviewDeps {
  /** Fetch the account's roster from the server, verify it and record what it says. */
  review: () => Promise<void>;
  /** Whether the roster this device holds now records it as stopped. Fresh read. */
  stopOf: () => Promise<ThisDeviceStop | null>;
  now: () => number;
}

interface RevokedRosterReview {
  /** Resolves when the review this refusal belongs to has finished; rejects when it failed. */
  onRefusal(): Promise<void>;
}

export function makeRevokedRosterReview(deps: RevokedRosterReviewDeps): RevokedRosterReview {
  let running: Promise<void> | null = null;
  /** When the last review ended with this device still listed, or null. */
  let leftListedAt: number | null = null;

  const runOnce = async (): Promise<void> => {
    await deps.review();
    const stop = await deps.stopOf();
    if (stop) {
      leftListedAt = null;
      return;
    }
    leftListedAt = deps.now();
    logger.warn("device.revoked_review_still_listed", { holdMs: REVOKED_REVIEW_HOLD_MS });
  };

  return {
    onRefusal(): Promise<void> {
      if (running) return running;
      if (leftListedAt !== null && deps.now() - leftListedAt < REVOKED_REVIEW_HOLD_MS) {
        logger.debug("device.revoked_review_held", {});
        return Promise.resolve();
      }
      running = runOnce().finally(() => {
        running = null;
      });
      return running;
    },
  };
}
