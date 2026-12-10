/**
 * sendTextMessage — the flagship use case.
 *
 * Atomic local write + outbox enqueue. Returns synchronously fast (no network).
 * Outbox flusher seals the message for its recipients and pushes it to the
 * server in the background (`queuedSend`).
 */

import { mintVersionId } from "@/data/crypto/v2/boundPlaintext";
import { requireSendableBody } from "@/data/crypto/v2/messageBody";
import { generateUUID } from "@/shared/uuid";
import { releaseTapCapsulesWhen } from "@/shared/sendCapsules";
import { WIRE_MESSAGE_MAX_ATTACHMENTS } from "@/data/crypto/v2/wireSizes.gen";
import type { LocalDb, Tx } from "@/infrastructure/db";
import type { IEncryptionService } from "@/infrastructure/crypto/EncryptionService";
import type { MessageRepository } from "@/data/repositories/MessageRepository";
import type { MessageReceiptRepository } from "@/data/repositories/MessageReceiptRepository";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type {
  AttachmentRepository,
  AttachmentType,
} from "@/data/repositories/AttachmentRepository";
import { packAttachmentMetadata } from "@/shared/attachmentDescriptor";
import {
  queuedUploadOp,
  wireDescriptorOf,
  type QueuedUploadFile,
} from "@/core/use-cases/attachments/queuedUploadJob";
import { logger } from "@/infrastructure/logger";
import type { DirectMessageCrypto } from "@/infrastructure/crypto/DirectMessageCrypto";
import type { GroupMessageCrypto } from "@/infrastructure/crypto/GroupMessageCrypto";
import { DIRECT_V2_ENCRYPTION_VERSION } from "@/data/crypto/v2/directEnvelope";
import { isConversationClosed } from "@/data/repositories/conversationWipes";
import { roomPostingIn } from "@/data/repositories/ParticipantRoomRepositories";
import { mayPostInRoom } from "@/shared/roomPosting";
import {
  QUEUED_SEND_OP,
  holdTapSeal,
  queuedSendPayload,
  readQueuedSend,
  sealQueuedSendAtTap,
  type QueuedSend,
} from "./queuedSend";
import { DM_SEND_OP, dmSendPayload } from "@/core/use-cases/dm/sendDm";
import { GRP_SEND_OP, grpSendPayload } from "@/core/use-cases/groups/grpPlanners";
import { isPrivateGroupIn } from "@/core/use-cases/groups/privateGroup";

interface SendTextMessageInput {
  conversationId: string;
  conversationType: "DIRECT" | "GROUP" | "CHANNEL";
  userId: string;
  text: string;
  /** For DIRECT conversations only — the other participant. */
  recipientUserId?: string;
  replyToMessageId?: string;
  mentionedUserIds?: string[];
  /**
   * The message's attachments, SEALED ON THIS PHONE AND NOT UPLOADED:
   * descriptors built by useSendWithAttachments from `sealForUpload` — id, type,
   * size, hash, mime, dimensions, the file key (sealed for this device), the path
   * of the sender's own copy (`local_uri`) and whether a thumbnail was sealed
   * (`has_thumbnail`). None names a stored file (`encrypted_file_url`): where it
   * is stored is learned by the outbox's upload, which writes it into the
   * message's descriptors before the message is sent. One carrying a stored file
   * is refused — the upload has been the outbox's since the tap stopped doing
   * network.
   *
   * The embedded descriptors (message.metadata, which the server and the
   * recipients read) keep only what a recipient needs to render a placeholder:
   * the file keys travel inside the encrypted body, and the sender's own path
   * and flags never leave the phone.
   */
  attachments?: Array<Record<string, unknown>>;
  /** When sending a media-only / voice-memo message, override TEXT default. */
  contentType?: "TEXT" | "IMAGE" | "VIDEO" | "AUDIO" | "FILE";
  /**
   * Optional Open Graph link preview (raw object) for the first URL in
   * the text, fetched sender-side by the caller. Encrypted here as its OWN
   * ciphertext and stored in metadata.linkPreview, so the server sees only opaque
   * bytes — the URL/title stay E2EE. Recipients decrypt + render it. Non-essential:
   * the message sends fine without one.
   */
  linkPreview?: Record<string, unknown> | null;
  /**
   * Optionally caller-provided identity + timestamp. The optimistic-send path
   * (useMessages.sendMessage) generates these synchronously to paint the bubble
   * BEFORE encryption, then passes them here so the persisted DB row shares the
   * SAME message_id — the transient optimistic placeholder is reconciled by id
   * and superseded by this row (no duplicate). Default to fresh values when
   * omitted (every other caller is unchanged).
   */
  messageId?: string;
  sentAt?: string;
  /**
   * This version's id, pre-generated with `messageId` by the
   * optimistic send, so its placeholder and its cached plaintext are keyed on
   * the version the persisted row will hold.
   */
  versionId?: string;
  /**
   * "Send again": the id of a text message of this account that
   * the server refused for good, which this send REPLACES. It is taken off the
   * phone, with its outbox job, in the transaction that writes the new message,
   * so the chat never holds both and never neither. Refused (nothing written)
   * when it is not such a message.
   */
  replacesMessageId?: string;
}

