/**
 * Types for useMessages hook
 */

import type { ContentType, Message, User } from "@/db/types";
import type { ReactionRow } from "@/data/repositories/MessageReactionRepository";
import type { LinkPreview } from "@/features/chats/services/linkPreview";
import type { ConversationOnScreen } from "@/features/chats/onScreenRead";
import type { RetryDisplay } from "./shutFlags";
import type { NewerEdge } from "./messageWindow";
import type { SeqRange } from "@/shared/seqRanges";
import type { SendAction } from "@/shared/sendFailure";
import type { EditState } from "@/shared/editState";
import type { SendHold } from "@/shared/suspensionOps";

export type MessageDeliveryStatus = "pending" | "sent" | "delivered" | "read" | "failed";

/**
 * Decrypted message type. Reactions + sender row are bundled into the
 * message from a single atomic SQL query (see
 * `MessageRepository.listByConversationEnriched`) so MessageBubble can
 * render the whole row in one commit — no async cascade between messages
 * appearing and reactions popping in afterwards (industry-standard pattern
 * for how a mature local-first client structures its chat read path).
 */
export interface DecryptedMessage extends Message {
  decrypted_content: string;
  decrypt_error?: boolean;
  /**
   * Transient decrypt failure — the group key/share has not synced to
   * this device YET (freshly joined/invited member, or a doze-delayed key
   * delivery). Distinct from decrypt_error (a genuine permanent failure, e.g. a
   * changed recovery phrase). The UI shows a "Waiting for the group key…" loader
   * for this state instead of the alarming "Unable to decrypt", and it self-heals
   * the moment applyGroupKeyCreated stores the share (which re-emits
   * messages_changed → re-decode).
   */
  decrypt_pending?: boolean;
  /**
   * The account's history is locked: the row is
   * intact and opens the moment the device's history vault does, which re-reads
   * the window (`history_unlocked`). Not `decrypt_error` (nothing is wrong) and
   * not `decrypt_pending` (no key is on its way): drawn as waiting.
   */
  decrypt_locked?: boolean;
  /**
   * No session with the sender's device is held here: the message
   * rides a session this device never had or no longer has, and opens when the
   * sender's handshake lands or when the sender, asked again, starts a new
   * session (class `session`). Neither `decrypt_pending` — that is a
   * key in flight, a skeleton that ChatScreen folds into one "Loading
   * messages…" spinner — nor a failure: it is waiting on the SENDER, and the
   * retry line (`retry_display`) says whether the sender was asked.
   */
  decrypt_awaiting_session?: boolean;
  /**
   * The message names a cipher suite this build does not implement.
   *
   * Neither of the two above, and the distinction is the point: the ciphertext
   * is intact and correctly addressed, so nothing is wrong with it
   * (`decrypt_error` would be a lie), and no amount of waiting will produce the
   * primitives (`decrypt_pending` would be a spinner that never ends). The one
   * true remedy is a newer build, so this state exists to be able to say that.
   */
  decrypt_unsupported?: boolean;
  /**
   * Provably never openable on THIS device: sealed before it held the key, or
   * only to devices that existed before it.
   *
   * Not an error — nothing is wrong with the message, it simply predates this
   * device's keys — and not pending, because nothing on its way will open it.
   * Folded into either, the user is told to wait forever or that something
   * broke; named, the screen can say what is true.
   */
  decrypt_unopenable?: boolean;
  /**
   * The sender's app did not know this device yet when it sent: its
   * roster was older. The device was there — so not "before this device" —
   * and its sender can be asked for it.
   */
  decrypt_not_addressed?: boolean;
  /**
   * This device asked the sender for this message again, and what
   * came of it: drawn under a row that has not opened (`retryDisplayFor`).
   */
  retry_display?: RetryDisplay;
  /**
   * The server no longer held the body when this device came for it: the
   * 30-day cap passed while the device was away. Its own
   * fact — the message was there and is gone — not a key that failed.
   */
  decrypt_expired?: boolean;
  /**
   * A group message this device sent, with no readable copy here: its own
   * sender chain stepped past it, so nothing will ever open it on this device.
   * Not "waiting for a key".
   */
  decrypt_own_not_kept?: boolean;
  /**
   * Sent from a device its account has since removed: refused
   * because the sender device's standing is judged when the message is opened.
   * Not a key or decrypt failure, and not waiting.
   */
  decrypt_sender_revoked?: boolean;
  /**
   * Why a message of ours did not go out, when that is something to tell the
   * user — "Not delivered — their device is inactive", or, for a
   * PARKED one, that it is sent again at the next start. A FAILED
   * message with no note fails for reasons the red mark alone covers.
   */
  failure_note?: string;
  /**
   * What the user can do about a message of ours that did not go out: send a
   * parked one now, or send a refused text again as a new message
   * (`sendActionOf`). Absent when there is nothing to do.
   */
  send_action?: SendAction;
  /**
   * Why a message of ours, still PENDING, is not being sent: its
   * send is a write the account's suspension holds, sent by itself at the lift.
   * Absent when nothing holds it.
   */
  send_hold?: SendHold;
  /**
   * This device's own edit of the text shown: PENDING or PARKED
   * while the server has not settled it, FAILED once refused (the text is then
   * the server's again). Absent when the text shown is the server's. The
   * message's own `client_status` is its create's and says nothing of an edit.
   */
  edit_state?: EditState;
  /** What became of a parked or refused edit, in words (`editFailureNote`). */
  edit_note?: string;
  attachments?: any[];
  /** Raw reaction rows for this message, populated by the enriched read. */
  rawReactions?: ReactionRow[];
  /** Sender user row, populated by the enriched read. */
  sender?: User | null;
  /**
   * User rows for every reactor on this message, keyed by user_id. Bundled
   * atomically by the enriched read so MessageReactions can render reactor
   * avatars synchronously on first commit (no async SQL fetch, no "?" flash).
   */
  reactionUsers?: Record<string, User>;
  /**
   * Decrypted Open Graph link preview for the first URL in the message.
   * Generated sender-side and carried E2EE as its own ciphertext inside the
   * (plaintext) metadata column, so the server never sees the URL/title — it is
   * decrypted here at render time. Absent when the message has no link or the
   * preview could not be built.
   */
  linkPreview?: LinkPreview;
}

