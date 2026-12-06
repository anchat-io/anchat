/**
 * What asks for presence, and when.
 *
 * The triggers that used to sit inside `usePresenceManager` — foreground,
 * heartbeat, reconnect, the lock coming down or going up — live here so the rule
 * they share can run without a renderer. Every trigger only REQUESTS a status
 * from the account's coalescer; none sends.
 *
 * ONLINE is asked for only when `onlineVerdict` says the device may show its
 * account online (presenceGate.ts): in front, not behind App Lock, not Ghost
 * Trail. The foreground request, the heartbeat and the reconnect reassert all
 * read that one answer. The lock itself is a trigger too:
 *
 *   - it comes down on an open session (re-lock, manual lock, an account switch)
 *     → OFFLINE, urgent: the owner must stop looking present NOW, and an OFFLINE
 *     is never skipped as "already held";
 *   - it is passed → ONLINE, if the device is in front and not Ghost Trail.
 *
 * Going to the background stays an urgent OFFLINE whatever the lock says.
 */

import { logger } from "@/infrastructure/logger";
import type { PresenceRequestOptions, PresenceStatus } from "@/shared/presenceCoalescer";
import {
  onlineVerdict,
  standingAllowsOnline,
  type LockStanding,
  type LockStandingListener,
} from "@/shared/presenceGate";

interface PresenceLifecycleDeps {
  presence: { request(status: PresenceStatus, options?: PresenceRequestOptions): void };
  standing: { get(): LockStanding; subscribe(listener: LockStandingListener): () => void };
  /** The app is in front RIGHT NOW. */
  foreground: () => boolean;
  incognito: boolean;
}

type PresenceTrigger = "initial" | "foreground" | "heartbeat" | "reconnect" | "standing_allows";

export class PresenceLifecycle {
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly deps: PresenceLifecycleDeps) {}

  /** Ask for the first status from where the app is now, and follow the lock. */
  start(): void {
    this.unsubscribe = this.deps.standing.subscribe((previous, next) =>
      this.lockStandingChanged(previous, next),
    );
    this.askOnline("initial", {}, this.deps.foreground());
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** The app came to the front. */
  foregrounded(): void {
    this.askOnline("foreground", {}, true);
  }

  /**
   * The app went to the background: clear presence IMMEDIATELY. Urgent: the settle window plus waitForClientReady race iOS JS
   * suspension, so a late OFFLINE never lands and the peer keeps seeing us
   * online until the gateway's disconnect hook or the 90 s TTL.
   * Background is a definitive, infrequent edge; the lock does not matter to it.
   */
  backgrounded(): void {
    this.deps.presence.request("OFFLINE", { urgent: true });
  }

  /** Refreshes what peers hold; a device that may not show online says nothing. */
  heartbeat(): void {
    this.askOnline("heartbeat", { reassert: true }, this.deps.foreground());
  }

  /**
   * A new gateway socket: what peers held died with the old one. A reassert, so
   * the coalescer does not take "ONLINE was already delivered" as an answer.
   */
  reconnected(): void {
    this.askOnline("reconnect", { reassert: true }, this.deps.foreground());
  }

  private lockStandingChanged(previous: LockStanding, next: LockStanding): void {
    const was = standingAllowsOnline(previous);
    const now = standingAllowsOnline(next);
    if (was && !now) {
      logger.info("presence.lock_standing", { from: previous, to: next, action: "offline" });
      // Also when the lock lands on a return that sent no ONLINE: an OFFLINE is
      // never skipped as "already held", and what peers hold may predate what
      // this coalescer knows.
      this.deps.presence.request("OFFLINE", { urgent: true });
      return;
    }
    if (!was && now) {
      logger.info("presence.lock_standing", { from: previous, to: next, action: "online_if_may" });
      this.askOnline("standing_allows", {}, this.deps.foreground());
      return;
    }
    // locked <-> resolving, unlocked <-> no_lock: the answer did not change.
    logger.debug("presence.lock_standing", { from: previous, to: next, action: "none" });
  }

  private askOnline(
    trigger: PresenceTrigger,
    options: PresenceRequestOptions,
    foreground: boolean,
  ): void {
    const standing = this.deps.standing.get();
    const verdict = onlineVerdict({ foreground, incognito: this.deps.incognito, standing });
    if (verdict.online) {
      this.deps.presence.request("ONLINE", options);
      return;
    }
    // Only the lock's reasons are news: being in the background or Ghost Trail
    // withholding ONLINE was always so, and the heartbeat would repeat it forever.
    if (verdict.reason === "locked" || verdict.reason === "resolving") {
      logger.debug("presence.online_withheld", { trigger, reason: verdict.reason, standing });
    }
  }
}
