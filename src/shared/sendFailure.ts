/**
 * Why a message of ours was marked FAILED: the value of
 * `messages.client_failed_reason`.
 *
 * Machine-readable and stable, never a sentence: the words the user reads come
 * from `messageFailureNote` (errorMessages.ts) off this value, so the database
 * keeps the fact and the screen keeps the wording. One list here because the
 * outbox flusher writes the reason and the chat reads it back, and two lists
 * would drift.
 *
 * Only a FINAL answer is ever a reason. A dropped socket, a timeout, a gateway
 * that could not take the call: those are not in this list, and none of them
 * may mark a message FAILED — the outbox sends it again.
 */
export const SEND_REFUSED = {
  /** Every device of the recipient has lapsed. */
  recipientInactive: "recipient-inactive",
  /** The recipient's roster is not one this device can verify. */
  rosterUnverified: "roster-unverified",
  /** The roster verified, but no device on it could be sealed to. */
  noDeviceSealable: "no-device-sealable",
  /** The server serves no keys of this account to ours: nothing is shared. */
  noSharedConversation: "no-shared-conversation",
  /** This device's verdict on the group's membership chain forbids a send. */
  groupStateUnverified: "group-state-unverified",
  /**
   * The message can never be sealed: its queued request is unreadable or
   * contradicts its own payload, its own copy will not open, or the version it
   * was stored as is not the one its crypto makes. A fault on this device, not
   * an answer about the recipient.
   */
  sealUnreadable: "seal-unreadable",
  /** This device was removed, displaced or lapsed, or its account was deleted. */
  deviceStopped: "device-stopped",
  /** The server refused the contact for good: a block stands between the two. */
  blocked: "blocked",
  /**
   * The recipient's only device (or every one) refused the message's copy for its last attempt
   * because its mailbox holds all it may (`MAILBOX_FULL`): it has been away
   * long under heavy traffic. Sending again later may get through, once it comes back.
   */
  recipientMailboxFull: "recipient-mailbox-full",
  /**
   * The sealed file of an attachment is no longer on this device:
   * the operating system cleared the cache it lives in, or the file was lost
   * some other way. Nothing is left to upload, and only the user can send it
   * again. A fact about this phone, not an answer from the server.
   */
  attachmentFileLost: "attachment-file-lost",
  /**
   * The job this message waited on was refused for good: the outbox
   * row of its upload, answered no. Its own reason is on the attachment; this is
   * the message following its parent's fate rather than keeping a clock.
   */
  parentFailed: "parent-failed",
  /** The job this message waited on is gone from the outbox. */
  parentGone: "parent-gone",
  /**
   * A file of the message could not be claimed: its upload job asked the server to
   * claim it before the message could reveal it, and was refused for good, so the message never
   * left — no message names a file nobody holds. Only the user can send it again.
   */
  attachmentNotClaimed: "attachment-not-claimed",
} as const;

export type SendRefusalReason = (typeof SEND_REFUSED)[keyof typeof SEND_REFUSED];

/** The server refused the write for good under this code; the code is the reason. */
type SendRejectedReason = `rejected:${string}`;

/**
 * A file over its sender's tier cap for one file, refused for good,
 * with the cap the refusal named: the words name the cap from the reason alone.
 */
type FileTooLargeReason = `file-too-large:${number}`;

export type SendFailureReason = SendRefusalReason | SendRejectedReason | FileTooLargeReason;

const FILE_TOO_LARGE = "file-too-large:";

export function fileTooLargeReason(limitBytes: number): FileTooLargeReason {
  return `${FILE_TOO_LARGE}${Math.trunc(limitBytes)}`;
}

/** The cap a `file-too-large:<bytes>` reason names, or null for any other reason. */
export function fileTooLargeLimitOf(reason: string | null | undefined): number | null {
  if (!reason?.startsWith(FILE_TOO_LARGE)) return null;
  const limit = Number(reason.slice(FILE_TOO_LARGE.length));
  return Number.isSafeInteger(limit) && limit > 0 ? limit : null;
}

/** A deposit job's refusal when the recipient's mailbox was full at its last attempt (`DepositScheduler`). */
export const JOB_REFUSAL_MAILBOX_FULL = "mailbox-full";

/**
 * A group copy refused because its recipient is no longer a member of the group: it
 * left, was removed or banned, or its invitation ended. Not a failure of the act: such a copy
 * never decides a row — a row whose only peers were refused for it is sent ("a group of one"),
 * never failed (`DepositScheduler`, `DepositJobRepository.refuseIfNotMember`).
 */
