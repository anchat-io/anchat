/**
 * Which refusals a sender can repair, and how.
 *
 * One map from what a reader refused to the class of a retry, read from the
 * reader's own refusal (`message_open_state.reason`/`detail`), never from the
 * words drawn on screen. Tamper, replays of a pairwise envelope, an expired
 * body, a message this device sent and did not keep, and a sender still being
 * judged are never asked for: nothing the sender sends again would change
 * them, or asking would race what is already on its way.
 *
 * `atOnce` — the permanent refusals: no key, roster or session that could
 * still arrive would open them, so there is nothing to wait for.
 */

import type { RetryClass } from "@/data/crypto/v2/retryRequest";
import type { RefusalReasonS2 } from "@/data/crypto/v2/ratchetSessionS2";

/**
 * Every refusal a session can answer (`RefusalReasonS2`), and why
 * each is FINAL: the session refuses the same bytes the same way on every redelivery
 * (nothing moved), so the deposit is settled by name, never held and never
 * stopping a page (`DepositPipeline`), and no retry is asked of the sender — nothing it
 * sends again would change the verdict (a retry request asks only for what a sender can repair).
 *
 * A `Record` over the union: a new reason that is not classed here fails the type-check.
 * Suite 1's reasons are a subset (`SessionRefusalReason`), so one table holds both.
 *
 * WHO WROTE IT is not in the table: it is the refusal's own `authenticated`, answered by
 * the ratchet, and said in the log (`attributable`). No refusal is counted
 * toward a replacement or a blame (`pqReplacement.ts`).
 */
export const SESSION_REFUSALS_S2: Readonly<Record<RefusalReasonS2, string>> = {
  "unknown-header":
    "none of the session's header keys open it: read first as no session (a handshake not taken in yet); final only where a session was named",
  "suite-mismatch": "the header names the other suite than the session's",
  "bad-body": "the body does not authenticate under the header's message key (tamper, C15)",
  "body-missing": "no body to open (the envelope reader's to prevent)",
  "skip-refused": "PN or N past the skip bound",
  "ratchet-turn-unexpected": "a turn onto a chain this side never answered",
  replayed: "a message key already used",
  "header-malformed": "the header opened and its version-3 layout is refused",
  "suite-unsupported": "the header names a suite this build does not know",
  "ratchet-key-invalid": "a degenerate ratchet key (small order)",
  "pq-block-malformed": "the PQ block's shape is refused (the header parser's, V5)",
  "pq-epoch-ahead": "a block naming an epoch past the notice",
  "pq-kind": "a kind the sender's role does not send in that epoch, or a gate passed",
  "pq-mix-refused": "a mix_epoch this side cannot mix",
};

/**
 * The suite refusals of the session move, on both sides, and
 * the class of each.
 *
 * SENDER (`encryptDirectMessage`, a `RefusedDevice` reason, from the selection
 * before any handshake): `no-common-suite` and `suite-below-floor` refuse that
 * device for this send alone and are NOT final (`NoDeviceSealedError.isFinal`
 * leaves them out): a peer that updates advertises a common suite, and a fetch
 * that serves a current prekey selects at or above the floor. Nothing is sent to
 * the device meanwhile; the send is retried as any non-final refusal is.
 *
 * READER (`decryptDirectMessage`, a handshake refused as `bad-envelope` with the
 * detail `handshake <reason>`): the initiator ran its handshake on a prekey that
 * was stale, withheld or of another build — fetching again and starting over is
 * what repairs it, the retry request's prekey class, asked at once (the bytes will not change).
 */
export const HANDSHAKE_SUITE_REFUSALS = [
  "suite-not-accepted",
  "suite-not-highest",
  "suite-below-floor",
] as const;

export type HandshakeSuiteRefusalName = (typeof HANDSHAKE_SUITE_REFUSALS)[number];

const HANDSHAKE_SUITE_PREFIX = "handshake ";

/** The `bad-envelope` detail a responder's suite refusal is stored under. */
export function handshakeSuiteRefusalDetail(reason: HandshakeSuiteRefusalName): string {
  return `${HANDSHAKE_SUITE_PREFIX}${reason}`;
}

/** The suite refusal a stored `bad-envelope` detail names, or null. */
export function handshakeSuiteRefusalOf(
  detail: string | null | undefined,
): HandshakeSuiteRefusalName | null {
  if (!detail?.startsWith(HANDSHAKE_SUITE_PREFIX)) return null;
  const name = detail.slice(HANDSHAKE_SUITE_PREFIX.length);
  return (HANDSHAKE_SUITE_REFUSALS as readonly string[]).includes(name)
    ? (name as HandshakeSuiteRefusalName)
    : null;
}

const DERIVED_ROOT = "under the derived root: ";

/**
 * The session refusal a stored `ratchet-refused` detail names (`decryptDirectMessage`
 * writes the reason bare, or after "under the derived root: " for a handshake's first
 * message), or null when the detail names none.
 */
export function sessionRefusalOf(detail: string | null | undefined): RefusalReasonS2 | null {
  if (!detail) return null;
  const bare = detail.startsWith(DERIVED_ROOT) ? detail.slice(DERIVED_ROOT.length) : detail;
  return Object.prototype.hasOwnProperty.call(SESSION_REFUSALS_S2, bare)
    ? (bare as RefusalReasonS2)
    : null;
}

interface RetryClassVerdict {
  retryClass: RetryClass;
  atOnce: boolean;
}

export function retryClassOf(
  reason: string | null,
  detail: string | null,
): RetryClassVerdict | null {
  switch (reason) {
    // Direct (`DecryptDirectFailure`).
    // `prekey-retired`: a signed prekey kept past its successor's grace is permanent too — no bootstrap naming it is accepted again.
    case "prekey-gone":
    case "prekey-retired":
      return { retryClass: "prekey", atOnce: true };
    case "session-evicted":
    case "key-confirmation-failed":
      return { retryClass: "session", atOnce: true };
    case "not-addressed-to-this-device":
      return { retryClass: "address", atOnce: true };
    // A session this device does not hold may still land (a handshake on its
    // way); one it cannot read may still be replaced. Asked once nothing has.
    case "no-session":
    case "session-unreadable":
      return { retryClass: "session", atOnce: false };
    // Group (the sender-chain reader). A key on its way, or a chain this
    // device was handed past this message: only the author's message key
    // opens it, once the pull has had its chance.
    case "awaiting-key":
    case "retired-epoch":
      return { retryClass: "group", atOnce: false };
    // A session's refusal (`SESSION_REFUSALS_S2`): final, every reason, so never asked.
    // Named here, not left to the default, so the class is a decision and not an omission.
    // MUTATION: a session refusal given the `session` class — a forged `pq-kind` or a
    // replay makes this device ask the sender to start over, which a stale header key
    // could then buy at will.
    case "ratchet-refused":
      return null;
    // A handshake refused for its suite: the sender fetches again —
    // for a MESSAGE row that names the refusal. A refused handshake deposit leaves no
    // row and is not asked; the pipeline names it instead.
    // Every other bad envelope is tamper, never asked.
    // MUTATION: not asked — a pair a stale prekey steered below its floor never
    // starts over, and the peer's messages to this device stop.
    case "bad-envelope":
      return handshakeSuiteRefusalOf(detail) ? { retryClass: "prekey", atOnce: true } : null;
    case "refused":
      return detail === "stale-epoch" || detail === "replayed"
        ? { retryClass: "group", atOnce: false }
        : null;
    default:
      return null;
  }
}