/** Named on the write lane for `db.lane_waited`: a person waits on it. */
const SEND_TEXT_TX = { origin: "send-text" } as const;

interface SendTextMessageDeps {
  db: LocalDb;
  encryption: IEncryptionService;
  messageRepo: MessageRepository;
  receiptRepo: MessageReceiptRepository;
  outbox: OutboxRepository;
  /**
   * When provided AND the message carries attachments, the attachment table
   * row(s) are inserted ATOMICALLY in the same transaction as the message — so
   * the bubble renders media the instant the row lands, with no "📷 emoji" flash
   * while a separate registerAttachment call catches up. Optional: text-only
   * callers omit it.
   */
  attachmentRepo?: AttachmentRepository;
  /**
   * The v2 direct-message machinery. REQUIRED, for every kind of conversation:
   * it seals the copy this device keeps (`sealForSelf`) and opens the file keys
   * of attachments. A send that cannot reach it fails rather than encrypting
   * the v1 way, because a silent downgrade is the one outcome worth crashing
   * over.
   */
  directCrypto?: DirectMessageCrypto;
  /** The v2 group machinery. REQUIRED for GROUP/CHANNEL, for the same reason. */
  groupCrypto?: GroupMessageCrypto;
  /** Test seam for clock injection. */
  now?: () => Date;
}

/** The DomainError code of a send into a request the recipient has not accepted. */
export const MESSAGE_REQUEST_NOT_ACCEPTED = "MESSAGE_REQUEST_NOT_ACCEPTED";

/**
 * A send or an edit into a read-only room by an account that is no owner or
 * admin of its group (`mayPostInRoom`): refused on this device before anything
 * is written. The server's code for the same refusal.
 */
export const ROOM_READ_ONLY = "ROOM_READ_ONLY";

export class DomainError extends Error {
  constructor(
    public readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
    this.name = "DomainError";
  }
}

/**
 * The refused text a "Send again" replaces, taken off this phone
 * in the new message's own transaction. Only a FAILED text message of this
 * account, in this conversation, with no attachments, is replaceable: anything
 * else is not a refusal the user was looking at, and sending would silently
 * delete a message. Its queued send goes with it, unless that job is in flight or
 * settled, which a refused message's is not.
 */
/** The name the person gave an attachment's file, as the tap described it ("" for none). */
function nameOf(a: Record<string, unknown>): string {
  const meta = (a.metadata ?? {}) as Record<string, unknown>;
  const name = meta.filename ?? a.file_name;
  return typeof name === "string" ? name : "";
}

