/**
 * How a row a reader already judged is drawn (migration 0060).
 *
 * Pure, and apart from `useMessages` so the mapping can be held by a test: it
 * is the one place "waiting" and "never" become different pixels, and the
 * failure it exists to prevent — every shut row drawn as "waiting for the
 * key", forever — was invisible until someone looked at a screen.
 */

import type { MessageOpenState } from "@/data/repositories/MessageOpenStateRepository";

type ShutFlags =
  | { decrypt_unopenable: true }
  | { decrypt_not_addressed: true }
  | { decrypt_error: true }
  | { decrypt_pending: true }
  | { decrypt_awaiting_session: true }
  | { decrypt_expired: true }
  | { decrypt_own_not_kept: true }
  | { decrypt_sender_revoked: true }
  | { decrypt_unsupported: true };

/**
 * The flags for a row drawn from its verdict rather than re-tried, or null to
 * decrypt it as usual.
 *
 * Only verdicts no decrypt here could change: never-openable, refused, and
 * waiting on a sender — its roster, or the session its handshake creates (a
 * refresh or that session reopens it, not a render). A row waiting on a KEY
 * still goes through the decrypt, because that is where the read asks for the
 * key it is missing. A row this device already opened is never shut.
 *
 * TWO WAITS, TWO PIXELS. A sender not yet judged is a skeleton (the
 * roster refresh that follows settles it, and a retry is never asked for it).
 * A SESSION not held is its own state, `decrypt_awaiting_session`, drawn as a
 * sentence and not as a skeleton: it heals on its own only while a handshake is
 * on its way, and when none is (this device lost the session, or the sender
 * keeps writing on one this device never had) nothing but the sender asking
 * again will open it — so the screen says whom it waits on and shows the
 * request (`retryDisplayFor`) beneath. As a skeleton it was also counted by
 * ChatScreen's "whole window pending" spinner, which replaced every bubble —
 * the request line with them — with "Loading messages…" for good.
 */
export function shutFlagsFor(
  alreadyOpened: boolean,
  verdict: MessageOpenState | null,
): ShutFlags | null {
  if (alreadyOpened) return null;
  switch (verdict) {
    case "unopenable":
      return { decrypt_unopenable: true };
    case "not-addressed":
      return { decrypt_not_addressed: true };
    case "refused":
      return { decrypt_error: true };
    // A body this build cannot read: "update the app", never "unable to
    // decrypt", which would send the person looking for a fault that is not there.
    case "update-required":
      return { decrypt_unsupported: true };
    case "expired":
      return { decrypt_expired: true };
    case "sent-here-not-kept":
      return { decrypt_own_not_kept: true };
    case "sender-device-revoked":
      return { decrypt_sender_revoked: true };
    case "awaiting-sender":
      return { decrypt_pending: true };
    case "awaiting-session":
      return { decrypt_awaiting_session: true };
    default:
      return null;
  }
}

/**
 * What the screen says about a retry this device asked for, drawn
 * under a shut row. Each fact its own, never folded:
 *   - `asking`: asked, and waiting for an answer;
 *   - `sender-declined`: the sender's device said it will not send it again;
 *   - `not-passed-on`: the server would not pass the request on (gone, not
 *     this device's, no device to route it to) or it could not be made — the
 *     sender's device was never asked;
 *   - `unanswered`: no sender's device answered while it could;
 *   - `too-late`: past the time a sender may be asked.
 * `superseded` draws nothing: a newer version is on its way. A row that
 * opened draws none.
 */
export type RetryDisplay =
  | "asking"
  | "sender-declined"
  | "not-passed-on"
  | "unanswered"
  | "too-late";

export function retryDisplayFor(
  retry: { state: string; outcome: string | null } | null,
): RetryDisplay | null {
  if (!retry) return null;
  switch (retry.state) {
    case "asked":
    case "accepted":
      return "asking";
    case "declined":
      if (retry.outcome?.startsWith("sender:")) return "sender-declined";
      if (retry.outcome === "expired") return "too-late";
      if (retry.outcome === "unanswered") return "unanswered";
      if (retry.outcome === "superseded") return null;
      return "not-passed-on";
    case "refused":
      return "not-passed-on";
    default:
      // `held` waits to be asked again; `answered` opened the row.
      return null;
  }
}
