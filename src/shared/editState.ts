/**
 * The state of this device's own edit of a message, as the
 * message row keeps it (`messages.edit_state`, migration 0192).
 *
 * An edit is written at the tap and sealed by the outbox when it sends it, so
 * the row shows the newest text before the server has it. Its state is the
 * VERSION's, apart from the message's own `client_status` (the create's): a
 * message delivered long ago is not "pending" again because its text changed.
 *
 *   PENDING  on its way
 *   PARKED   tried every time it was allowed and never answered; sent again at
 *            the next start, and nothing about it is undone
 *   FAILED   refused for good: the row shows the server's version again, and
 *            `edit_failed_reason` says why
 *   null     the row shows the version the server holds
 */
export type EditState = "PENDING" | "PARKED" | "FAILED";

/**
 * Why an edit was refused for good, beyond the send's own reasons
 * (`SEND_REFUSED`, `rejected:<code>`): the value of `messages.edit_failed_reason`.
 * Machine-readable; `editFailureNote` (errorMessages.ts) words it.
 */
export const EDIT_REFUSED = {
  /** The message was deleted before the edit landed (message-edit `message_deleted`). */
  messageDeleted: "message-deleted",
  /** Another device of this account edited it later, and the server kept that. */
  staleWrite: "stale-write",
} as const;

/** The server's reason for an edit of a message deleted since (serverless/message-edit). */
export const MESSAGE_DELETED_REASON = "message_deleted";

/**
 * The outbox idempotency key of an edit: the message and the edit's version.
 * The one statement of it — the tap writes it, and the apply path reads it to
 * tell this device's own edit coming back from another device's.
 */
export function editIdempotencyKey(messageId: string, versionId: string): string {
  return `${messageId}:edit:${versionId}`;
}

/**
 * The word beside a message's time: "edited", and while this device's own edit
 * is unsettled or was refused, what became of it. Null for a message never
 * edited and carrying no edit of this device's.
 */
export function editLabelOf(msg: {
  is_edited?: boolean | number | null;
  edited_at?: string | null;
  edit_state?: EditState | null;
}): string | null {
  if (msg.edit_state === "PENDING" || msg.edit_state === "PARKED") return "edited · pending";
  if (msg.edit_state === "FAILED") return "edit failed";
  return msg.is_edited || msg.edited_at ? "edited" : null;
}
