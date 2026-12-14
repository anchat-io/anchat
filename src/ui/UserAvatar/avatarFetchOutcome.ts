/**
 * How an avatar download ended, and what the avatar view does about it.
 * Pure, so the rule is pinned by a spec rather than by a device.
 *
 * Four outcomes, kept apart because they are waited out differently:
 *
 *   ready          the file is on disk: show it.
 *   needs_session  nothing could be presented to the gateway (nobody signed in,
 *                  as on the account picker, or no live JWT yet). Nothing is
 *                  wrong with the gateway and a timer cannot change the answer:
 *                  the view shows the initials and waits for the SESSION
 *                  (`refresh_succeeded`, the storage-ready epoch).
 *   no_account     no account is open: no directory to store into and no session
 *                  to ask with. Not a wait and not a failure: the view
 *                  draws the initials and does nothing else; opening an account
 *                  remounts what it shows.
 *   failed         the download itself failed. Two failures need two triggers,
 *                  told apart by `cause`:
 *                    connection  the connection was down: tried again when it
 *                                comes back, not on a clock.
 *                    gateway     the gateway failed while the connection was up
 *                                (a 504 on a cold CID, a timeout): a short
 *                                fixed backoff, then it waits for the next
 *                                connection transition like any other failure.
 *                    other       a refusal no wait changes (a 404, a bad key):
 *                                no timer, the connection transition only.
 *
 * They used to share one representation — a download that returned `null` — so
 * a refusal that cannot change was retried on the timer built for a slow
 * gateway: three identical refused requests per avatar, a spinner in front of
 * each.
 */

import type { ConnectionSource } from "@/shared/connectionRestored";

import { isSessionMissing } from "@/auth/sessionMissing";

/** Why a download failed — the fact that decides which trigger tries it again. */
export type FailureCause = "connection" | "gateway" | "other";

export type AvatarFetchOutcome =
  | { kind: "ready"; uri: string }
  | { kind: "needs_session" }
  | { kind: "no_account" }
  | { kind: "failed"; cause: FailureCause };

/** What the view holds once a download has not produced a file. */
export interface AvatarFailureView {
  /** The download failed: eligible for the retry on the connection coming back. */
  imageError: boolean;
  /** Waiting for a session: eligible for NO retry on the connection, only for the session itself. */
  awaitingSession: boolean;
  /** Why the download failed; null when the error is not a download's (a render failure) or there is none. */
  cause: FailureCause | null;
}

/** The shape of what a storage read throws: the SDK's typed errors and plain Errors alike. */
interface FailureFacts {
  code?: unknown;
  status?: unknown;
  httpStatus?: unknown;
  message?: unknown;
}

/** Codes the gateway answers with when IT is the one failing, whatever the connection. */
const GATEWAY_FAILURE_CODES = new Set([
  "TIMEOUT",
  // A timeout whose deadline passed while the app was suspended: no answer, as a timeout.
  "INTERRUPTED",
  "SERVER_ERROR",
  "SERVICE_UNAVAILABLE",
  "STORAGE_ERROR",
  "INVOKE_FAILED",
  "RATE_LIMITED",
  // A network error with the connection up: the request died on the way to a
  // gateway the app is connected to. Not the app being offline.
  "NETWORK_ERROR",
]);

/**
 * Why a download that did not produce a file failed. Pure: the
 * download's own error and the rpc connection's state AT THE MOMENT it failed
 * (`null` when there is none to ask: no account infra), nothing else.
 *
 *   connection  the connection was not up (`connectionState` is anything but
 *               `connected`), or the error says so (`NOT_CONNECTED`): offline is
 *               the reason, and only the connection coming back changes it.
 *   gateway     the connection was up and the gateway failed: a 5xx (by status,
 *               by `HTTP_5xx` code, or by the status the download reports in its
 *               message), a timeout, a network error on a live connection.
 *   other       anything else: a 404, a key that does not open the file. No
 *               wait changes it.
 *
 * The connection is judged first: a 504 that arrives as the socket drops is the
 * connection's failure, and retrying it on a clock is the guess this replaced.
 */
