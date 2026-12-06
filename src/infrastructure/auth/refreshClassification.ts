/**
 * What a failed tier-1 refresh (`/v1/auth/refresh`) means for JwtSessionManager:
 * retry the refresh later (the gateway never answered), or sign in again
 * (tier 2). Pure, so the decision is held by a spec without the manager's
 * runtime (tests/specs/device-bound-session.test.ts).
 */

import {
  TIER1_MAX_TRANSIENT_RETRIES,
  TIER1_RETRY_BASE_MS,
  TIER1_RETRY_CAP_MS,
} from "@/infrastructure/auth/jwtSessionTypes";

// HTTP statuses on /v1/auth/refresh that mean "gateway temporarily unable
// to answer", not "identity rejected". 0 is the SDK's network-failure /
// timeout marker: @orama-network/orama's http layer normalizes EVERY transport
// failure into a typed SDKError with httpStatus 0 (code NETWORK_ERROR for a
// fetch reject, TIMEOUT for an aborted request) — so 0 is the live transient
// signal, not a hypothetical. 500 is deliberately absent: a persistent
// refresh 500 is a real server bug where SIWE (a different endpoint) may
// still work.
const TIER1_TRANSIENT_STATUSES = new Set([0, 408, 429, 502, 503, 504]);

/**
 * True iff the tier-1 refresh error is a transient gateway/network
 * condition — the gateway never issued an auth verdict. The SDK throws a
 * typed SDKError on every refresh transport failure, carrying a numeric
 * httpStatus (network reject / timeout → 0, gateway 5xx/429 → that status),
 * so classification is by httpStatus — a 401/403 is a real verdict and is NOT
 * transient. (The SDK renames its own timeout AbortError to a typed
 * SDKError{httpStatus:0} before it leaves the http layer, so there is no raw
 * AbortError to catch by name.) The SDK's pre-flight Errors ("no refresh
 * token in storage", "server returned no access_token") carry no httpStatus
 * and intentionally fall through to SIWE.
 *
 * A device failure is never transient, whatever its status: the
 * SDK says DEVICE_PROOF_REQUIRED with httpStatus 0 when a device-bound session
 * has no key on this install to prove it with — the same 0 as a network
 * failure, which is why the code is read first. Retrying cannot grow a key
 * back; a sign-in binds a new one.
 */
export function isTransientTier1Error(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { httpStatus?: unknown; code?: unknown };
  if (typeof e.code === "string" && e.code.startsWith("DEVICE_")) return false;
  return typeof e.httpStatus === "number" && TIER1_TRANSIENT_STATUSES.has(e.httpStatus);
}

/**
 * Server retry hint in ms, if the 503 envelope carries one. The SDK drops
 * response headers (so the Retry-After HEADER is unreachable), but it
 * preserves the parsed error body as SDKError.details — the canonical
 * envelope puts retry_after (seconds) there, either top-level or under
 * error. Clamped to [1s, 60s] (a sub-second hint must not defeat the
 * backoff mid-restart); null when absent/garbage.
 */
function refreshRetryAfterMs(err: unknown): number | null {
  const details = (err as { details?: unknown })?.details;
  if (!details || typeof details !== "object") return null;
  const d = details as { retry_after?: unknown; error?: { retry_after?: unknown } };
  const raw = d.retry_after ?? d.error?.retry_after;
  const seconds =
    typeof raw === "number" ? raw : typeof raw === "string" ? Number.parseInt(raw, 10) : NaN;
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.min(Math.max(seconds, 1), 60) * 1000;
}

type Tier1FailurePlan =
  | { kind: "fall_through" }
  | { kind: "retry"; attempt: number; delayMs: number; hinted: number | null }
  | { kind: "exhausted" };

/**
 * What a failed tier-1 attempt means next (moved out of JwtSessionManager
 * unchanged). `retry` schedules a bounded tier-1 retry; `exhausted`
 * schedules none; `fall_through` goes on to tier 2.
 *
 * Gateway temporarily unreachable (rolling restart: 503 + Retry-After since
 * gateway 0.122.48, or a network-level failure): the identity was never rejected,
 * so SIWE is NOT woken — it targets the same unreachable gateway, and on a
 * VoIP-woken locked device it dead-ends the machine in wallet_locked.
 *
 * Retries exhausted: no new deadline; the reactive 401 path (requestRefresh from
 * WsRpcClient/authRpc/the SDK) keeps trying tier-1 on demand and the first
 * post-outage success resets the counter. While the JWT is still valid the
 * normal evaluate flow may keep scheduling at the 10s floor — bounded by JWT exp
 * (<= ~6 fires in the final minute), then the wait states stop it; this is NOT
 * the unbounded hammering class seen in the field.
 */
export function planTier1Failure(err: unknown, attemptsSoFar: number): Tier1FailurePlan {
  if (!isTransientTier1Error(err)) return { kind: "fall_through" };
  if (attemptsSoFar >= TIER1_MAX_TRANSIENT_RETRIES) return { kind: "exhausted" };
  const attempt = attemptsSoFar + 1;
  const hinted = refreshRetryAfterMs(err);
  const delayMs = hinted ?? Math.min(TIER1_RETRY_BASE_MS * 2 ** (attempt - 1), TIER1_RETRY_CAP_MS);
  return { kind: "retry", attempt, delayMs, hinted };
}