async function takeBackRefusedText(
  replacesMessageId: string,
  input: SendTextMessageInput,
  tx: Tx,
  deps: Pick<SendTextMessageDeps, "messageRepo" | "outbox">,
): Promise<void> {
  const old = await tx.get<{
    sender_id: string;
    conversation_id: string;
    client_status: string | null;
    content_type: string;
    attachments: number;
  }>(
    `SELECT sender_id, conversation_id, client_status, content_type,
            (SELECT COUNT(*) FROM message_attachments a WHERE a.message_id = messages.message_id)
              AS attachments
       FROM messages WHERE message_id = ?`,
    [replacesMessageId],
  );
  if (
    !old ||
    old.sender_id !== input.userId ||
    old.conversation_id !== input.conversationId ||
    old.client_status !== "FAILED" ||
    old.content_type !== "TEXT" ||
    old.attachments > 0
  ) {
    throw new DomainError(
      "NOT_A_REFUSED_TEXT",
      "only a refused text message of this account in this conversation can be replaced",
    );
  }
  let settledOrBusy = false;
  // A DM's send is a `dm.send`, a group's a `message.create`: the op
  // that queued the refused message is the one taken back with it.
  // A private group's is a `grp.send`.
  const sendOp =
    input.conversationType === "DIRECT"
      ? DM_SEND_OP
      : (await isPrivateGroupIn(tx, input.conversationId))
        ? GRP_SEND_OP
        : QUEUED_SEND_OP;
  await deps.outbox.discardIf(sendOp, replacesMessageId, tx, job => {
    settledOrBusy = job.status === "INFLIGHT" || job.status === "SYNCED";
    return !settledOrBusy;
  });
  if (settledOrBusy) {
    throw new DomainError(
      "REPLACED_SEND_NOT_REFUSED",
      "the message to replace is still being sent or was delivered",
    );
  }
  await deps.messageRepo.removeUndelivered(replacesMessageId, tx);
}

