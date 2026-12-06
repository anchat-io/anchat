/**
 * What the session manager reports and how often it retries (moved out of
 * JwtSessionManager unchanged: that file was far over its length cap).
 */

import type { OwedFact, WalletFact } from "@/infrastructure/auth/walletHandle";

export type SessionState =
  "idle" | "scheduled" | "firing" | "wallet_locked" | "wallet_not_ready" | "expired_wait";

export interface Diagnostics {
  state: SessionState;
  tier1Failures: number;
  lastTier1At: number | null;
  lastTier1Error: string | null;
  tier2Failures: number;
  lastTier2At: number | null;
  lastTier2Error: string | null;
  lastRefreshAt: number | null;
  lastRefreshSuccess: boolean | null;
  lastTransitionReason: string;
  // Consecutive runRefresh deferrals due to ConnectionLayer not being
  // initialized yet (cold-boot race). Resets to 0 on the next tier-1 success.
  // A value that keeps climbing across cold starts = a wedged setup sequence
  // (the leading suspect for the stuck-Reconnecting-on-GrapheneOS report).
  deferrals: number;
  lastDeferralAt: number | null;
  // What the wallet is RIGHT NOW (read live, not remembered), and
  // which wallet fact a refresh is waiting on (null = none is waiting). Two
  // different facts: a wallet that is ready can still have a refresh waiting
  // for the moment it became so.
  walletFact: WalletFact;
  refreshBlockedOnWallet: OwedFact | null;
  // Tier 1 needs a refresh token this install holds for this account. Whether
  // it does is its own fact — not a failure of tier 1, which was never asked.
  lastTier1Skipped: "no_refresh_token" | null;
}

// Fire refresh 60s before exp; floor at 10s to absorb clock skew. Wallet
// JWTs are 15min, so a fresh JWT triggers refresh ~14min later.
export const SCHEDULE_LEAD_MS = 60_000;
export const SCHEDULE_FLOOR_MS = 10_000;

// Tier-1 transient retry: the SDK's HttpClient already retries
// 503/502/504/429/408 internally 3× (1s/2s/3s linear) before the error
// surfaces here, so each surfaced failure already represents ~6s of in-SDK
// retrying. Up to 5 retries at 5s→30s exponential backoff cover a ~90s
// gateway rolling-restart window without ever waking SIWE. The attempt
// budget is shared with reactive requestRefresh callers (401 paths, WS
// reconnect) — under reactive pressure the ladder can exhaust sooner; the
// reactive cadence then carries recovery and the first post-outage success
// resets the counter.
export const TIER1_MAX_TRANSIENT_RETRIES = 5;
export const TIER1_RETRY_BASE_MS = 5_000;
export const TIER1_RETRY_CAP_MS = 30_000;
