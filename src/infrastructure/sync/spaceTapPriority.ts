/**
 * Serving a Space push tap: read the account feed first, measure tap → live.
 *
 * `space.started` reaches a member on `user/<uid>/feed`, and the local Space row
 * it writes is the only thing that says "live". The pull of that topic is one
 * step among the connect-time catch-up work, behind the owed queue and the
 * device mail; a tap that opens the group must not wait for them.
 */
import { logger } from "@/infrastructure/logger";
import { isSpaceLive } from "@/data/repositories/SpaceRepository";
import type { JobScope } from "@/infrastructure/infraLifetime";
import type { SpaceTap } from "@/shared/spaceTapRequest";
import type { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";

type Infra = ReturnType<typeof getLocalFirstInfra>;

/**
 * Pull the account feed ahead of the other catch-up work, and log
 * `space.tap_to_live` once, when the Space shows live locally. The pull is
 * issued before this function awaits anything, so it is on the wire ahead of
 * the drains a connect starts after it. Returns the watcher's disposer: the
 * watch ends at the first live reading, at the next tap, or at teardown. No
 * timer: the fact it waits for is the Space row's own change event.
 */
export function serveSpaceTap(infra: Infra, tap: SpaceTap, jobs: JobScope): () => void {
  const userId = infra.selfUserId();
  if (!userId) {
    logger.warn("space.tap_no_account", { conversationId: tap.conversationId });
    return () => undefined;
  }
  // A tap for another account of this device (the account switched between the
  // tap and its serving) must not pull this account's feed or time its Space.
  if (tap.accountId !== userId) {
    logger.info("space.tap_other_account", { conversationId: tap.conversationId });
    return () => undefined;
  }
  jobs.run(
    "space_tap.feed_first",
    () => infra.syncEngine.prioritizeTopic(`user/${userId}/feed`),
    (err: unknown) =>
      logger.warn("space.tap_feed_pull_failed", {
        error: err instanceof Error ? err.message : String(err),
      }),
  );
  return watchUntilLive(infra, tap, jobs);
}

function watchUntilLive(infra: Infra, tap: SpaceTap, jobs: JobScope): () => void {
  let done = false;
  let off: () => void = () => undefined;
  const dispose = () => {
    done = true;
    off();
  };
  const check = async (alreadyLive: boolean) => {
    const space = await infra.spaceRepo.findOpenByConversation(tap.conversationId);
    if (done || !space || !isSpaceLive(space, new Date().toISOString())) return;
    // Set before logging: two readings racing past the await log once.
    dispose();
    logger.info("space.tap_to_live", {
      ms: Date.now() - tap.tappedAtMs,
      already_live: alreadyLive,
    });
  };
  const report = (err: unknown) =>
    logger.warn("space.tap_live_check_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  off = infra.emitter.on(`spaces_changed:${tap.conversationId}`, () =>
    jobs.run("space_tap.live_check", () => check(false), report),
  );
  jobs.run("space_tap.live_check", () => check(true), report);
  return dispose;
}
