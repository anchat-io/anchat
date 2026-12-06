/**
 * WHAT THE OUTBOX WAITS FOR, decided in one place.
 *
 * A write that cannot go YET is not a failed write: the fact it waits for is
 * coming (a key, a connection, an admission, a roster). The outbox then holds
 * the row, named, without spending an attempt, and the fact releases it. Two
 * chains used to decide this on their own — the one that says what happened in
 * the log and the one that moves the row — and they drifted: a wait the row
 * took without an attempt was still logged as `outbox.failed`. Both now ask
 * `waitOf`, so what is said and what is done cannot disagree.
 */
import {
  ARCHIVE_KEY_AWAITED_REASON,
  ArchiveKeyAwaitedError,
} from "@/core/use-cases/archive/sendArchiveMessage";
import {
  PART_BUSY_REASON,
  PART_BUSY_RECHECK_MS,
  UploadPartBusy,
  UploadWaitingForConnection,
  UploadWaitingForSession,
} from "@/core/use-cases/attachments/queuedUploadJob";
import { isNoSharedConversationRefusal } from "@/core/use-cases/peerTrust/noSharedConversation";
import { HistoryLockedError } from "@/data/crypto/v2/historyVault";
import { isStackEnd } from "@/infrastructure/infraLifetime";
import {
  ProfileMailNoSharedConversation,
  PROFILE_MAIL_OP,
  isProfileMailKind,
} from "@/infrastructure/profile/profileMail";
import {
  CircuitOpenError,
  GROWING_WAIT_STEPS_MS,
  OutboxWait,
  REFUSED_DEVICE_WAIT_MS,
  REQUEST_NOT_SENT_REASON,
  RpcError,
  isSessionBindingRefusal,
  spentNothing,
} from "./types";

/** How long a row refused for an unbound session waits; the binding releases it sooner. */
const SESSION_BINDING_WAIT_MS = 5_000;
/**
 * The reason a device mail waits when the recipient device's mailbox is full: the server's
 * bound on mail waiting from one device for one (`device-mail-send`, `recipient_mailbox_full`).
 * Not a failure of the mail: the recipient takes its mail on its next fetch and makes room.
 */
export const RECIPIENT_MAILBOX_FULL = "recipient_mailbox_full";
/** The floor of a wait for the connection (see `spentNothing`). */
export const NOT_SENT_RECHECK_MS = 30_000;
/** How long a row whose circuit is open waits before the breaker is asked again. */
const CIRCUIT_RECHECK_MS = 10_000;
/**
 * The floor of a message's wait for its group's archive key. The key
 * landing releases the row at once; this only bounds a wait whose release was
 * missed, and costs one local read when it fires.
 */
const ARCHIVE_KEY_WAIT_RECHECK_MS = 30_000;
/**
 * A row whose send must open a value of the account's history (its own copy, a kept
 * delivery) while the device is locked: it waits, named, without
 * spending an attempt, and the vault's unlock releases it (`HISTORY_LOCKED_REASON`).
 * The floor only bounds a release that was missed (an unlock this process did not
 * hear): one local read of the history key when it fires.
 */
export const HISTORY_LOCKED_REASON = "HISTORY_LOCKED";
export const HISTORY_LOCKED_RECHECK_MS = 5 * 60_000;
/**
 * A write the server refused because the account is SUSPENDED (`ACCOUNT_SUSPENDED`): a wait, never a refusal. Nothing written is deleted or
 * compensated and no attempt is spent; the lift (`account.reinstated`) releases
 * it (`releaseOnNextPass`), and so does `until` passing, which the next look reads
 * from the local row. The refusal covers the moment before the suspension event
 * reached this device: once it has, the selector holds the gated rows itself
 * (`HELD_BY_SUSPENSION`). The first look is short, the ones after it grow.
 */
export const ACCOUNT_SUSPENDED_REASON = "ACCOUNT_SUSPENDED";
const ACCOUNT_SUSPENDED_FIRST_RECHECK_MS = 30_000;

/** How long a write refused for this build or a misconfigured namespace waits. */
const APP_REFUSED_WAIT_MS = 5 * 60_000;
/** The floor of a wait for a device's registration, admission or the account's finish. */
const DEVICE_STANDING_RECHECK_MS = 30_000;

/**
 * The refusal codes that wait for the DEVICE to stand (admission, registration,
 * signup finish). DEVICE_PENDING_APPROVAL is the gateway's own refusal of a
 * restricted session (device policy `function`): the same fact, a
 * device not admitted yet, answered one layer earlier.
 */