export function classifyFailure(err: unknown, connectionState: string | null): FailureCause {
  const facts: FailureFacts = typeof err === "object" && err !== null ? err : {};
  const code = typeof facts.code === "string" ? facts.code : null;
  if ((connectionState !== null && connectionState !== "connected") || code === "NOT_CONNECTED") {
    return "connection";
  }
  const status =
    typeof facts.httpStatus === "number"
      ? facts.httpStatus
      : typeof facts.status === "number"
        ? facts.status
        : null;
  const message = typeof facts.message === "string" ? facts.message : "";
  if (
    (status !== null && status >= 500) ||
    (code !== null && (/^HTTP_5\d\d$/.test(code) || GATEWAY_FAILURE_CODES.has(code))) ||
    /status 5\d\d\b/.test(message)
  ) {
    return "gateway";
  }
  return "other";
}

/** The outcome of a download that threw, given the connection's state when it did. */
export function outcomeOfFailure(
  err: unknown,
  connectionState: string | null,
): Exclude<AvatarFetchOutcome, { kind: "ready" }> {
  return isSessionMissing(err)
    ? { kind: "needs_session" }
    : { kind: "failed", cause: classifyFailure(err, connectionState) };
}

/**
 * The view state a not-ready outcome leaves behind. `no_account` leaves none of
 * the three: no error to retry, no session to wait for, so the initials stay.
 */
export function viewAfter(
  outcome: Exclude<AvatarFetchOutcome, { kind: "ready" }>,
): AvatarFailureView {
  return {
    imageError: outcome.kind === "failed",
    awaitingSession: outcome.kind === "needs_session",
    cause: outcome.kind === "failed" ? outcome.cause : null,
  };
}

/**
 * Whether a load's failure is the device being locked: the account's media key is not held
 * (`media.locked`, the gate's code), so the cache cannot be read yet. Not a failed download and
 * not a bad file: the avatar waits for the key and loads again when it is held, without a retry
 * that clears its cache. Judged by the gate's code, never by an error's text.
 */
export function waitsForMediaKey(err: unknown): boolean {
  return (
    typeof err === "object" && err !== null && (err as { code?: unknown }).code === "media.locked"
  );
}

/**
 * Whether the media key being held (an unlock) is the moment this avatar loads again: only for
 * one whose load ended on the lock. A bump of any other view would reload a drawn avatar.
 */
export function rearmsOnMediaKey(awaitingKey: boolean): boolean {
  return awaitingKey;
}

/**
 * Whether the media key was held again since a load started (`mediaKeyHeldEpoch` moved): a load
 * the lock refused then has already missed the unlock it would wait for, and loads again now.
 */
export function keyHeldSinceLoad(keyAtLoad: number, keyNow: number): boolean {
  return keyNow !== keyAtLoad;
}

/**
 * Whether a change of the auth status is the session an avatar was waiting for:
 * the status TURNING `authenticated`. The JWT mint and the storage-ready epoch
 * are the other two signals; this one covers a session that appears without
 * either firing first (sign-in completing on a screen that stays mounted).
 */
export function rearmsOnAuthStatus(
  previous: string,
  next: string,
  awaitingSession: boolean,
): boolean {
  return awaitingSession && next === "authenticated" && previous !== "authenticated";
}

/**
 * Whether a change of the connection is the moment a FAILED download is tried
 * again: the connection turning `connected`, for a view that is on a
 * failed download. Not for an avatar waiting for a session (`awaitingSession`:
 * a connection cannot sign anyone in; it waits for the session itself, above),
 * and not for one that is not on an error at all (a bump would re-download a
 * rendered avatar).
 *
 * This replaced a table of timers (2s, 6s). A timer guesses when the
 * network is back; offline it ran out, and nothing asked again. The connection
 * coming back is the fact the retry was waiting for. One call is one transition:
 * `previous` is the state before the change, so `connected` -> `connected`
 * (a repeated emit) retries nothing.
 */
export function retriesOnConnection(
  view: AvatarFailureView,
  previous: string,
  next: string,
): boolean {
  return (
    view.imageError && !view.awaitingSession && next === "connected" && previous !== "connected"
  );
}