export interface UseMessagesOptions {
  conversationId: string;
  enableRealtime?: boolean;
  userId?: string; // Current user ID for unread tracking
  decrypt?: boolean;
}

export interface SendMessageOptions {
  contentType?: ContentType;
  replyTo?: string;
  metadata?: Record<string, any>;
  // Attachments built by useSendWithAttachments. The encryption_key field
  // is already encrypted with the conversation key (see
  // AttachmentManager.uploadAttachment) so the array is safe to embed in
  // the unencrypted message.metadata column — only conversation members
  // can derive the per-file key.
  attachments?: Array<Record<string, unknown>>;
  /**
   * A refused text message this send replaces ("Send again"):
   * taken off the phone in the same transaction that writes the new one.
   */
  replaces?: string;
  /**
   * The person removed this draft's link preview (the card's ×): the
   * send carries none. The composer's word (`useComposerLinkPreview`).
   */
  withoutLinkPreview?: boolean;
}

/**
 * What a jump came to. Three facts, not two: a message the server
 * does not have is not a message that could not be asked for.
 */
export type JumpOutcome =
  /** The list now holds the message, in the window around it. */
  | "shown"
  /** Neither this device nor the server has it: deleted, or not in this conversation. */
  | "missing"
  /** It could not be fetched (offline, a server error, a membership not yet confirmed). */
  | "failed";

export interface UseMessagesReturn {
  messages: DecryptedMessage[];
  loading: boolean;
  error: Error | null;
  /** More lies below the window: on this device, or on the server. */
  hasMore: boolean;
  /** The last fetch of what lies below the window failed; `loadMore` asks again. */
  olderFillFailed: boolean;
  /**
   * Past the newest end of the window: the live edge (the window follows new
   * messages), more of the range on this device, or a gap to fetch.
   */
  newerEdge: NewerEdge;
  /** The window reaches the newest messages; false after a jump into the past. */
  isLive: boolean;
  /**
   * Changes when the window is REPLACED (a jump, back to the newest) and never
   * when it grows: the list is keyed on it, so it remounts on the new window.
   */
  viewEpoch: number;
  /**
   * The lowest position the window shows — 0 when it reaches the start of the
   * conversation, null before the first read. What the unread divider waits
   * for: a first unread message below it is not in the list yet.
   */
  windowFloorSeq: number | null;
  /**
   * The ranges this device holds of the conversation, as the last window read
   * saw them; null before the first read. What in-chat search reads
   * to say whether older history is on the device (`olderHistoryOnDevice`).
   */
  heldRanges: SeqRange[] | null;

  // Actions
  /** Older messages: a page from the device, or the gap below fetched. */
  loadMore: () => Promise<void>;
  /** Newer messages, back from a jump: a page from the device, or the gap above fetched. */
  loadNewer: () => Promise<void>;
  /**
   * REPLACE the window with the range holding one message, around it —
   * fetching the context first when this device does not hold it.
   */
  showAroundMessage: (messageId: string) => Promise<JumpOutcome>;
  /** REPLACE the window with one starting just under a read cursor at `seq`. */
  showFromSeq: (seq: number) => Promise<JumpOutcome>;
  /** Back to the newest messages, the live window. */
  returnToLatest: () => Promise<void>;
  refresh: () => Promise<void>;
  /**
   * Resolves the message once it is written locally, or `undefined` when the local
   * write failed (the placeholder is marked FAILED).
   */
  sendMessage: (content: string, options?: SendMessageOptions) => Promise<Message | undefined>;
  addLocalOptimisticMessage: (content: string, options?: SendMessageOptions) => Message;
  updateOptimisticMessage: (messageId: string, updates: { metadata?: Record<string, any> }) => void;
  removeOptimisticMessage: (messageId: string) => void;
  editMessage: (messageId: string, newContent: string) => Promise<void>;
  /**
   * "Send again" on a refused text message: the same words as a
   * NEW message through the optimistic send; the refused one leaves with it.
   */
  sendAgain: (message: DecryptedMessage) => Promise<void>;
  deleteMessage: (messageId: string) => Promise<void>;
  deleteMessages: (messageIds: string[]) => Promise<{ success: string[]; failed: string[] }>;
  /**
   * The conversation in front, for the on-screen reader: its read target and a read
   * through it, bound to this conversation and user. Null when there is none.
   */
  onScreenRead: () => ConversationOnScreen | null;

  // Real-time indicators
  typingUsers: { userId: string; username?: string }[];
  deliveryStatus: Record<string, "pending" | "sent" | "delivered" | "read" | "failed">;
}
