/**
 * How long the things a device publishes about itself stay good.
 *
 * TWO KINDS OF NUMBER, AND THEY ARE KEPT APART
 *
 *   - the protocol's BOUNDS, which every verifier holds every link to (TS and
 *     Go alike, through the shared vectors): a credential lives at most
 *     `CREDENTIAL_TTL_MS`, a roster link at most `ROSTER_TTL_MS`;
 *   - the POLICY a builder chooses inside them: how long the credentials and
 *     links THIS build mints actually last, and when it renews them.
 *
 * Verifiers check `≤`, never `=`, so a development build can mint short-lived
 * credentials (to watch a companion lapse without waiting 90 days) and every
 * other build, and the server, still accepts them.
 */

import { formatStrictTime, parseStrictTime } from "./strictTime";
import { WIRE_MAX_DEVICES_PER_ACCOUNT } from "./wireSizes.gen";

/**
 * Protocol bound: no roster lists more ACTIVE devices than this (decision
 * At most 5). The fact lives once, in `wireSizes.json`, where the functions read it
 * too (`oh.WireMaxDevicesPerAccount`); a verifier refuses a link past it as
 * `device-limit`, and every fan-out is sized by it.
 */
export const MAX_DEVICES_PER_ACCOUNT = WIRE_MAX_DEVICES_PER_ACCOUNT;

/** Protocol bound: no credential window is longer. Long enough not to churn, short enough to be a bound. */
export const CREDENTIAL_TTL_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * Protocol bound: no roster link is good for longer. Shorter than the
 * credential on purpose: a stalled roster is how revocation suppression looks
 * from the outside, so the window is how often a peer starts warning.
 */
export const ROSTER_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * How far past `issued_at + CREDENTIAL_TTL_MS` a listed credential's window
 * may reach. A device mints its credential on its own (server-corrected) clock
 * before the link that lists it is signed, a moment later and by another
 * device; the two clocks agree to within this.
 */
export const CREDENTIAL_WINDOW_SKEW_MS = 5 * 60 * 1000;

/**
 * How far past its own server time a verifier accepts a link's `issued_at` — the bound the server applies too (`IssuedAtFutureSkewMs`). A
 * link dated later is judged again later, never accepted now.
 */
export const ISSUED_AT_FUTURE_SKEW_MS = 5 * 60 * 1000;

/**
 * The most a device trusts its measured offset to the server's clock. A
 * device whose clock is further out than this is wrong, and a link signed on a
 * wrong clock is one the server refuses (or, refused nowhere, one that lies
 * about when it was made).
 */
export const MAX_SERVER_OFFSET_MS = 24 * 60 * 60 * 1000;

/** The policy this build mints with. */
export interface LifetimePolicy {
  /** How long a credential this build mints is valid. ≤ CREDENTIAL_TTL_MS. */
  credentialLifetimeMs: number;
  /** How long a roster link this build signs is good for. ≤ ROSTER_TTL_MS. */
  rosterLifetimeMs: number;
  /**
   * The step every time this build SIGNS is rounded down to — a link's
   * `issued_at`, and so a credential's `created_at`, a renewal's window and a
   * revocation's date.
   *
   * WHY. Any signed-in caller may fetch any account's chain (`roster.chain`):
   * a sender has to verify a recipient's devices. A renewal is built only while
   * its owner has the app open, about once a month per device, so a time to
   * the millisecond told anyone who asked when that person had that phone in
   * their hand. Rounded to the day, a link says only which day.
   */
  signedTimeQuantumMs: number;
}

/** One day: what a production build's signed times are rounded down to. */
const SIGNED_TIME_QUANTUM_MS = 24 * 60 * 60 * 1000;

/**
 * The one invariant the day rounding rests on: a credential's
 * lifetime is a whole number of rounding steps. Every window then starts and
 * ends on the step grid — `created_at` rounded down, plus a whole number of
 * steps — so "valid at the rounded-down `issued_at`" and "valid at the moment
 * it was really signed" are the same answer, and rounding gives a lapsed
 * device no authority at all. A policy off the grid would quietly hand it up
 * to one step: refused here, at the policy, before anything is signed.
 */
