/**
 * The server's `retry_after`, honoured by every group-log call.
 *
 * With every phone of a test on one Wi-Fi address the gateway's limiter answered the
 * group-log calls `RATE_LIMITED` (`rate limit exceeded (scope=per_ip, retry_after=…)`), and
 * the callers asked again on their own schedule — a daily pass went straight on to the next
 * group, a wallet issuance to the next batch — so the limit was hit again and again. The
 * refusal names the wait; it is now waited out:
 *
 * - A refusal is named once, where the call's failure is read (`glogRateLimitOf`): the
 *   envelope's `retry_after` (seconds, a float from the gateway, whole seconds from a
 *   function's own budget) and its scope or reason.
 * - `honouringRetryAfter` sends THE SAME request again after that wait — nothing landed, so
 *   nothing differs — at most `GLOG_RATE_LIMIT_MAX_WAITS` times and `GLOG_RATE_LIMIT_TOTAL_MS`
 *   in all, each wait said by name (`glog.rate_limited`). The bounds are `gateway-read.cjs`'s
 *   (5 waits, 180 s), the reader every script that calls a gateway already shares.
 * - A wait it will not sit through (one longer than `GLOG_RATE_LIMIT_WAIT_CAP_MS` — a function's
 *   day budget — none named, or the bounds spent) is handed back to the caller as
 *   `GlogRateLimitedError` with the server's wait, and said so (`glog.rate_limit_handed_back`):
 *   the write loop defers its row by it without spending an attempt.
 */

import { logger } from "@/infrastructure/logger";
import { GlogRateLimitedError } from "./transport";

/** The most waits one call sits through. */
export const GLOG_RATE_LIMIT_MAX_WAITS = 5;
/** The longest single wait one call sits through; a longer one is the caller's to schedule. */
export const GLOG_RATE_LIMIT_WAIT_CAP_MS = 30_000;
/** The most one call waits in all. */
export const GLOG_RATE_LIMIT_TOTAL_MS = 180_000;

const SCOPE = /scope=([a-z_]+)/;

/**
 * `err` as a rate-limit refusal of `fn`, or null when it is not one. Reads both shapes a
 * refusal arrives in (`AuthRpcError` and `RpcError` carry `code`, `message`, `details`).
 */
export function glogRateLimitOf(fn: string, err: unknown): GlogRateLimitedError | null {
  if (err instanceof GlogRateLimitedError) return err;
  if (typeof err !== "object" || err === null) return null;
  const e = err as { code?: unknown; message?: unknown; details?: unknown };
  if (e.code !== "RATE_LIMITED") return null;
  const message = typeof e.message === "string" ? e.message : "";
  const details =
    typeof e.details === "object" && e.details !== null
      ? (e.details as Record<string, unknown>)
      : {};
  const seconds = details.retry_after;
  const retryAfterMs =
    typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0
      ? Math.ceil(seconds * 1000)
      : null;
  const limit =
    typeof details.reason === "string" ? details.reason : (SCOPE.exec(message)?.[1] ?? null);
  return new GlogRateLimitedError(fn, retryAfterMs, limit, message);
}

/**
 * `send()`, sent again after each rate-limit refusal's own wait while the bounds allow; any
 * other failure, and a refusal past them, is thrown as `rateLimitOf` reads it (a refusal the
 * caller must schedule is a `GlogRateLimitedError`, everything else unchanged).
 */
export async function honouringRetryAfter<T>(
  fn: string,
  send: () => Promise<T>,
  sleep: (ms: number) => Promise<void>,
  rethrow: (err: unknown, limited: GlogRateLimitedError) => unknown = (_e, limited) => limited,
): Promise<T> {
  let waits = 0;
  let waitedMs = 0;
  for (;;) {
    try {
      return await send();
    } catch (err) {
      const limited = glogRateLimitOf(fn, err);
      if (!limited) throw err;
      const wait = limited.retryAfterMs;
      if (
        wait === null ||
        wait > GLOG_RATE_LIMIT_WAIT_CAP_MS ||
        waits >= GLOG_RATE_LIMIT_MAX_WAITS ||
        waitedMs + wait > GLOG_RATE_LIMIT_TOTAL_MS
      ) {
        logger.warn("glog.rate_limit_handed_back", {
          fn,
          limit: limited.limit,
          retry_after_ms: wait,
          waits,
          waited_ms: waitedMs,
        });
        throw rethrow(err, limited);
      }
      waits++;
      waitedMs += wait;
      logger.warn("glog.rate_limited", {
        fn,
        limit: limited.limit,
        retry_after_ms: wait,
        wait: waits,
      });
      await sleep(wait);
    }
  }
}