const DEVICE_STANDING_CODES: ReadonlySet<string> = new Set([
  "DEVICE_PENDING",
  "DEVICE_PENDING_APPROVAL",
  "DEVICE_NOT_REGISTERED",
  "DEVICE_DENIED",
  "ACCOUNT_NOT_FOUND",
  "ACCOUNT_UNFINISHED",
]);

/**
 * The longest wait a server may name (`retry_after`) that the outbox keeps. The
 * server's longest budget window is a day (the per-day budgets: a contact, a record, a fetch, a
 * gift attempt answer at most the rest of their day, e.g. 82 800 s), so a named wait past a day
 * is no budget's: a wrong unit (milliseconds for seconds), a budget that never frees, a defect.
 * Waited, it would hold the row and every later write of its order key for that long, said by
 * one info line; it parks instead (`serverWaitOverBound`), named, and the next boot tries again.
 */
export const SERVER_NAMED_WAIT_BOUND_S = 24 * 60 * 60;

/**
 * A row whose attempt met the stack's own end (`isStackEnd`: a seam of the closed stack, the door
 * pool stopped under it): nothing the row did, so it waits, no attempt spent (the
 * teardown of a wake stack). The next stack's connect clears the floor (`handleConnectionRestored`).
 */
export const STACK_CLOSED_REASON = "STACK_CLOSED";

/** The `failed_reason` code of a row parked for a server-named wait past the bound. */
export const RETRY_AFTER_OVER_BOUND = "RETRY_AFTER_OVER_BOUND";

/** The reason an upload waits for the account whose session it needs. */
const SESSION_MISMATCH_REASON = "SESSION_MISMATCH";

/**
 * What a failure needs to be judged as a wait: the row's op, the calls it already
 * sent, and — for `device-mail.send` — the kind of mail it carries (a profile mail
 * and a session confirm share the op and answer differently).
 */
export interface WaitContext {
  op: string;
  sentCalls: number;
  mailKind?: unknown;
}

function waitOfRpcError(err: RpcError, ctx: WaitContext): OutboxWait | null {
  // Nothing of this attempt left the device: no attempt is spent, else a long
  // outage would exhaust maxAttempts and drop the write.
  if (spentNothing(err, ctx.sentCalls)) {
    return err instanceof CircuitOpenError
      ? new OutboxWait(err.message, err.code, CIRCUIT_RECHECK_MS)
      : new OutboxWait(err.message, REQUEST_NOT_SENT_REASON, NOT_SENT_RECHECK_MS);
  }
  // Ahead of everything a server may refuse a write for: a suspended account's
  // write is kept, whatever op it is.
  if (err.code === ACCOUNT_SUSPENDED_REASON) {
    return new OutboxWait(
      err.message,
      ACCOUNT_SUSPENDED_REASON,
      ACCOUNT_SUSPENDED_FIRST_RECHECK_MS,
      true,
    );
  }
  if (DEVICE_STANDING_CODES.has(err.code)) {
    return new OutboxWait(err.message, err.code, DEVICE_STANDING_RECHECK_MS);
  }
  if (err.code === "APP_UPDATE_REQUIRED" || err.code === "NAMESPACE_MISCONFIGURED") {
    return new OutboxWait(err.message, err.code, APP_REFUSED_WAIT_MS);
  }
  if (err.code === "DEVICE_EXPIRED") {
    return new OutboxWait(err.message, err.code, REFUSED_DEVICE_WAIT_MS);
  }
  if (isSessionBindingRefusal(err.code)) {
    return new OutboxWait(err.message, err.code, SESSION_BINDING_WAIT_MS);
  }
  // A full mailbox is the recipient's to empty, and no event announces that it did: the row
  // waits on the outbox's growing schedule, spends no attempt and is never parked. Ahead of
  // the server-named wait below: its own schedule, whatever the refusal names.
  if (
    err.code === "RATE_LIMITED" &&
    ctx.op === PROFILE_MAIL_OP &&
    err.details?.reason === RECIPIENT_MAILBOX_FULL
  ) {
    return new OutboxWait(err.message, RECIPIENT_MAILBOX_FULL, GROWING_WAIT_STEPS_MS[0], true);
  }
  const serverNamed = serverNamedWait(err);
  if (serverNamed) return serverNamed;
  // The server serves no keys of a stranger: a profile mail sealed
  // already, sent before the shared conversation exists on the server's side.
  // A session confirm with this answer is moot instead (`isMootRefusedConfirm`).
  if (
    ctx.op === PROFILE_MAIL_OP &&
    isProfileMailKind(ctx.mailKind) &&
    isNoSharedConversationRefusal(err)
  ) {
    return new ProfileMailNoSharedConversation(err.message);
  }
  return null;
}

