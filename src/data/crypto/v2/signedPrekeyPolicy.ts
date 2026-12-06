/**
 * How long a signed prekey serves and how long a retired one still opens
 * bootstraps.
 *
 * LOCKED: rotate daily, grace 24 hours. The grace is the load-bearing
 * half: a long one defeats the rotation it accompanies (a stolen pair stays
 * usable for the day it served plus the grace), so it covers only the gap
 * between a sender fetching a bundle and sending the handshake.
 *
 * Two clocks are NOT this module's business: the grace starts at the SERVER's
 * acceptance of the successor, on the server's clock, and a pair's age is read
 * off `ServerClock` — never the phone's own.
 */

const HOUR_MS = 60 * 60 * 1000;

export interface SignedPrekeyPolicy {
  /** A pair serves this long, from the server's acceptance of it, before the next is drawn. */
  rotationPeriodMs: number;
  /** A retired pair opens bootstraps this long after the server accepted its successor. */
  graceMs: number;
  /**
   * A rotation NOT due on the clock — drawn because the bundle the server
   * serves for this device is not ours — happens at most this often.
   */
  forcedIntervalMs: number;
}

export const PRODUCTION_SPK_POLICY: SignedPrekeyPolicy = {
  rotationPeriodMs: 24 * HOUR_MS,
  graceMs: 24 * HOUR_MS,
  forcedIntervalMs: HOUR_MS,
};

/**
 * The shortest value a development build may set: long enough that a rotation
 * and a purge are separate events the owner can watch, short enough to see both
 * in a sitting. Below it a rotation would race its own publish.
 */
export const MIN_DEV_SPK_MS = 2 * 60 * 1000;

/**
 * The production policy, with the two durations a DEVELOPMENT build may
 * lower so the owner can force a rotation on a device. `null` keeps the
 * production value. Only a build that SET them is affected, and the build of a
 * production variant cannot set them (`scripts/dev-overrides-guard.cjs`, run by
 * `app.config.js`).
 */
export function signedPrekeyPolicy(dev: {
  rotationPeriodMs: number | null;
  graceMs: number | null;
}): SignedPrekeyPolicy {
  return {
    ...PRODUCTION_SPK_POLICY,
    rotationPeriodMs: dev.rotationPeriodMs ?? PRODUCTION_SPK_POLICY.rotationPeriodMs,
    graceMs: dev.graceMs ?? PRODUCTION_SPK_POLICY.graceMs,
  };
}