export const JOB_REFUSAL_NOT_A_MEMBER = "not-a-member";

/** Whether a copy decides its row: every copy but one refused `not-a-member`. */
export function copyDecidesRow(job: { state: string; refusal: string | null }): boolean {
  return !(job.state === "REFUSED" && job.refusal === JOB_REFUSAL_NOT_A_MEMBER);
}

/**
 * The refusal a row whose every deciding copy was refused is refused with, read from ALL of
 * them: `mailbox-full` only when every copy was refused for it, else the
 * first other refusal (the order of the jobs never decides which text the person reads). A copy
 * refused `not-a-member` is no reason the row failed and is not read.
 * MUTATION: the first job's refusal — copies refused for different reasons show MSG-023 or the
 *   generic text by job order.
 */
export function refusalOfCopies(all: readonly (string | null)[]): string {
  // MUTATION: `not-a-member` read — a member who left names why the message failed for the rest.
  const refusals = all.filter(r => r !== JOB_REFUSAL_NOT_A_MEMBER);
  if (refusals.length > 0 && refusals.every(r => r === JOB_REFUSAL_MAILBOX_FULL)) {
    return JOB_REFUSAL_MAILBOX_FULL;
  }
  return refusals.find(r => r !== null && r !== JOB_REFUSAL_MAILBOX_FULL) ?? "refused";
}

/**
 * The reason a message (or an edit) whose every peer copy was refused is failed with: a full
 * mailbox by its own name, so the person reads why (`messageFailureNote`); any other refusal is
 * the planner's own `fallback`.
 * MUTATION: every refusal the fallback — "not delivered" with no reason, for a recipient that is
 *   only away.
 */
export function depositsRefusedReason(refusal: string | undefined, fallback: string): string {
  return refusal === JOB_REFUSAL_MAILBOX_FULL ? SEND_REFUSED.recipientMailboxFull : fallback;
}

/** The server's final answer that this account is not in the conversation it wrote to (message-create). */
export const REFUSED_NOT_A_PARTICIPANT = "rejected:AUTH_FORBIDDEN";

/**
 * The server's final answer that this room of a public group is read only and this account is
 * no owner or admin of its group (message-create, message-edit `ROOM_READ_ONLY`). Still a member:
 * nothing is left or undone, and sending the same text again would be refused the same way.
 */
export const REFUSED_ROOM_READ_ONLY = "rejected:ROOM_READ_ONLY";

/**
 * Whether the same text, sent again as a NEW message, could be accepted. False for a refusal whose cause is not the message: a block, a
 * conversation this account is not in, a plan gate, a recipient with no active
 * device, a stopped device. Sending
 * again would be refused the same way, so the chat names the reason and offers
 * nothing. True for everything else, a reason this module does not know
 * included: an unknown reason is not a proof that it repeats.
 */
export function sendAgainOffered(reason: string | null | undefined): boolean {
  switch (reason) {
    case SEND_REFUSED.blocked:
    case SEND_REFUSED.deviceStopped:
    case SEND_REFUSED.recipientInactive:
    case SEND_REFUSED.noSharedConversation:
    case SEND_REFUSED.groupStateUnverified:
    case REFUSED_NOT_A_PARTICIPANT:
    case REFUSED_ROOM_READ_ONLY:
    case "rejected:TIER_GATE":
    case "rejected:AUTH_REQUIRED":
      return false;
    default:
      return true;
  }
}

/**
 * What a message of ours that did not go out offers the user.
 * Two facts, two actions, never one button:
 *  - `send-now`: PARKED. Nothing refused it; the outbox ran out of attempts and
 *    would try again at the next start. The action is that start, now.
 *  - `send-again`: FAILED, refused for good, and a TEXT message that a new send
 *    of the same words could get through (`sendAgainOffered`). It is a new
 *    message: the refused one is taken off the phone as it is sent.
 * Attachments and voice memos offer neither on a refusal: their retry buttons
 * were removed on purpose, and their files are not the row's to resend.
 */
export type SendAction = "send-now" | "send-again";

export function sendActionOf(msg: {
  client_status: string | null | undefined;
  client_failed_reason: string | null | undefined;
  content_type: string;
  attachment_count: number;
  is_forwarded: boolean;
}): SendAction | undefined {
  if (msg.client_status === "PARKED") return "send-now";
  if (
    msg.client_status === "FAILED" &&
    msg.content_type === "TEXT" &&
    msg.attachment_count === 0 &&
    !msg.is_forwarded &&
    sendAgainOffered(msg.client_failed_reason)
  ) {
    return "send-again";
  }
  return undefined;
}