/** The part of the rpc client the retry reads. */

/**
 * Asks `retry` once per transition into `connected` while `view()` is on a
 * failed download. Returns the unsubscribe. Starts from the state the source is
 * in now, so subscribing while already connected arms nothing: the failure that
 * put the view on its error happened under a connection that stayed up, and
 * asking again at once would only repeat it (that is a loop, not a retry).
 */
export function retryOnConnection(
  source: ConnectionSource,
  view: () => AvatarFailureView,
  retry: () => void,
): () => void {
  let previous = source.getConnectionState();
  return source.onStateChange(next => {
    const was = previous;
    previous = next;
    if (retriesOnConnection(view(), was, next)) retry();
  });
}

/**
 * Delays before the timed retries of a download the GATEWAY failed while the
 * connection was up (a case a connection transition cannot cover:
 * nothing changes), one entry per attempt. A small fixed table, like the
 * outbox's transient-error backoff. Bounded because the cure is also the
 * disease: eleven avatars on one screen each hammering a struggling gateway is
 * how the 504s were manufactured (AVATAR_FETCH_CONCURRENCY in avatarFetch.ts).
 * When it runs out the error stays until the connection next turns `connected`.
 */
export const GATEWAY_RETRY_DELAYS_MS = [2000, 5000, 15000];

/**
 * Delay before the next timed retry, or null when none applies: the failure is
 * not the gateway's (connection down, a refusal, a render failure), the view is
 * waiting for a session, or the attempts are spent.
 */
export function gatewayRetryDelayMs(view: AvatarFailureView, attempt: number): number | null {
  if (!view.imageError || view.awaitingSession || view.cause !== "gateway") return null;
  return GATEWAY_RETRY_DELAYS_MS[attempt] ?? null;
}

/** The whole view a load sets: the failure facts above and whether a download is under way. */
export interface AvatarLoadView extends AvatarFailureView {
  /** A download is under way: the spinner. */
  imageLoading: boolean;
}

/**
 * The view of an avatar that is showing its file, or has nothing to fetch: no spinner, no error,
 * no wait. What a load ends on when it produced the file, whatever an earlier load left behind.
 */
export const SETTLED_VIEW: AvatarLoadView = {
  imageLoading: false,
  imageError: false,
  awaitingSession: false,
  cause: null,
};

/**
 * Where a load of the avatar the view is NOW asked for starts. Every load
 * starts from the settled view, whether it then fetches (`fetch`: no file held for this avatar)
 * or returns at once because the session map already holds the file.
 *
 * The view's state is not keyed to the avatar it was set for, so a load that only skipped work
 * used to leave the previous one's state in place: a load cancelled mid-download (its spinner
 * up) and followed by one that found the file the cancelled download had just stored drew the
 * spinner for good; a failure of the previous props (a bare CID before its key arrived) hid the
 * file for good. On a phone linked by QR the contacts' keys arrive while the list is on screen,
 * the downloads land, and the list kept the spinners until it was mounted again.
 */
export function startOfLoad(fileHeld: boolean): { view: AvatarLoadView; fetch: boolean } {
  return { view: SETTLED_VIEW, fetch: !fileHeld };
}

/** What the avatar draws: its file, the spinner of a load under way, or the stand-in (initials). */
export type AvatarDrawn = "file" | "loading" | "stand-in";

/**
 * What the avatar draws, from the file held for the avatar it is asked for NOW and its own load's
 * view. A held file wins over the view: the view is this component's own
 * load, and the file may have been landed by another (another view of the same avatar, a load of
 * its own that was cancelled after its download stored the file). A failure or a wait of this
 * component's load is not a fact about a file that is there. A file that would not OPEN is not
 * held: the view drops it from the map when it gives up on it (`onError`), so it cannot win here.
 */
export function avatarDrawn(file: string | null, view: AvatarLoadView): AvatarDrawn {
  if (file !== null) return "file";
  if (view.imageLoading) return "loading";
  return "stand-in";
}