export function assertPolicyOnGrid(policy: LifetimePolicy): LifetimePolicy {
  const q = policy.signedTimeQuantumMs;
  if (!Number.isInteger(q) || q < 1 || policy.credentialLifetimeMs % q !== 0) {
    throw new Error(
      `rosterPolicy: a ${policy.credentialLifetimeMs} ms lifetime is not a whole number of ${q} ms steps`,
    );
  }
  return policy;
}

export const PRODUCTION_POLICY: LifetimePolicy = {
  credentialLifetimeMs: CREDENTIAL_TTL_MS,
  rosterLifetimeMs: ROSTER_TTL_MS,
  signedTimeQuantumMs: SIGNED_TIME_QUANTUM_MS,
};

/**
 * Renew a credential once it is older than a third of its lifetime: a device
 * in use is renewed with two thirds (60 of 90 days) still to run, so missing
 * a month never costs it its place.
 */
export function renewalDue(
  policy: LifetimePolicy,
  credentialCreatedAtMs: number,
  nowMs: number,
): boolean {
  return nowMs - credentialCreatedAtMs >= policy.credentialLifetimeMs / 3;
}

/**
 * Refresh a roster link within the last quarter of its life (7 of 30 days).
 * Scaled with the lifetime, so a short development lifetime refreshes in step.
 */
export function rosterRefreshDue(
  policy: LifetimePolicy,
  rosterExpiresAtMs: number,
  nowMs: number,
): boolean {
  return rosterExpiresAtMs - nowMs < (policy.rosterLifetimeMs * 7) / 30;
}

/**
 * When to warn the owner that this device will lapse: 14 and 3 days before
 * the credential runs out (scaled with the lifetime). Local notifications,
 * scheduled when the credential is minted — the device that lapses is exactly
 * the one that is not being opened.
 */
export function lapseWarningTimes(policy: LifetimePolicy, credentialExpiresAtMs: number): number[] {
  const scale = policy.credentialLifetimeMs / CREDENTIAL_TTL_MS;
  const day = 24 * 60 * 60 * 1000;
  return [14 * day * scale, 3 * day * scale].map(before => credentialExpiresAtMs - before);
}

/**
 * Is a credential minted on another phone dated past what an honest phone
 * could have dated it — later than server time `nowMs` plus one signing step
 * and the skew? An approval must be signed no earlier than the
 * credential allows (`notBeforeListing`), so such a credential could only be
 * listed by a link dated in the future, which the server refuses. Refused when
 * the request is judged, before a code is shown.
 */
export function credentialDatedAhead(
  credExpiresAt: string,
  nowMs: number,
  quantumMs: number,
): boolean {
  const minted = parseStrictTime(credExpiresAt, "cred_expires_at") - CREDENTIAL_TTL_MS;
  return minted > nowMs + quantumMs + CREDENTIAL_WINDOW_SKEW_MS;
}

/**
 * The earliest `issued_at` a link may carry to list a credential minted on
 * ANOTHER phone: every verifier refuses a credential reaching past
 * `issued_at + CREDENTIAL_TTL_MS` (+ skew), and the two phones each dated their
 * part to their own measure of the server, rounded to the day — so across
 * midnight the approver's day can be the one before the credential's. Measured
 * against the PROTOCOL bound, never this build's lifetime: an approver on a
 * shorter-lived build must not date a link past the server's present. Never earlier than `headIssuedAt`.
 */
export function notBeforeListing(headIssuedAt: string, credExpiresAt: string): string {
  const minted = parseStrictTime(credExpiresAt, "cred_expires_at") - CREDENTIAL_TTL_MS;
  return minted > parseStrictTime(headIssuedAt, "issued_at")
    ? formatStrictTime(minted)
    : headIssuedAt;
}