/**
 * The wait of any `RATE_LIMITED` that names when to come back, or null.
 *
 * Every budget on the server answers RATE_LIMITED with `retry_after`, a whole number
 * of seconds: the prekey budgets (a send that needed a session waits and
 * is never opened without the key meanwhile), the pair code's (`pair_code_budget`), the
 * contact, block, record and fetch budgets. "The server named when to come back" is one
 * fact, so it is one rule: the row waits that long under the refusal's reason, spends no
 * attempt and is never parked. It used to be a list of reasons each new budget had to
 * remember to join; a budget left off it spent an attempt per refusal and parked after
 * eight, its wait unheard.
 *
 * A RATE_LIMITED that names no whole `retry_after` (absent, 0, negative, fractional, a
 * string: the gateway's own limit among them) is no wait the client can keep: it stays a
 * failure, retried on the outbox's own schedule.
 */
function serverNamedWait(err: RpcError): OutboxWait | null {
  const named = namedRetryAfter(err);
  // Past the bound it is no wait: the row parks (`serverWaitOverBound`).
  if (!named || named.seconds > SERVER_NAMED_WAIT_BOUND_S) return null;
  return new OutboxWait(err.message, named.reason, named.seconds * 1_000);
}

/** The whole `retry_after` (seconds) a RATE_LIMITED names, with its reason; null for any other. */
function namedRetryAfter(err: RpcError): { seconds: number; reason: string } | null {
  if (err.code !== "RATE_LIMITED") return null;
  const seconds = err.details?.retry_after;
  // MUTATION: a list of reasons again (prekey only) — a pair code refused under its budget
  // spends an attempt per refusal and parks after eight.
  if (typeof seconds !== "number" || !Number.isSafeInteger(seconds) || seconds < 1) return null;
  const reason = err.details?.reason;
  return { seconds, reason: typeof reason === "string" && reason !== "" ? reason : "RATE_LIMITED" };
}

/**
 * A server-named wait past `SERVER_NAMED_WAIT_BOUND_S`, or null. Not a wait and
 * not a refusal: the row is PARKED under `RETRY_AFTER_OVER_BOUND` with what the server named,
 * said as an error (`outbox.wait_over_bound`), and the next boot sends it again. Asked before
 * `waitOf`, which never answers such a refusal with a wait.
 */
export function serverWaitOverBound(
  err: unknown,
): { seconds: number; reason: string; message: string } | null {
  if (!(err instanceof RpcError)) return null;
  const named = namedRetryAfter(err);
  if (!named || named.seconds <= SERVER_NAMED_WAIT_BOUND_S) return null;
  return { ...named, message: err.message };
}

/**
 * The wait a failure is, or null when it is a failure. The ONE classification:
 * the log line and the row's disposition both come from it.
 */
export function waitOf(err: unknown, ctx: WaitContext): OutboxWait | null {
  if (err instanceof OutboxWait) return err;
  if (err instanceof ArchiveKeyAwaitedError) {
    // A key that landed during the attempt makes the row due at once.
    return new OutboxWait(
      err.message,
      ARCHIVE_KEY_AWAITED_REASON,
      err.retryNow ? 0 : ARCHIVE_KEY_WAIT_RECHECK_MS,
    );
  }
  // An upload job that cannot go yet: no connection, or another account's session.
  if (err instanceof UploadWaitingForConnection) {
    return new OutboxWait(err.message, REQUEST_NOT_SENT_REASON, NOT_SENT_RECHECK_MS);
  }
  if (err instanceof UploadWaitingForSession) {
    return new OutboxWait(err.message, SESSION_MISMATCH_REASON, NOT_SENT_RECHECK_MS);
  }
  // A part the gateway still holds for a request that is gone, inside Orama's takeover window
  // (`runQueuedUpload` decides the bound): asked again on a short fixed interval, no attempt spent.
  if (err instanceof UploadPartBusy) {
    return new OutboxWait(err.message, PART_BUSY_REASON, PART_BUSY_RECHECK_MS);
  }
  if (err instanceof HistoryLockedError) {
    return new OutboxWait(err.message, HISTORY_LOCKED_REASON, HISTORY_LOCKED_RECHECK_MS);
  }
  // MUTATION: not a wait — a row mid-send at a teardown is `outbox.failed` and spends an attempt.
  if (isStackEnd(err)) {
    return new OutboxWait(
      err instanceof Error ? err.message : String(err),
      STACK_CLOSED_REASON,
      NOT_SENT_RECHECK_MS,
    );
  }
  return err instanceof RpcError ? waitOfRpcError(err, ctx) : null;
}
