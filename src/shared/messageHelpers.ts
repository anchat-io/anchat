/**
 * Message Helper Utilities
 * Reusable functions for message operations
 */

import type { Message } from "@/db/types";
import { GROUP_V2_ENCRYPTION_VERSION } from "@/data/crypto/v2/groupEnvelope";
import type { SendHold } from "@/shared/suspensionOps";

/**
 * The mark a message of ours is drawn with (`MessageStatusIndicator`), from the
 * outbox state its row carries and whether the other side has read it.
 *
 * Outbox state wins over read state: a row the server has not accepted (PENDING,
 * PARKED, FAILED) can't truthfully be "READ" — that would be a phantom receipt.
 * Three states that have not landed, three marks: a send on its way is
 * a clock, one that was tried the whole budget and waits for the next start is a
 * pause, one the server refused for good is red. Two facts never share a mark.
 *
 * A fourth that has not landed: a send the account's suspension
 * holds (`sendHold`, read from the outbox and suspension rows) is SUSPENDED —
 * not on its way (nothing tries it), not parked, not refused. It is sent by
 * itself when the suspension is lifted.
 */
export function receiptStatusOf(
  clientStatus: string | undefined,
  isRead: boolean,
  sendHold?: SendHold,
): "SENDING" | "SUSPENDED" | "PARKED" | "FAILED" | "READ" | "SENT" {
  if (clientStatus === "PENDING") return sendHold === "SUSPENDED" ? "SUSPENDED" : "SENDING";
  if (clientStatus === "PARKED") return "PARKED";
  if (clientStatus === "FAILED") return "FAILED";
  return isRead ? "READ" : "SENT";
}

export type ConversationType = "DIRECT" | "GROUP" | "CHANNEL";
export type ParticipantRole = "OWNER" | "ADMIN" | "MEMBER";

/**
 * Check if message can be deleted by user
 *
 * Rules:
 * - DIRECT: Users can delete any message (delete for me style)
 * - GROUP/CHANNEL:
 *   - OWNER/ADMIN can delete any message
 *   - MEMBER can only delete their own messages
 */
export function canDeleteMessage(
  message: Message,
  userId: string,
  conversationType?: ConversationType,
  userRole?: ParticipantRole,
): boolean {
  // Own messages can always be deleted
  if (message.sender_id === userId) {
    return true;
  }

  // Anything below here is someone ELSE's message.
  // DIRECT: there is no owner/admin in a 1:1 chat — you can only delete your own.
  // (Previously this returned true for ANY message as a "delete for me", but it
  // was wired to a SERVER delete which the gateway rejects — only the sender or a
  // group admin can delete, message-delete/function.go — so it surfaced an error
  // and the message resurrected. A real per-user "delete for me" needs durable,
  // synced hidden-state and is a separate feature.)
  if (!conversationType || conversationType === "DIRECT") {
    return false;
  }

  // GROUP/CHANNEL: only OWNER or ADMIN can delete others' messages. This is the
  // intentional moderation capability and the server enforces it via IsAdmin.
  if (conversationType === "GROUP" || conversationType === "CHANNEL") {
    return userRole === "OWNER" || userRole === "ADMIN";
  }

  return false;
}

/** How long after it was sent a message may still be edited. */
const EDIT_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Whether `userId` may edit `message` at `now`: one rule for the menu that
 * offers Edit and the edit use case that refuses it (`editMessage`). Only the
 * sender's own TEXT message (a message with attachments is never TEXT: a send
 * with files is FILE, IMAGE, VIDEO or AUDIO), not deleted, within the window.
 *
 * In a private group an edit goes only to the members who could read the original,
 * judged on the log rev it was first sealed at (`log_rev`): a message whose rev this
 * device does not hold (a copy from another device of the account received before
 * the rev was kept) is not editable here. This device's own send that is not planned
 * yet (no position) is: its edit waits behind it, and its plan writes the rev first.
 */
export function canEditMessage(
  message: {
    sender_id: string;
    content_type: string;
    deleted_at?: string | null;
    sent_at?: string;
    encryption_version?: number;
    created_seq?: number | null;
    log_rev?: number | null;
  },
  userId: string,
  now: Date,
): boolean {
  if (message.sender_id !== userId) return false;
  if (message.content_type !== "TEXT") return false;
  if (message.deleted_at != null) return false;
  if (message.sent_at === undefined) return false;
  // MUTATION: not checked — the menu offers an edit the planner then refuses by name.
  if (
    message.encryption_version === GROUP_V2_ENCRYPTION_VERSION &&
    message.log_rev == null &&
    message.created_seq != null
  ) {
    return false;
  }
  const age = now.getTime() - Date.parse(message.sent_at);
  return age >= 0 && age <= EDIT_WINDOW_MS;
}
