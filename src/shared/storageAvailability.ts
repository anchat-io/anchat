/**
 * What a refused download says about the stored file: not there YET, or not there
 * at all.
 *
 * A voice memo was downloaded by its recipient moments after it was stored, and
 * the gateway answered a 404 whose words were "was pinned moments ago and is not
 * yet visible on this node; retry shortly", or an `SDKError` "the storage cluster
 * could not be reached to locate this content". Both are the network still
 * carrying a file that exists. Every 404 used to be read as the file's release,
 * so the row was marked `unpinned_at` and the bubble said "No longer
 * stored" for good, on a file a few seconds later anyone could have read.
 *
 * The SDK (0.4.7) gives these answers no code of their own: the 404 is a
 * `NotFoundError` with the generic `NOT_FOUND`/`HTTP_404`, and the gateway sets no
 * `retryable` on it. So the gateway's own words are matched, conservatively (each
 * phrase names a wait, none can be said of a file that is gone), beside the
 * `retryable` verdict and the statuses that mean "ask again". An Orama ticket asks
 * for a distinct retryable status; when it lands, its code joins `retryable` here.
 */

import { isTransportDown } from "@/shared/transportDown";

/** The gateway's words for content stored but not yet served by the node asked. */
const NOT_YET_VISIBLE = /not yet visible|pinned moments ago|retry shortly/i;
/** The gateway's words for a cluster it could not ask where the content is. */
const CLUSTER_UNREACHABLE = /could not be reached/i;
/** Busy (every cap at its bound), a gateway that could not reach its upstream. */
const ASK_AGAIN_STATUSES: ReadonlySet<number> = new Set([429, 502, 503, 504]);

interface StorageAnswer {
  httpStatus?: unknown;
  message?: unknown;
  retryable?: unknown;
}

/**
 * The storage answered, and the answer is a wait: the file is there, or may be,
 * and a later ask can succeed. Never the file's release. A transfer the
 * connection could not carry is not this: it waits for the connection
 * (`isTransportDown`), not for the network.
 */
export function isStorageNotYetAvailable(err: unknown): boolean {
  if (err === null || typeof err !== "object" || isTransportDown(err)) return false;
  const answer = err as StorageAnswer;
  if (typeof answer.httpStatus !== "number") return false;
  const message = typeof answer.message === "string" ? answer.message : "";
  // The words first: a gateway that marks every refusal `retryable: false` must
  // not turn "retry shortly" into a release.
  if (NOT_YET_VISIBLE.test(message) || CLUSTER_UNREACHABLE.test(message)) return true;
  if (answer.retryable === true) return true;
  return ASK_AGAIN_STATUSES.has(answer.httpStatus);
}

/**
 * The storage answered that the content does not exist (HTTP 404), and not that
 * it is on its way: the one answer that is a DM file's release.
 */
export function isStorageNotFound(err: unknown): boolean {
  return (err as StorageAnswer | null)?.httpStatus === 404 && !isStorageNotYetAvailable(err);
}

/**
 * The waits between the attempts of a download the storage answered with a wait:
 * five attempts over about thirty seconds, which is what a fresh pin took to
 * reach the other nodes on devnet, and short enough that a bubble is not
 * left loading for long when the network really is down.
 */
export const NOT_YET_AVAILABLE_DELAYS_MS: readonly number[] = [2_000, 4_000, 8_000, 16_000];

export interface NotYetAvailableRetry {
  delaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  /** Each wait, before it is waited: the attempt that failed (1-based) and the wait. */
  onWait?: (err: unknown, attempt: number, delayMs: number) => void;
}

const realSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * `attempt`, asked again after each wait while the storage answers with a wait
 * (`isStorageNotYetAvailable`). Any other failure is thrown at once; the last
 * wait's failure is thrown as it came once the waits are spent, so the caller
 * classifies it (`not_yet_available`, tried again on a tap or a reconnect).
 */
export async function retryWhileNotYetAvailable<T>(
  attempt: () => Promise<T>,
  options: NotYetAvailableRetry = {},
): Promise<T> {
  const delays = options.delaysMs ?? NOT_YET_AVAILABLE_DELAYS_MS;
  const sleep = options.sleep ?? realSleep;
  for (let i = 0; ; i++) {
    try {
      return await attempt();
    } catch (err) {
      if (i >= delays.length || !isStorageNotYetAvailable(err)) throw err;
      options.onWait?.(err, i + 1, delays[i]);
      await sleep(delays[i]);
    }
  }
}