export async function sendTextMessage(
  input: SendTextMessageInput,
  deps: SendTextMessageDeps,
): Promise<{ messageId: string }> {
  const startedAt = Date.now();
  logger.info("sendTextMessage.start", {
    conversationId: input.conversationId,
    conversationType: input.conversationType,
    hasRecipient: !!input.recipientUserId,
  });
  // Cheap client-side validation; server re-validates everything. Allow
  // empty text when there's at least one attachment (image-only message).
  const hasAttachments = !!(input.attachments && input.attachments.length > 0);
  if (!input.text.trim() && !hasAttachments) throw new DomainError("EMPTY_MESSAGE");

  const messageId = input.messageId ?? generateUUID();
  const sentAt = input.sentAt ?? (deps.now?.() ?? new Date()).toISOString();
  // This version's identity: random, minted once for the message, so
  // every retry of its seal binds and records the same one. Never a clock.
  const versionId = input.versionId ?? mintVersionId();
  const contentType = input.contentType ?? (hasAttachments ? "FILE" : "TEXT");

  // Build metadata: reply, mentions, attachments.
  const metaObj: Record<string, unknown> = {};
  if (input.replyToMessageId) metaObj.replyTo = input.replyToMessageId;
  if (input.mentionedUserIds && input.mentionedUserIds.length > 0) {
    metaObj.mentioned_user_ids = input.mentionedUserIds;
  }
  const isDirect = input.conversationType === "DIRECT";

  // v2 direct: the per-file keys come out of the descriptors and go into the
  // encrypted body. What stays in `metadata` — CID, size, mime, dimensions —
  // is what the receiver needs to render a placeholder and is not secret. The
  // key is, and the server reads this column.
  //
  // The descriptors arrive with SEALED keys — one representation from the
  // moment of upload, so nothing in the UI has to guess whether a key it is
  // holding is wrapped, sealed or raw. Unsealing happens HERE and only here,
  // because the body is the one place the raw key belongs.
  const attachmentKeys: Record<string, { key: string; thumbnailKey?: string; name?: string }> = {};
  const descriptors: Array<Record<string, unknown>> = [];
  //
  // A GROUP TAKES THE SAME PATH, which it did not until now. Its attachment key
  // used to stay in the descriptor — that is, in the server-readable metadata —
  // wrapped with the v1 conversation key. `AttachmentManager` states the
  // objection to that in its own comment and applies it only to direct
  // messages: a second, weaker key that OUTLIVES the ratchet. A sender chain
  // steps past the key it just used and an archive key is re-minted per era,
  // and neither of those is worth much while the file it protects hangs off a
  // conversation key that never moves.
  //
  // The receiving half already worked for groups (`applyEmbeddedAttachments`
  // takes the keys the body carried and seals them per device) and so did the
  // reading half (it branches on the seal, not on a column). Only the send side
  // short-circuited.
  for (const raw of input.attachments ?? []) {
    const a = { ...raw } as Record<string, unknown>;
    const id = String(a.attachment_id ?? "");
    if (id && typeof a.encryption_key === "string" && deps.directCrypto) {
      const key = await deps.directCrypto.openAttachmentKey(a.encryption_key);
      // The file's name rides with its key, inside the sealed body, and in no
      // plaintext descriptor.
      const name = nameOf(a);
      attachmentKeys[id] = {
        key,
        ...(typeof a.thumbnail_encryption_key === "string"
          ? { thumbnailKey: await deps.directCrypto.openAttachmentKey(a.thumbnail_encryption_key) }
          : {}),
        ...(name ? { name } : {}),
      };
    }
    if (a.encrypted_file_url) {
      throw new DomainError(
        "ATTACHMENT_ALREADY_UPLOADED",
        "an attachment is sent sealed and not uploaded: the outbox uploads it",
      );
    }
    // The keys, the version of a conversation key that no longer wraps
    // anything, and everything that is this device's own stay off the wire.
    descriptors.push(wireDescriptorOf(a));
  }
  if (hasAttachments) metaObj.attachments = descriptors;

  // The link preview travels INSIDE the one encrypted body now, for
  // groups as well as direct messages (see `messageBody`). A second ciphertext
  // in the server-readable metadata column is exactly what v2 removes: for a
  // DM it would mean a second per-device fan-out, and for a group it would
  // leave the preview under a key the sender chain replaced.
  const metadata = Object.keys(metaObj).length > 0 ? JSON.stringify(metaObj) : null;

  // NOTHING HERE TOUCHES THE NETWORK, AND NOTHING IS SEALED FOR THE RECIPIENT. Sealing a message for a contact needs their roster, their
  // prekey bundles, a group's membership chain: it used to run here, before the
  // first local write, so a socket that dropped during it lost the message
  // outright — no row, no outbox job, a red bubble. The tap now commits the
  // message and the job that seals it (`queuedSend`); the outbox flusher seals
  // it when the network allows, and retries it like any write.
  //
  // What the tap does need is local: the text sealed under this device's own
  // key (the copy the row keeps), and which reader the row is stamped for.
  //
  // The two kinds are not a dual path: DIRECT runs the pairwise ratchet (one
  // envelope per recipient DEVICE), a group runs sender keys or the archive
  // key. What must never happen is DIRECT silently falling back to v1, which is
  // why the seal refuses it outright.
  if (!deps.directCrypto) {
    throw new DomainError("DIRECT_CRYPTO_UNAVAILABLE", "v2 direct crypto is not wired");
  }
  let encryptionVersion: number;
  if (isDirect) {
    if (!input.recipientUserId) {
      throw new DomainError("RECIPIENT_REQUIRED", "a direct message needs its recipient");
    }
    encryptionVersion = DIRECT_V2_ENCRYPTION_VERSION;
  } else {
    if (!deps.groupCrypto) {
      throw new DomainError("GROUP_CRYPTO_UNAVAILABLE", "v2 group crypto is not wired");
    }
    // STAMPED FROM WHAT THE CRYPTO LAYER SAYS, not from a constant here. A public
    // group writes an archive message and a private one a sender-key message,
    // and only the layer that read the conversation's model knows which. A
    // constant at this call site would be a second place deciding the format.
    encryptionVersion = await deps.groupCrypto.sendVersionFor(input.conversationId);
  }
  // A direct message with attachments carries the key map even when it is
  // empty; a group's carries it only when it holds a key (as the seal has
  // always been given them).
  const keysForBody = isDirect
    ? hasAttachments
      ? attachmentKeys
      : undefined
    : Object.keys(attachmentKeys).length > 0
      ? attachmentKeys
      : undefined;
  // Within the maxima the server's ceiling is derived from, or refused here, at
  // the tap, by name: past them `message-create` would refuse it for good.
  if ((input.attachments?.length ?? 0) > WIRE_MESSAGE_MAX_ATTACHMENTS) {
    throw new DomainError(
      "TOO_MANY_ATTACHMENTS",
      `${input.attachments!.length} attachments, the most is ${WIRE_MESSAGE_MAX_ATTACHMENTS}`,
    );
  }
  requireSendableBody({
    text: input.text,
    linkPreview: input.linkPreview ?? undefined,
    attachmentKeys: keysForBody,
  });
  // The attachments' upload is a job of its own, ahead of the message's. Its
  // files are named here, before the transaction, so a descriptor that cannot be
  // queued fails the tap and not half of it.
  const uploads: QueuedUploadFile[] = [];
  if (hasAttachments) {
    if (!deps.attachmentRepo) {
      throw new DomainError("ATTACHMENT_REPO_UNAVAILABLE", "the attachment rows cannot be written");
    }
    for (const raw of input.attachments!) {
      const name = nameOf(raw as Record<string, unknown>);
      if (!raw.attachment_id || !name) {
        throw new DomainError(
          "ATTACHMENT_UNNAMED",
          "an attachment needs its id and its file name to be queued",
        );
      }
      uploads.push({
        attachment_id: String(raw.attachment_id),
        file_name: name,
        mime_type: String(raw.mime_type ?? "application/octet-stream"),
        thumbnail: raw.has_thumbnail === true,
      });
    }
  }

  // Kept in memory for the send on its way (`sendCapsules.ts`): its row is sent from it, vault or
  // not, until the row settles or the background time ends. A tap that writes nothing lets it go
  // at once.
  const selfSealed = await deps.directCrypto.sealForSelf(
    input.text,
    input.linkPreview ?? undefined,
    keysForBody,
    { tap: true },
  );

  // A public group's row the tap seals itself once it has committed (`sealQueuedSendAtTap`).
  let sealAtTap = null as {
    outboxId: string;
    queued: QueuedSend;
    settle: (seal: Promise<unknown> | null) => void;
  } | null;
  // Atomic local persistence. No sessions or chain are stepped here, so there is
  // no state to race for and nothing to retry (the seal has both: `queuedSend`).
  const persisted = deps.db.runInTransaction(async tx => {
    // Erased from this device while the send was being prepared:
    // the send fails where the user sees it, rather than leaving one row of
    // a conversation that no longer exists here.
    if (await isConversationClosed(tx, input.conversationId)) {
      throw new Error("This conversation is no longer on this device");
    }
    // A MESSAGE REQUEST CARRIES NO MESSAGE. The screen offers no
    // input in a request that has not been accepted, and this is the same
    // line for every other caller: nothing is written, not even a row to fail
    // later, because the server refuses it for good (`message_request_not_accepted`)
    // and a row that can only fail would sit in the chat as a red bubble. Read
    // inside the transaction, the status as this device then holds it: a
    // request accepted a moment ago is only known here once its event landed.
    const request = await tx.get<{ conversation_type: string; status: string | null }>(
      `SELECT conversation_type, status FROM conversations WHERE conversation_id = ?`,
      [input.conversationId],
    );
    if (request?.conversation_type === "DIRECT" && request.status === "PENDING_ACCEPTANCE") {
      throw new DomainError(
        MESSAGE_REQUEST_NOT_ACCEPTED,
        "a message request carries no message: it can be written to once it is accepted",
      );
    }
    // A READ-ONLY ROOM IS POSTED IN BY ITS GROUP'S OWNER AND ADMINS. The
    // composer closes for a member; this is the same line for every other
    // caller and for the instant between the room closing and the composer
    // following: nothing is written, because the server refuses it for good
    // (`ROOM_READ_ONLY`). Read inside the transaction, as this device then
    // holds the room and the role.
    const posting = await roomPostingIn(tx, input.conversationId, input.userId);
    if (!mayPostInRoom(posting.room, posting.groupRole)) {
      throw new DomainError(
        ROOM_READ_ONLY,
        "this room is read only: its group's owner and admins post",
      );
    }
    await deps.messageRepo.insertLocal(
      {
        message_id: messageId,
        conversation_id: input.conversationId,
        sender_id: input.userId,
        encrypted_content: selfSealed,
        content_type: contentType,
        reply_to_message_id: input.replyToMessageId ?? null,
        metadata,
        encryption_version: encryptionVersion,
        sent_at: sentAt,
        version_id: versionId,
      },
      tx,
    );

    // Atomic attachment rows — the bubble's single source of truth is the
    // message_attachments table, so inserting here means the persisted row is
    // COMPLETE the moment the optimistic placeholder is superseded → no
    // image→emoji→image flicker. The rows are PENDING and name no stored file
    // yet (the outbox's upload fills it in); the bubble draws from the sender's
    // own copy (`client_local_path`) meanwhile. Mirrors the field mapping the
    // upload's completion uses (key_version + thumbnail_encryption_key ride in
    // metadata JSON).
    if (hasAttachments) {
      for (const raw of input.attachments!) {
        const a = raw as Record<string, unknown>;
        const dmeta = (a.metadata ?? {}) as Record<string, unknown>;
        await deps.attachmentRepo!.insertLocal(
          {
            attachment_id: String(a.attachment_id),
            message_id: messageId,
            attachment_type: a.attachment_type as AttachmentType,
            file_name: nameOf(a) || null,
            // Not stored yet. '' is the representation the table already has for
            // "the file is not known" (a stub awaiting its url); the status says
            // whose upload it is.
            encrypted_file_url: "",
            // Sealed for this device: the raw file key must not sit in this
            // database's rows in the clear (the file is encrypted at rest,
            // an open one is not) any more than the message body may.
            // Already sealed by the tap; stored verbatim.
            encryption_key: (a.encryption_key as string) ?? null,
            file_size: (a.file_size as number) ?? null,
            mime_type: (a.mime_type as string) ?? null,
            thumbnail_url: null,
            metadata: packAttachmentMetadata(
              dmeta,
              a.key_version,
              a.thumbnail_encryption_key as string | undefined,
            ),
            uploaded_at: sentAt,
            file_hash: (a.file_hash as string) ?? null,
            client_local_path: (a.local_uri as string) ?? null,
            client_upload_status: "PENDING",
            client_upload_progress: null,
          },
          tx,
        );
      }
    }

    if (input.replacesMessageId) {
      await takeBackRefusedText(input.replacesMessageId, input, tx, deps);
    }

    await deps.receiptRepo.insertSentLocal(
      {
        message_id: messageId,
        conversation_id: input.conversationId,
        user_id: input.userId,
        timestamp: sentAt,
      },
      tx,
    );

    // Bump conversation timestamp so chat list re-sorts
    await tx.execute(
      `UPDATE conversations
       SET last_message_at = ?, updated_at = ?
       WHERE conversation_id = ?`,
      [sentAt, sentAt, input.conversationId],
    );

    // The message waits for its files: the create is the upload's CHILD, so it
    // cannot reach the server before the content ids are in it.
    const upload = hasAttachments
      ? await deps.outbox.enqueue(
          tx,
          queuedUploadOp({
            message_id: messageId,
            conversation_id: input.conversationId,
            files: uploads,
          }),
        )
      : null;
    if (isDirect) {
      // A DM goes by deposits, never by an RPC: ONE `dm.send`
      // row, which the deposit scheduler plans (its position, the event) and
      // seals per recipient device when it sends. The upload of its files is
      // its parent, as for a group's create.
      await deps.outbox.enqueue(tx, {
        op: DM_SEND_OP,
        idempotency_key: messageId,
        conversation_id: input.conversationId,
        parent_outbox_id: upload?.outbox_id,
        payload: dmSendPayload({
          message_id: messageId,
          conversation_id: input.conversationId,
          peer_user_id: input.recipientUserId as string,
          sender_id: input.userId,
          version_id: versionId,
          sent_at: sentAt,
          self_sealed: selfSealed,
        }),
      });
      return;
    }
    // A PRIVATE group goes by deposits too: ONE `grp.send` row, whose
    // planner steps the sender chain once and deposits to each member. The server
    // never sees the group, so `message.create` is for public groups alone.
    if (await isPrivateGroupIn(tx, input.conversationId)) {
      await deps.outbox.enqueue(tx, {
        op: GRP_SEND_OP,
        idempotency_key: messageId,
        conversation_id: input.conversationId,
        parent_outbox_id: upload?.outbox_id,
        payload: grpSendPayload({
          message_id: messageId,
          conversation_id: input.conversationId,
          sender_id: input.userId,
          version_id: versionId,
          sent_at: sentAt,
          self_sealed: selfSealed,
        }),
      });
      return;
    }
    // Everything the server takes except the ciphertext, which the first seal makes.
    const queuedPayload = queuedSendPayload(
      {
        message_id: messageId,
        conversation_id: input.conversationId,
        sender_id: input.userId,
        content_type: contentType,
        reply_to_message_id: input.replyToMessageId ?? null,
        metadata,
        encryption_version: encryptionVersion,
        sent_at: sentAt,
        version_id: versionId,
      },
      {
        kind: "group",
        user_id: input.userId,
        recipient_user_id: null,
        version_id: versionId,
        sent_at: sentAt,
        self_sealed: selfSealed,
      },
    );
    const queuedRow = await deps.outbox.enqueue(tx, {
      op: QUEUED_SEND_OP,
      idempotency_key: messageId,
      conversation_id: input.conversationId,
      parent_outbox_id: upload?.outbox_id,
      payload: queuedPayload,
    });
    // A public group's message with no files: its first seal is the tap's own, below, and no
    // pass seals the row before it has run. One with files is sealed when its upload completes,
    // by the outbox (it waits for the unlock if it must).
    if (!hasAttachments) {
      sealAtTap = {
        outboxId: queuedRow.outbox_id,
        queued: readQueuedSend(queuedPayload)!,
        settle: holdTapSeal(queuedRow.outbox_id),
      };
    }
  }, SEND_TEXT_TX);
  try {
    await releaseTapCapsulesWhen(persisted, [selfSealed]);
  } catch (err) {
    sealAtTap?.settle(null);
    throw err;
  }
  // Sealed before the tap resolves, while the history is open: the row then carries the sealed,
  // signed payload, and a lock that comes next stops nothing (`sealQueuedSendAtTap`).
  if (sealAtTap && deps.groupCrypto && deps.directCrypto) {
    const { outboxId, queued, settle } = sealAtTap;
    // Only a row the outbox would take now: never sealed ahead of one it is held behind.
    // MUTATION: sealed whatever the selector holds — a message seals under a key not landed.
    const selectable = await deps.outbox.selectableNow(outboxId).catch(() => false);
    const sealing = !selectable
      ? Promise.resolve()
      : sealQueuedSendAtTap(
          { outboxId, queued },
          {
            db: deps.db,
            outbox: deps.outbox,
            messageRepo: deps.messageRepo,
            directCrypto: deps.directCrypto,
            groupCrypto: deps.groupCrypto,
          },
        );
    settle(sealing);
    await sealing;
  } else {
    sealAtTap?.settle(null);
  }

  logger.info("sendTextMessage.persisted", {
    messageId,
    conversationType: input.conversationType,
    total_ms: Date.now() - startedAt,
  });

  return { messageId };
}
