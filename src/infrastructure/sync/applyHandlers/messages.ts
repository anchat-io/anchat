/**
 * SyncEngine apply* handlers for the messages slice.
 *
 * Each handler is registered on the SyncEngine at app boot and called per
 * inbound event of its type. All writes go via the relevant repository (which
 * already enforces the right SQL shape + emit contract).
 *
 */

import { noteOwnReadLanded } from "@/infrastructure/delivery/ownReadLanded";
import type { MessageAddressedDeviceRepository } from "@/data/repositories/RetryRecordRepositories";
import { isVersionId } from "@/data/crypto/v2/boundPlaintext";
import { isConversationClosed } from "@/data/repositories/conversationWipes";
import {
  versionOf,
  type MessageRepository,
  type StoredVersion,
} from "@/data/repositories/MessageRepository";
import type { MessageReactionRepository } from "@/data/repositories/MessageReactionRepository";
import type { MessagePinRepository } from "@/data/repositories/MessagePinRepository";
import type { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import type { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import type { ApplyHandler, SyncEngine } from "@/infrastructure/sync/SyncEngine";
import { packAttachmentMetadata } from "@/shared/attachmentDescriptor";
import { isUserPurged } from "@/data/repositories/purgedUsers";
import type { Tx } from "@/infrastructure/db";
import { canonicalSeq } from "./_seq";
import { isGroupV2Payload } from "@/data/crypto/v2/groupEnvelope";
import { isArchivePayload } from "@/data/crypto/v2/archiveEnvelope";
import type { GroupMessageCrypto } from "@/infrastructure/crypto/GroupMessageCrypto";
import { isSealedMessageContent } from "@/data/crypto/v2/secretStore";
import type { AttachmentKeyEntry } from "@/data/crypto/v2/messageBody";
import { encodeRowCaps } from "@/data/crypto/v2/fetchCaps";
import type { DirectMessageCrypto } from "@/infrastructure/crypto/DirectMessageCrypto";
import { logger } from "@/infrastructure/logger";
import type { MessageOpenStateRepository } from "@/data/repositories/MessageOpenStateRepository";
import type { MessageRetryRepository } from "@/data/repositories/MessageRetryRepository";
import { groupOpenState } from "@/core/use-cases/messages/openVerdict";

/**
 * Parse the attachment descriptors embedded in a message's `metadata` JSON.
 * The embed is the WIRE TRANSPORT that lets the receiver populate the
 * message_attachments table (the single render source) the instant the message
 * lands — applyMessageNew writes these into the table; the bubble reads the table.
 */
function parseEmbeddedAttachments(metadata: string | null): Array<Record<string, any>> {
  if (!metadata) return [];
  try {
    const parsed = JSON.parse(metadata) as { attachments?: Array<Record<string, any>> };
    return Array.isArray(parsed.attachments) ? parsed.attachments : [];
  } catch {
    return [];
  }
}

/**
 * Materialize `message_attachments` rows from a message's embedded metadata
 * descriptors. The embed is the wire transport; this table is the single render
 * source the bubble reads (a message with content_type IMAGE/VIDEO/FILE but no
 * attachment row renders the "No longer stored on the network" placeholder).
 *
 * This MUST run on EVERY delivery path — the live `message.new` apply AND the
 * backfill / message-history apply — so a device that receives a message via
 * catch-up (a late group joiner, a reinstall, or a logout→login with a wiped
 * local DB) materializes the same rows a live receiver would. Previously
 * only applyMessageNew populated the table, so any history-delivered image
 * showed the placeholder even though the CID + keys were sitting in `metadata`.
 * Idempotent via `upsertFromSync` (a later live `attachment.uploaded`/`message.new`
 * finds the row and no-ops, preserving the crypto keys).
 *
 * `keys` is how a v2 direct message supplies what its descriptors deliberately
 * do NOT carry: the per-file keys travel inside the encrypted body, so the
 * metadata embed the server relayed has none. Sealed before they are written,
 * because a raw file key in this database would undo for the file exactly what
 * sealing does for the message.
 */
export async function applyEmbeddedAttachments(
  attachmentRepo: AttachmentRepository,
  messageId: string,
  metadata: string | null | undefined,
  uploadedAt: string,
  serverSeq: number,
  tx: Tx,
  keys?: {
    values: Record<string, AttachmentKeyEntry>;
    seal: (rawHex: string) => Promise<string>;
  },
): Promise<void> {
  // Only for a message that was stored: one refused (a purged sender, an erased
  // conversation) must not leave its attachment rows — and their keys — behind.
  const stored = await tx.get<{ c: number }>(
    `SELECT 1 AS c FROM messages WHERE message_id = ? LIMIT 1`,
    [messageId],
  );
  if (!stored) return;
  for (const a of parseEmbeddedAttachments(metadata ?? null)) {
    // A string, as the server requires: String(5) would make "5".
    if (typeof a.attachment_id !== "string" || !a.attachment_id || !a.encrypted_file_url) continue;
    const displayMeta = a.metadata && typeof a.metadata === "object" ? a.metadata : {};
    const fromBody = keys?.values[a.attachment_id as string];
    const sealedKey = fromBody ? await keys!.seal(fromBody.key) : null;
    const sealedThumbKey = fromBody?.thumbnailKey
      ? await keys!.seal(fromBody.thumbnailKey)
      : undefined;
    const verdict = await attachmentRepo.upsertFromSync(
      {
        attachment_id: String(a.attachment_id),
        message_id: messageId,
        attachment_type: ((a.attachment_type as string) || "FILE") as
          "IMAGE" | "VIDEO" | "AUDIO" | "FILE",
        // From the sealed body alone: the plaintext descriptor
        // carries no name.
        file_name: fromBody?.name ?? null,
        // The stored file's id as the descriptor names it (migration 0309): bare,
        // as every row carries it. One of an older build (a content id) is kept as
        // it came and named by the download (`NotAStoredFileError`).
        encrypted_file_url: a.encrypted_file_url as string,
        encryption_key: sealedKey ?? (a.encryption_key as string | undefined) ?? null,
        file_size: (a.file_size as number | undefined) ?? null,
        mime_type: (a.mime_type as string | undefined) ?? null,
        thumbnail_url: (a.thumbnail_url as string | undefined) ?? null,
        metadata: packAttachmentMetadata(
          displayMeta,
          a.key_version,
          sealedThumbKey ?? (a.thumbnail_encryption_key as string | undefined),
        ),
        uploaded_at: uploadedAt ?? new Date().toISOString(),
        file_hash: (a.file_hash as string | undefined) ?? null,
        server_seq: serverSeq,
        // The caps ride in the sealed body beside the key: the
        // download needs them and no credential. Not sealed again: a cap opens
        // one stored ciphertext, which the key still guards.
        fetch_caps: fromBody?.caps
          ? encodeRowCaps({
              caps: fromBody.caps,
              ...(fromBody.thumbCaps ? { thumbCaps: fromBody.thumbCaps } : {}),
            })
          : null,
      },
      tx,
    );
    if (verdict === "held-by-another-message") {
      // This message's descriptor names an attachment another message holds.
      // That one keeps it; this message renders without it.
      logger.warn("attachments.id_held_by_another_message", {
        messageId,
        attachmentId: String(a.attachment_id),
      });
    }
  }
}

export interface MessageApplyDeps {
  messageRepo: MessageRepository;
  /**
   * "This device holds this version" for the server's owed queue,
   * queued in the transaction that stored the row.
   */
  /**
   * Why a row that stays unopened did not open (migration 0060), written
   * here where the judgement is made and cleared when the row finally opens.
   * Required: the screen reads it instead of guessing from the bytes.
   */
  messageOpenStateRepo: MessageOpenStateRepository;
  /** Who each opened direct version was meant for, from its bound body. */
  addressedDevices: Pick<MessageAddressedDeviceRepository, "record">;
  /**
   * A newer version of a message this device holds opened, not sealed to this
   * device: recorded to be asked for, while the text held stays.
   */
  messageRetryRepo: Pick<MessageRetryRepository, "notePendingVersion">;
  reactionRepo: MessageReactionRepository;
  messagePinRepo: MessagePinRepository;
  attachmentRepo: AttachmentRepository;
  participantRepo: ConversationParticipantRepository;
  /**
   * Returns the currently-authenticated user id, or null when logged out.
   * Function form (not a captured value) so handler invocations always see
   * the latest auth state — important because the SyncEngine is constructed
   * once at boot and reused across logout/login cycles.
   */
  selfUserId: () => string | null;
  /**
   * The v2 direct-message reader. Absent only in group-only test harnesses; a
   * v2 row arriving without it is stored UNOPENED rather than dropped, so the
   * message is not lost and the failure is visible at render.
   */
  directCrypto?: DirectMessageCrypto;
  /** The v2 group reader. Same contract as `directCrypto`, for group payloads. */
  groupCrypto?: GroupMessageCrypto;
  /**
   * Records that a group is waiting on a sender key. PURE — the fetch happens
   * after the sync batch settles, because this runs inside the transaction that
   * advances the topic cursor.
   */
  enqueueSenderKeyPull?: (conversationId: string) => void;
  /**
   * Ask for a missing key, rate-limited per conversation.
   *
   * Distinct from `enqueueSenderKeyPull`, which records intent for a row that
   * just arrived and is drained once per settled batch — naturally bounded by
   * how often batches happen. An ephemeral signal has no such floor: it is
   * broadcast to the conversation topic, so the device that ASKED hears its own
   * question and would answer it by asking again. This one has the floor.
   */
  requestKeyReconcile?: (conversationId: string, opts?: { immediate?: boolean }) => void;
  /**
   * A member's device reports that it cannot open sealed envelopes from the
   * members it names. Recorded by the group crypto, acted on by the next
   * reconcile of that conversation — see `GroupMessageCrypto.noteUnopenable`.
   */
  noteUnopenable?: (input: {
    conversationId: string;
    unopenableFrom: string[];
    reporterUserId: string;
    reporterDeviceId: string;
  }) => boolean;
  /**
   * The card key an opened GROUP message carried, as its proved sender's
   * (`ProfileDistribution.receiveMessageCardKey`), in the message's transaction.
   * It never throws, and what follows the commit is the port's own to run.
   * Never asked for a direct message: a DM carries no key.
   */
  onMessageCardKey?: (
    senderUserId: string,
    key: { epoch: number; key: Uint8Array },
    tx: Tx,
  ) => Promise<void>;
}

/**
 * What it takes to OPEN an incoming message, as opposed to apply one.
 *
 * Narrower than `MessageApplyDeps` on purpose: opening is shared with the
 * backfill, which writes message rows without going through any handler. The
 * rule — a path that writes message rows owes everything
 * the live apply owes — is only enforceable if the owed part can be imported,
 * and it could not be while it demanded receipts, reactions and pins it never
 * touches.
 */
export type IncomingMessageOpenDeps = Pick<
  MessageApplyDeps,
  | "messageRepo"
  | "messageOpenStateRepo"
  | "directCrypto"
  | "groupCrypto"
  | "enqueueSenderKeyPull"
  | "messageRetryRepo"
  | "onMessageCardKey"
>;

/**
 * Open an incoming GROUP message.
 *
 * Separated from the direct path because the outcomes differ in a way the
 * caller must see: `awaiting-key` is the one refusal that is RETRYABLE — the
 * key is in flight or one pull away — so the row is stored UNOPENED and a
 * later delivery or a later read opens it. Storing nothing would lose a
 * message that is about to become readable.
 */
async function openIncomingGroup(
  deps: IncomingMessageOpenDeps,
  data: Record<string, unknown>,
  content: string,
  raiseAnchors: Array<() => Promise<void>>,
  tx: Tx,
  /** This device already holds a readable copy of the message. */
  storedSealed: boolean,
  /** The version delivered — what the body must be bound to. */
  versionId: string,
): Promise<{
  content: string;
  drop: boolean;
  alreadyOpened?: boolean;
  raiseAnchors: Array<() => Promise<void>>;
  attachmentKeys?: Record<string, { key: string; thumbnailKey?: string; name?: string }>;
}> {
  const messageId = data.message_id as string;
  if (!deps.groupCrypto) {
    logger.error("applyMessage: v2 group message with no reader wired", undefined, { messageId });
    return { content, drop: false, raiseAnchors };
  }

  // THIS DEVICE'S clock, not the server's timestamp on the event. The time
  // here bounds how long a kept key lives, and a gateway that stamps the event
  // could otherwise make a key live forever. Whether
  // the sending device has lapsed is not judged on it: the sender judges read
  // server time (`ServerClock`).
  const nowMs = Date.now();
  const opened = await deps.groupCrypto.open({
    payload: content,
    conversationId: data.conversation_id as string,
    senderUserId: data.sender_id as string,
    messageId,
    versionId,
    sentAt: data.sent_at as string,
    editedAt: (data.edited_at as string | null) ?? null,
    nowIso: new Date(nowMs).toISOString(),
    nowMs,
    tx,
  });

  if (opened.ok) {
    // The sender chain stepped by opening this, and that step commits with the
    // row — or the next message from that member would be opened against a
    // chain that already spent the key it needs.
    await opened.commit(tx);
    await deps.messageOpenStateRepo.clear(messageId, tx);
    // The author's card key rode the message: handed over here, in the transaction
    // that stores it, as the key of the account the open PROVED (`opened.senderUserId`:
    // the archive signature's, or the sender chain's) — on the live apply, on a
    // history page and on the backfill alike, since each of them opens through here.
    // MUTATION: not handed over — a newcomer reads the history with no names on it.
    // MUTATION: `data.sender_id` in its place — the owner is whatever the server's
    //   row says, and a reader that ever stopped holding the two equal would let the
    //   server choose whose card a key is stored as.
    if (opened.profileKey) {
      await deps.onMessageCardKey?.(opened.senderUserId, opened.profileKey, tx);
    }
    return {
      content: await deps.directCrypto!.sealForSelf(
        opened.text,
        opened.linkPreview,
        opened.attachmentKeys,
      ),
      drop: false,
      raiseAnchors,
      attachmentKeys: opened.attachmentKeys,
    };
  }

  // A message this device sent. With a readable copy
  // here, that copy is the message: nothing is written over it. Without one,
  // it is stored as it arrived and says what it is — sent from here, its text
  // not kept here — never "waiting for a key" that cannot come.
  if (opened.reason === "sent-by-this-device") {
    if (storedSealed) {
      // Named, because this is also where an edit of this device's that the
      // server refused stays on screen while the others show the accepted one.
      logger.debug("applyMessage: own group message, the copy held is kept", { messageId });
      return { content, drop: true, alreadyOpened: true, raiseAnchors };
    }
    await deps.messageOpenStateRepo.record(
      {
        messageId,
        versionId,
        state: "sent-here-not-kept",
        reason: opened.reason,
        detail: opened.reason,
      },
      tx,
    );
    logger.info("applyMessage: own group message with no copy here", { messageId });
    return { content, drop: false, raiseAnchors };
  }

  // Kept as it arrived. `awaiting-key` becomes readable later; every other
  // refusal is a real event, and a message that quietly never existed is worse
  // than one that says it cannot be read.
  const fields = {
    messageId,
    reason: opened.reason,
    detail: "detail" in opened ? opened.detail : undefined,
  };
  const state = groupOpenState(opened.reason, fields.detail);
  // A fault of this device is never the message's verdict: the apply's
  // transaction is rolled back and the event is applied again.
  if (state === null) {
    throw new Error(`applyMessage: a local open fault (${opened.reason}) for ${messageId}`);
  }
  await deps.messageOpenStateRepo.record(
    {
      messageId,
      versionId,
      state,
      reason: opened.reason,
      detail: fields.detail ?? opened.reason,
    },
    tx,
  );
  if (opened.reason === "awaiting-key") {
    // Expected, and temporary: the body won the race against its own key.
    // Recording it is what makes "temporary" true — the pull runs post-settle
    // and comes back for this row.
    //
    // INFO, not WARN. A message arriving before its key is the ORDINARY path —
    // the two travel separately by design — and a warning on the ordinary path
    // trains the reader to scroll past the one that matters. Severity is a
    // claim about whether someone should act.
    deps.enqueueSenderKeyPull?.(data.conversation_id as string);
    logger.info("applyMessage: v2 group message awaiting its key", fields);
  } else if (state === "update-required") {
    // This build is older than the message: not a fault of the sender's,
    // and not this app's defect to chase — the person is told to update.
    logger.info("applyMessage: v2 group message needs an updated app", fields);
  } else if (state === "awaiting-sender") {
    // Signed by a device of an account whose roster this device has not read
    // yet (a member who joined while it was closed): the crypto asked for that
    // roster, and the row opens once it is judged. Temporary, like a message
    // ahead of its key, so INFO.
    logger.info("applyMessage: v2 group message awaiting its sender", fields);
  } else {
    logger.error("applyMessage: v2 group message refused", undefined, fields);
  }
  return { content, drop: false, raiseAnchors };
}

/**
 * Open an incoming direct message, if it is one.
 *
 * Shared by `message.new` and `message.edited` because an edit is a fresh
 * fan-out, not a patch: it carries its own envelope per recipient device and
 * advances the same ratchets. Two copies of this would be two places for the
 * next protocol change to be applied once.
 *
 * Opening happens at APPLY time, not at render time, because the ratchet is
 * stateful — the key that opens a message is spent and the session moves on,
 * so a render-time decrypt would have nothing left to work with. What is
 * stored is the plaintext resealed under this device's own key, which is
 * also what makes the read path symmetric.
 *
 * Runs inside the caller's transaction on purpose: the session the message
 * advanced and the one-time prekey it consumed must commit with the row.
 */
/**
 * Whether a delivery is an older version of a message than the copy held
 * (see the call). By `server_seq` when both are known — strictly
 * older for a row still unopened, since the same version delivered again may
 * be the one that now opens it; older or equal for an opened copy, whose seq
 * the edit's own ack may have raised. Never by a clock (this
 * device's own edit coming back is named by its version, `isOwnEditVersion`).
 */
function isOlderThanHeld(
  stored: StoredVersion,
  sealed: boolean,
  incomingSeq: number | null,
): boolean {
  if (incomingSeq === null || stored.server_seq === null) return false;
  return sealed ? incomingSeq <= stored.server_seq : incomingSeq < stored.server_seq;
}

/**
 * The SHAPE of a direct fan-out payload (`{"type":"direct",...}`, any version): a
 * shape test, no reader — nothing on this path opens a DM. Never throws.
 */
function isDirectFanOutShape(encryptedContent: string): boolean {
  if (!encryptedContent.startsWith("{")) return false;
  try {
    return (JSON.parse(encryptedContent) as { type?: unknown } | null)?.type === "direct";
  } catch {
    return false;
  }
}

export async function openIncomingDirect(
  deps: IncomingMessageOpenDeps,
  data: Record<string, unknown>,
  tx: Tx,
  /**
   * The delivery's place in the server's order (`canonicalSeq`, or a history
   * row's `server_seq`); null when the payload does not say.
   */
  incomingSeq: number | null,
): Promise<{
  content: string;
  drop: boolean;
  /**
   * This device holds this version, or a newer one, opened: touch nothing.
   * With `drop`, the delivery is an older version and is not written at all.
   */
  alreadyOpened?: boolean;
  raiseAnchors: Array<() => Promise<void>>;
  attachmentKeys?: Record<string, { key: string; thumbnailKey?: string; name?: string }>;
  /** A direct version that opened: the devices its sender meant it for. */
  addressed?: readonly string[];
}> {
  const content = data.encrypted_content as string;
  const raiseAnchors: Array<() => Promise<void>> = [];
  // AN EMPTY BODY THAT IS NOT A DELETION IS THE SERVER'S 30-DAY CAP HAVING
  // PASSED before this device took it. Recorded as its
  // own fact here — every writer of message rows opens through this function —
  // so the screen says "expired", never 🔒 "unable to decrypt". A row this
  // device already opened keeps its text: the upsert does not overwrite it, and
  // nothing is recorded over it.
  // A server-written SYSTEM notice carries no ciphertext at all
  // (encryption_version 0): empty by design, not expired.
  const serverNotice = data.content_type === "SYSTEM" && Number(data.encryption_version) === 0;
  if (content === "" && !data.deleted_at && !serverNotice) {
    const held = await deps.messageRepo.findVersionById(data.message_id as string, tx);
    if (!held || held.encrypted_content === "") {
      await deps.messageOpenStateRepo.record(
        {
          messageId: data.message_id as string,
          versionId: eventVersionOf(data),
          state: "expired",
          reason: "expired",
          detail: null,
        },
        tx,
      );
    }
    return { content, drop: false, raiseAnchors };
  }
  // A DIRECT ENVELOPE NEVER RIDES THE SERVER PLANE. A DM's every event is
  // a deposit in this device's mailbox, opened by the mailbox pipeline; the server
  // keeps no DM row and sends no DM event, and the fan-out reader is gone.
  // One arriving here is not opened and not stored: named, as the fault it is
  // — never written as a row the v1 reader then calls "written by the v1 stack"
  // (two facts, one representation).
  // MUTATION: the shape test dropped — the payload is stored as a v1 row.
  if (isDirectFanOutShape(content)) {
    logger.error("applyMessage.direct_payload_on_server_plane", undefined, {
      messageId: data.message_id as string,
      conversationId: data.conversation_id as string,
    });
    return { content, drop: true, raiseAnchors };
  }
  // A group's two v2 shapes: nothing else is opened on this path.
  const isV2 = isGroupV2Payload(content) || isArchivePayload(content);
  if (!isV2) return { content, drop: false, raiseAnchors };

  // THE RATCHET RUNS EXACTLY ONCE PER MESSAGE.
  //
  // `message-create` writes the full payload to the conversation topic AND to
  // every participant's feed topic, so the same `message.new` is applied twice.
  // Under v1 that was harmless — the apply was an idempotent upsert of opaque
  // ciphertext. Under v2 it is not: the first apply runs the handshake and
  // DELETES the one-time prekey it consumed (that deletion is the
  // forward-secrecy boundary), so the second finds the key gone and
  // reports `prekey-gone`. For an ordinary message the second apply would hit
  // `replayed` instead, because the message key is spent. Both are the ratchet
  // correctly refusing work it has already done.
  //
  // So the second delivery must not reach the ratchet at all. The idempotency
  // key is the message id AND its version: an edit reuses the id and carries
  // NEW ciphertext, so matching on the id alone would treat the edit as a
  // repeat, hand back the old sealed text and write it straight back — the
  // message would show as edited and say exactly what it said before.
  // `message.edited` is delivered two or three times just like `message.new`,
  // so the guard cannot simply be skipped for edits either.
  const stored = await deps.messageRepo.findVersionById(data.message_id as string, tx);
  const sealed = !!stored && isSealedMessageContent(stored.encrypted_content);
  // The same VERSION, by its id — never by `edited_at`, a clock two
  // versions can share.
  const incomingVersionId = eventVersionOf(data);
  if (stored && sealed && incomingVersionId !== null && versionOf(stored) === incomingVersionId) {
    return {
      content: stored.encrypted_content,
      drop: false,
      alreadyOpened: true,
      raiseAnchors,
    };
  }
  // A COPY IS NEVER REPLACED BY AN OLDER VERSION. Edits E1→E2→E3
  // leave this device holding E3; the echo of E1 or E2 can arrive after it. It
  // used to go to the reader — and on the AUTHOR's device that can never open,
  // since its own sender chain stepped past the message the moment it sent —
  // record "awaiting key", and have the upsert write the unopenable ciphertext
  // over the readable copy. The author then saw its own message waiting for a
  // key that would never come. An older version is neither opened nor written.
  //
  // OLDER BY THE SERVER'S ORDER, which every member shares: `server_seq`. Never
  // by the author's clock — two of an author's devices a minute apart, or a
  // client stamping "9999-…", would leave members showing different texts for
  // one message, where last-writer-wins on the seq makes them all converge.
  if (stored && isOlderThanHeld(stored, sealed, incomingSeq)) {
    logger.debug("applyMessage: an older version than the one held, kept", {
      messageId: data.message_id as string,
    });
    return { content: stored.encrypted_content, drop: true, alreadyOpened: sealed, raiseAnchors };
  }
  // THIS DEVICE'S OWN EDIT COMING BACK while a later one of its own is unsettled. It was sealed for others — the author's own chain stepped past
  // it — so nothing here opens it, and its echo can arrive before its ack. It is
  // neither opened nor written: the ack makes it the version the row holds as the
  // server's, from the copy this device kept (`markEditSynced`). Named by its
  // version, never by its time; another device's version is the server's and is
  // kept beside the unsettled edit (`upsertFromSync`).
  if (
    stored &&
    sealed &&
    incomingVersionId !== null &&
    (stored.edit_state === "PENDING" || stored.edit_state === "PARKED") &&
    (await deps.messageRepo.isOwnEditVersion(data.message_id as string, incomingVersionId, tx))
  ) {
    logger.debug("applyMessage: this device's own earlier edit, kept for its ack", {
      messageId: data.message_id as string,
    });
    return { content: stored.encrypted_content, drop: true, alreadyOpened: true, raiseAnchors };
  }

  // THE OPENED TEXT LANDS ON A ROW ALREADY STORED, HERE.
  //
  // A row stored unopened — waiting for its sender to be judged, a session, a
  // key — can be opened by a LATER delivery of the same event, and that open
  // commits: the one-time prekey is spent, the session or sender chain
  // stepped. The caller's upsert is last-writer-wins on `server_seq`, and the
  // same event carries the same seq, so it wrote nothing: the row stayed
  // unopened with its key gone, and every later delivery failed on
  // `prekey-gone` for good. Written in the same
  // transaction as the open, so the two land together or not at all.
  const landOnStoredRow = async <T extends { content: string }>(result: T): Promise<T> => {
    if (stored && incomingVersionId !== null && isSealedMessageContent(result.content)) {
      await deps.messageRepo.landOpenedContent(
        data.message_id as string,
        data.conversation_id as string,
        incomingVersionId,
        result.content,
        tx,
      );
    }
    return result;
  };

  if (!deps.directCrypto) {
    // Storing it unopened keeps the message; the render path will say it
    // cannot be read. Dropping it here would lose it silently forever.
    logger.error("applyMessage: v2 direct message with no reader wired", undefined, {
      messageId: data.message_id as string,
    });
    return { content, drop: false, raiseAnchors };
  }

  // An archive payload goes to the same reader — the adapter branches on the
  // ROW, not on the conversation — and the reader's `awaiting-key` records the
  // same intent. What differs is what draining that intent does: for a sender
  // key it pulls what was pushed, for an archive key it asks.
  //
  // A group payload goes to the group reader, which pulls the sender key once
  // if it has not arrived before deciding it cannot be opened.
  // NO VERSION, NOTHING OPENED. A body can only be checked against
  // the version it is delivered as; a delivery that names none is a message
  // from before versions were named, and opening it would spend session state
  // for a body nothing can vouch for. Stored as it arrived, and named for what
  // it is — not tamper.
  if (incomingVersionId === null) {
    // An opened copy is kept as it is: a delivery that names no version says
    // nothing this device could check, so it neither replaces nor relabels it.
    if (stored && sealed) {
      return { content: stored.encrypted_content, drop: true, alreadyOpened: true, raiseAnchors };
    }
    await deps.messageOpenStateRepo.record(
      {
        messageId: data.message_id as string,
        versionId: null,
        state: "unopenable",
        reason: "unversioned",
        detail: "unversioned",
      },
      tx,
    );
    return { content, drop: false, raiseAnchors };
  }

  return landOnStoredRow(
    await openIncomingGroup(deps, data, content, raiseAnchors, tx, sealed, incomingVersionId),
  );
}

/**
 * Record who an opened direct version was meant for — after the row
 * is written, which the record references. What a sibling answers a retry by.
 */
export async function recordAddressed(
  deps: Pick<MessageApplyDeps, "addressedDevices">,
  data: Record<string, unknown>,
  opened: { addressed?: readonly string[] },
  tx: Tx,
): Promise<void> {
  const versionId = eventVersionOf(data);
  if (!opened.addressed || opened.addressed.length === 0 || versionId === null) return;
  await deps.addressedDevices.record(
    data.message_id as string,
    versionId,
    opened.addressed.map(deviceId => ({ deviceId, sessionId: null })),
    tx,
  );
}

/**
 * The version a delivery carries, or null when it names none: a
 * message from before versions were named, which no body can be bound to. One
 * representation for "no version" on this device — NULL, as the column stores it.
 */
export function eventVersionOf(data: Record<string, unknown>): string | null {
  return isVersionId(data.version_id) ? data.version_id : null;
}

/**
 * Bump the conversation's last_message_at (idempotent — newest wins via MAX)
 * and wake the chat-list hook (useSummaries), which re-sorts on it.
 * MessageRepository.upsertFromSync emits `messages_changed:{conversationId}`
 * (drives in-chat re-render) but not at conversation granularity — without
 * this the chat list sits stale until a fullSync runs.
 */
export async function bumpLastMessageAt(tx: Tx, data: Record<string, unknown>): Promise<void> {
  await tx.execute(
    `UPDATE conversations
     SET last_message_at = ?
     WHERE conversation_id = ?
       AND (last_message_at IS NULL OR last_message_at < ?)`,
    [data.sent_at as string, data.conversation_id as string, data.sent_at as string],
  );
  tx.emit("conversations_changed", { conversationId: data.conversation_id as string });
}

/**
 * A message event the server erased: a writer that leaves a
 * message deleted — a delete, a bulk delete, a sender's vanish — rewrites the
 * message's own `message.new` / `message.edited` on its conversation's topic to
 * a tombstone (ids, positions, `deleted_at`, an empty body, no metadata), so a
 * member who reads the topic later is never handed what was deleted. A live
 * event never carries `deleted_at` (message-create sets none; an edit of a
 * deleted message is refused). Two facts, two shapes: a tombstone is not a body
 * that failed to open.
 *
 * Nothing is opened (it would spend session state on an empty body). A
 * `message.new` that was erased lays in the tombstone row a delete leaves
 * (empty body, no metadata, no attachment, `deleted_at`), at its position —
 * exactly what this member would hold had it read the message and then its
 * delete: the delete's `message.deleted` that follows finds it, and a sender's
 * purge (`member.purged`) removes it with every reaction and pin that hangs off
 * it. An erased `message.edited` writes nothing: the row it would version is
 * the tombstone already, or not this member's. The event is applied,
 * so the page that carries it is whole and its interval is held (pageCoverage).
 */
export function isErasedMessageEvent(data: Record<string, unknown>): boolean {
  return typeof data.deleted_at === "string" && data.deleted_at !== "";
}

export const applyMessageNew =
  (deps: MessageApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    // Vanish tombstone: skip the WHOLE handler for a purged sender —
    // not just the message row (messageRepo also guards internally) but the
    // attachment loop below, which would otherwise leave orphan message_attachments
    // rows (no user column, so purgeUserLocally can't target them by user).
    if (await isUserPurged(tx, data.sender_id as string)) return;
    // A conversation erased from this device takes nothing more —
    // and is checked BEFORE the open, which would spend session state (a
    // one-time prekey) on a message nothing will keep.
    if (await isConversationClosed(tx, data.conversation_id as string)) return;
    // An erased message lands as its tombstone, opened by nothing
    // (isErasedMessageEvent).
    if (isErasedMessageEvent(data)) {
      await deps.messageRepo.upsertFromSync(
        {
          message_id: data.message_id as string,
          conversation_id: data.conversation_id as string,
          sender_id: data.sender_id as string,
          encrypted_content: "",
          // As the live apply reads them, below.
          content_type: (data.content_type as string) ?? "TEXT",
          metadata: null,
          encryption_version: (data.encryption_version as number) ?? 3,
          sent_at: data.sent_at as string,
          deleted_at: data.deleted_at as string,
          server_seq: canonicalSeq(data, event),
          version_id: null,
          created_seq: typeof data.created_seq === "number" ? data.created_seq : null,
          server_timestamp: event.server_timestamp,
        },
        tx,
      );
      return;
    }

    const incoming = await openIncomingDirect(deps, data, tx, canonicalSeq(data, event));
    if (incoming.drop) {
      // An older version than the copy held writes nothing — but the
      // conversation still sorts by its newest message: a copy placed by an
      // edit before its creation arrived did not bump it.
      if (incoming.alreadyOpened) await bumpLastMessageAt(tx, data);
      return;
    }
    const content = incoming.content;
    const encryptionVersion = (data.encryption_version as number) ?? 3;
    const raiseAnchors = incoming.raiseAnchors;

    await deps.messageRepo.upsertFromSync(
      {
        message_id: data.message_id as string,
        conversation_id: data.conversation_id as string,
        sender_id: data.sender_id as string,
        encrypted_content: content,
        content_type: (data.content_type as string) ?? "TEXT",
        reply_to_message_id: (data.reply_to_message_id as string | null) ?? null,
        is_forwarded: !!data.is_forwarded,
        forwarded_from_message_id: (data.forwarded_from_message_id as string | null) ?? null,
        metadata: (data.metadata as string | null) ?? null,
        encryption_version: encryptionVersion,
        sent_at: data.sent_at as string,
        edited_at: (data.edited_at as string | null) ?? null,
        deleted_at: (data.deleted_at as string | null) ?? null,
        is_edited: !!data.is_edited,
        server_seq: canonicalSeq(data, event),
        version_id: eventVersionOf(data),
        // Where the message stands in its conversation (migration 0067),
        // stamped by message-create on every copy of the event.
        created_seq: typeof data.created_seq === "number" ? data.created_seq : null,
        server_timestamp: event.server_timestamp,
      },
      tx,
    );
    await recordAddressed(deps, data, incoming, tx);
    // Populate message_attachments from the embedded descriptors — the table is
    // the single render source; the bubble reads it (not the embed). Shared with
    // the backfill / message-history apply paths so a history-delivered image is
    // not left as a placeholder. The keyless `attachment.uploaded` wake
    // that follows finds these rows existing and no-ops (preserves the keys).
    // Skipped on a repeat delivery, and not as an optimisation. A v2 fan-out
    // carries NO keys in its descriptors — they travel in the body — so a
    // second pass would rewrite `metadata` without the thumbnail key it
    // already holds. `encryption_key` survives that (the upsert COALESCEs a
    // null), but `metadata` is always a non-null JSON string, so COALESCE
    // takes the new one and the sealed thumbnail key is gone. The rows the
    // first delivery wrote are already correct.
    if (!incoming.alreadyOpened) {
      await applyEmbeddedAttachments(
        deps.attachmentRepo,
        data.message_id as string,
        data.metadata as string | null,
        data.sent_at as string,
        canonicalSeq(data, event),
        tx,
        incoming.attachmentKeys && deps.directCrypto
          ? {
              values: incoming.attachmentKeys,
              seal: hex => deps.directCrypto!.sealAttachmentKey(hex),
            }
          : undefined,
      );
    }
    await bumpLastMessageAt(tx, data);

    // The anchors move after the row and the session are committed. The
    // emit above already fires post-commit, so this runs in the same phase.
    for (const raise of raiseAnchors) await raise();
  };

export const applyMessageEdited =
  (deps: MessageApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    // An erased version writes nothing (isErasedMessageEvent).
    if (isErasedMessageEvent(data)) return;
    // The same guards as applyMessageNew, and before the open for the same
    // reason: an open spends session state on a message nothing will keep.
    if (await isUserPurged(tx, data.sender_id as string)) return;
    if (await isConversationClosed(tx, data.conversation_id as string)) return;

    // AN EDIT NEVER PLACES A ROW THIS MEMBER MAY NOT HOLD. It used to
    // place one this device never held, which handed a member who joined a
    // private conversation later the edited text of what was said before they
    // came in. A row this device does not hold is placed only when its position
    // says the member may hold it; otherwise the edit is skipped, and the
    // current version arrives with the history if it is ever this member's.
    const createdSeq = typeof data.created_seq === "number" ? data.created_seq : null;
    const held = await deps.messageRepo.findVersionById(data.message_id as string, tx);
    if (!held) {
      const self = deps.selfUserId();
      if (
        !self ||
        !(await deps.participantRepo.mayHoldMessage(
          data.conversation_id as string,
          self,
          createdSeq,
          tx,
        ))
      ) {
        return;
      }
    }

    // An edit is a fresh fan-out, opened exactly like a new message.
    const incoming = await openIncomingDirect(deps, data, tx, canonicalSeq(data, event));
    if (incoming.drop) return;

    // Routes through upsertFromSync which has LWW seq gating
    await deps.messageRepo.upsertFromSync(
      {
        message_id: data.message_id as string,
        conversation_id: data.conversation_id as string,
        sender_id: data.sender_id as string,
        encrypted_content: incoming.content,
        content_type: (data.content_type as string) ?? "TEXT",
        encryption_version: (data.encryption_version as number) ?? 3,
        sent_at: data.sent_at as string,
        edited_at: data.edited_at as string,
        is_edited: true,
        metadata: (data.metadata as string | null) ?? null,
        server_seq: canonicalSeq(data, event),
        version_id: eventVersionOf(data),
        // Unchanged by the edit; lets a device that never held the row place it.
        created_seq: createdSeq,
        server_timestamp: event.server_timestamp,
      },
      tx,
    );
    await recordAddressed(deps, data, incoming, tx);

    for (const raise of incoming.raiseAnchors) await raise();
  };

export const applyMessageDeleted =
  (deps: MessageApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    await deps.messageRepo.deleteFromSync(
      data.message_id as string,
      data.deleted_at as string,
      canonicalSeq(data, event),
      tx,
    );
    // A deleted message cannot stay pinned — cascade unpin (mirrors the
    // server-side DELETE in message-delete). Idempotent (missing pin = no-op).
    const conversationId = data.conversation_id as string | undefined;
    if (conversationId) {
      await deps.messagePinRepo.deleteFromSync(conversationId, data.message_id as string, tx);
    }
  };

/**
 * Bulk message delete — receipt-bulk-mark-read-style event with
 * `{ conversation_id, message_ids: string[] }`. Loops through and
 * marks each message deleted. Idempotent per message_id.
 */
export const applyMessagesDeleted =
  (deps: MessageApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    const ids = (data.message_ids as string[]) ?? [];
    const deletedAt = (data.deleted_at as string) ?? new Date().toISOString();
    const seq = canonicalSeq(data, event);
    const conversationId = data.conversation_id as string | undefined;
    for (const messageId of ids) {
      await deps.messageRepo.deleteFromSync(messageId, deletedAt, seq, tx);
      // Cascade unpin each deleted message (idempotent).
      if (conversationId) {
        await deps.messagePinRepo.deleteFromSync(conversationId, messageId, tx);
      }
    }
  };

/**
 * Cursor-advanced event — `receipt.cursor.advanced` with
 * `{ conversation_id, user_id, last_read_message_id, timestamp, server_timestamp }`.
 *
 * Emitted by the server `receipt-cursor-update` function whenever some
 * device advances a participant's read-state cursor. Replaces the legacy
 * `receipts.read` per-message-batch event (now retired).
 *
 * The apply handler is symmetric for self vs other participants — the
 * server is the canonical source of truth for ALL participants' cursors,
 * so we always mirror the advance into local `cp.last_read_message_id`.
 * `advanceReadCursor` is monotonic on the cursor's position (the event's
 * `last_read_seq`, else the local message's `created_seq`), so out-of-order
 * applies cannot rewind the cursor. Without this symmetry, OTHER
 * participants' cursors would never land locally and the sender-side
 * double-tick + the GROUP "Seen by" modal would have no data to compute
 * from. The `selfUserId` dep is no longer needed here but is preserved
 * for future EDU-routing decisions (e.g. skipping our own echoed advance).
 *
 * Also emits `receipts_changed_global` so the badge listener
 * (useNotificationSetup.ts Effect 3) refreshes unread counts when our
 * cursor arrives via cross-device sync.
 */
/**
 * A sender key reached the server for some member of this conversation: pure
 * intent, no state. A message is sent before its sender key reaches everyone
 * (the distribution is the backgrounded half), so a member
 * with the chat open gets the message first, finds no key and waits — and,
 * before this signal, waited until they left the chat and came back. It asks for the reconcile that collects the key and
 * re-opens what was waiting.
 *
 * Immediate, as an archive key's delivery is: it exists only because a device
 * uploaded a key, and is precisely what the waiting member needs. It cannot
 * loop — collecting a key publishes nothing.
 */
export const applySenderKeyDelivered =
  (deps: Pick<MessageApplyDeps, "requestKeyReconcile">): ApplyHandler =>
  async data => {
    const conversationId = data.conversation_id as string | undefined;
    if (!conversationId) return;
    deps.requestKeyReconcile?.(conversationId, { immediate: true });
  };

/**
 * An archive-key signal: pure intent, no state.
 *
 * Deliberately identical for both directions. A holder that hears a want and an
 * asker that hears a delivery both need exactly one thing — a reconcile of that
 * conversation — and giving them two handlers would be two places to keep in
 * step for no difference in behaviour.
 */
export const applyArchiveKeySignal =
  (
    deps: Pick<MessageApplyDeps, "requestKeyReconcile" | "noteUnopenable" | "selfUserId">,
  ): ApplyHandler =>
  async (data, _tx, event) => {
    const conversationId = data.conversation_id as string | undefined;
    if (!conversationId) return;

    // A WANT MAY CARRY THE ONE FACT ITS ASKER IS THE ONLY PARTY THAT KNOWS:
    // that some member's sealed envelopes do not open there. Recorded before
    // the reconcile is requested, so the reconcile that follows drops the
    // session and seals a fresh handshake rather than one more unreadable
    // answer.
    //
    // ADDRESSED, THOUGH IT IS BROADCAST. The signal reaches every member of the
    // conversation, but only those the report NAMES hold the session that needs
    // dropping. Filtering here is what keeps one device's report from waking
    // five thousand others — and it is also the floor that bounds the exchange:
    // a report is urgent only for its addressees, so only they skip the ask
    // cooldown below.
    const raw = data.unopenable_from;
    const self = deps.selfUserId();
    const namesUs =
      Array.isArray(raw) && self !== null && raw.some(u => typeof u === "string" && u === self);
    //
    // Whether it is ACTED ON is the crypto layer's answer, not ours: it holds
    // the sessions and the floor that stops a peer whose reset never helps from
    // being re-handshaked at network speed. An unaccepted report falls back
    // under the ordinary ask cooldown, which is exactly where a repeat belongs.
    const accepted =
      namesUs && self !== null
        ? (deps.noteUnopenable?.({
            conversationId,
            unopenableFrom: [self],
            reporterUserId: (data.requester_user_id as string | undefined) ?? "",
            reporterDeviceId: (data.requester_device_id as string | undefined) ?? "",
          }) ?? false)
        : false;
    // A DELIVERY IS NEWS AND MUST NOT WAIT BEHIND THE ASK-FLOOR.
    //
    // It cannot loop — it exists only because another device uploaded a share
    // for us — and it is precisely what the asker has been waiting for. Under
    // the same floor as asking, the ordinary sequence failed: ask, be answered
    // two seconds later, refuse to look because we asked recently. The key sat
    // on the server and the messages stayed shut.
    const delivered = event.type === "archive-key.delivered";
    // THROUGH THE RATE-LIMITED DOOR, NOT THE BATCH QUEUE.
    //
    // The signal is broadcast to the conversation topic, so the device that
    // ASKED is subscribed like everyone else and hears its own question. Answer
    // it by asking again and it publishes again, and is heard again: one device
    // that cannot read one message spins forever. It did exactly that — 149
    // reconciles in a single capture.
    //
    // Identifying our own echo would need this device's roster id, which is a
    // sealed row away and cannot be read from here. The floor bounds it without
    // needing to know: at most one reconcile per conversation per interval, and
    // the spin ends for good the moment a key actually lands, because then
    // there is nothing left to want.
    //
    // A report that names US is news in the same sense a delivery is: it exists
    // only because a real device failed on a real envelope of ours, and the
    // reconcile it asks for is the only thing that ends that failure. Under the
    // ask floor it would be dropped for five seconds and then never re-sent —
    // the asker re-asks only when it reconciles, and it reconciles only when
    // answered, so the floor would close the loop it was meant to open.
    deps.requestKeyReconcile?.(conversationId, { immediate: delivered || accepted });
  };

export const applyReceiptCursorAdvanced =
  (deps: MessageApplyDeps): ApplyHandler =>
  async (data, tx) => {
    const conversationId = data.conversation_id as string;
    const userId = data.user_id as string;
    const lastReadMessageID = data.last_read_message_id as string;
    if (!conversationId || !userId || !lastReadMessageID) return;
    // Where the cursor stands, from the server: the message it names may be
    // older than this device's history (a new device does not hold it), and
    // without the position the cursor could not be placed or counted from.
    const lastReadSeq = typeof data.last_read_seq === "number" ? data.last_read_seq : null;

    await deps.participantRepo.advanceReadCursor(
      conversationId,
      userId,
      lastReadMessageID,
      lastReadSeq,
      tx,
    );
    tx.emit("receipts_changed_global", { conversationId });
    // This account read a public group (or its room) on another device: its
    // notifications here go. A device behind hears of it by the badge.sync push.
    await noteOwnReadLanded(tx, conversationId, userId, deps.selfUserId());
  };

/**
 * Seen-cursor advanced event — `participant.seen-cursor.advanced` with
 * `{ conversation_id, user_id, last_seen_reaction_at?, last_seen_mention_at? }`.
 *
 * Emitted by the server `participant-seen-cursor` function whenever some device
 * of an account advances its PRIVATE reaction/mention seen-watermark. Mirrors
 * `receipt.cursor.advanced` (read-state) so the other devices of the same
 * account stop showing already-seen reactions/mentions as unread ("unread on one device, clear on the other").
 *
 * PRIVATE, unlike read receipts: peers subscribed to the same conversation
 * topic receive the event but MUST NOT store our watermark, so we no-op when
 * `user_id !== self`. The write is advance-only (advanceSeenCursors) so an
 * out-of-order replay can't rewind a fresher local cursor. Emits
 * `participants_changed:<conv>` — the exact topic `useReactions` /
 * `useUnreadMentions` re-fetch their cursor from — so the badges clear live.
 */
export const applyParticipantSeenCursorAdvanced =
  (deps: MessageApplyDeps): ApplyHandler =>
  async (data, tx) => {
    const conversationId = data.conversation_id as string;
    const userId = data.user_id as string;
    if (!conversationId || !userId) return;
    if (userId !== deps.selfUserId()) return; // only mirror our OWN advance
    const reactionAt = (data.last_seen_reaction_at as string) ?? null;
    const mentionAt = (data.last_seen_mention_at as string) ?? null;
    if (!reactionAt && !mentionAt) return;
    await deps.participantRepo.advanceSeenCursors(
      userId,
      conversationId,
      { reactionAt, mentionAt },
      tx,
    );
    // Open-chat hooks (useReactions / useUnreadMentions) re-fetch their cursor
    // from these per-conversation topics.
    tx.emit(`participants_changed:${conversationId}`);
    if (reactionAt) tx.emit(`reactions_changed_conv:${conversationId}`);
    // Chats-screen list (useSummaries) recomputes unreadReactionCount +
    // unreadMentionCount in ONE query but only reloads on GLOBAL emits — without
    // this the list badge stays until you open the chat (the "clears inside the
    // chat but the chats screen still shows it" divergence). One global reload
    // recomputes both counts from the freshly-advanced cursors.
    tx.emit("reactions_changed_global");
  };

export const applyReactionAdded =
  (deps: MessageApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    const conversationId = data.conversation_id as string;
    if (!conversationId) return; // server always populates; defensive guard.
    await deps.reactionRepo.upsertFromSync(
      {
        reaction_id: data.reaction_id as string,
        message_id: data.message_id as string,
        user_id: data.user_id as string,
        emoji: data.emoji as string,
        created_at: data.created_at as string,
        client_status: "SYNCED",
        server_seq: canonicalSeq(data, event),
      },
      conversationId,
      tx,
    );
  };

/**
 * `reaction.removed`. Leaves a tombstone at the removal's canonical seq, so an
 * older `reaction.added` delivered later by another topic (the message owner's
 * feed carries a copy of both) cannot bring the reaction back. Both
 * reaction events are last-writer-wins on that one seq, in the repository.
 */
export const applyReactionRemoved =
  (deps: MessageApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    const conversationId = data.conversation_id as string;
    if (!conversationId) return;
    await deps.reactionRepo.deleteFromSync(
      data.message_id as string,
      data.user_id as string,
      canonicalSeq(data, event),
      conversationId,
      tx,
    );
  };

/**
 * `message.pinned`. A message was pinned for everyone. Upsert the
 * canonical pin row (LWW on server_seq via the repo). The banner
 * (usePinnedMessages) re-renders off `pins_changed:<conv>`. The companion
 * SYSTEM notice ("X pinned a message") arrives as a normal `message.new` and
 * needs no handling here.
 */
export const applyMessagePinned =
  (deps: MessageApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    const conversationId = data.conversation_id as string;
    const messageId = data.message_id as string;
    if (!conversationId || !messageId) return;
    await deps.messagePinRepo.upsertFromSync(
      {
        pin_id: data.pin_id as string,
        conversation_id: conversationId,
        message_id: messageId,
        pinned_by: data.pinned_by as string,
        pinned_at: data.pinned_at as string,
        server_seq: canonicalSeq(data, event),
      },
      tx,
    );
  };

/** `message.unpinned`. Drop the local pin row (silent, idempotent). */
export const applyMessageUnpinned =
  (deps: MessageApplyDeps): ApplyHandler =>
  async (data, tx) => {
    const conversationId = data.conversation_id as string;
    const messageId = data.message_id as string;
    if (!conversationId || !messageId) return;
    await deps.messagePinRepo.deleteFromSync(conversationId, messageId, tx);
  };

export const applyAttachmentAdded =
  (deps: MessageApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    // Wake-up frame carries only the IDs + CID. Other fields (size, mime, key)
    // came in the parent message's encrypted_content; the client-side message
    // handler already inserted the row when the user originally uploaded.
    // For RECEIVING devices, we insert a stub if missing — the actual
    // decryption key comes from the message body, which the client unwraps.
    const attachmentId = data.attachment_id as string;
    if (!attachmentId) return;
    // Pre-v5 of `serverless/attachment-upload-meta` emitted AppendEvent with
    // a sparse payload (no message_id/conversation_id/cid). The catch-up
    // replay of those old events would hit NOT NULL on message_attachments
    // and roll back the whole conversation batch — silently blocking ALL
    // downstream events including group invitations on this convo. Skip
    // legacy stubs instead of crashing; the canonical row already exists
    // locally for the sender, and receiving devices will get the metadata
    // on the next live wake (which IS enriched per v5).
    const messageId = data.message_id as string | undefined;
    if (!messageId) return;
    // Pass `tx` for read-your-own-write consistency within the batch (the read
    // connection can't see uncommitted same-transaction rows).
    const existing = await deps.attachmentRepo.findById(attachmentId, tx);
    if (existing) {
      // Held by another message: that one keeps it, and it is said.
      if (existing.message_id !== messageId) {
        logger.warn("attachments.id_held_by_another_message", { messageId, attachmentId });
      }
      return;
    }
    // Only for a message stored here, in this event's conversation, that names
    // this id itself. Every honest message's own embed
    // has written its row by now; a stub for an id the message does not name
    // would let any member who can raise this event claim another message's
    // id on a device that pages history backwards.
    const holder = await tx.get<{
      conversation_id: string;
      metadata: string | null;
      deleted_at: string | null;
    }>(`SELECT conversation_id, metadata, deleted_at FROM messages WHERE message_id = ? LIMIT 1`, [
      messageId,
    ]);
    const conversationId = data.conversation_id as string | undefined;
    if (!holder) {
      logger.info("attachments.stub_before_its_message", { messageId, attachmentId });
      return;
    }
    // A deleted message keeps nothing of its files (`eraseDeletedMessage` erased
    // its embed and its rows): a stub for it is moot, and said as such. Only in
    // the message's own conversation; any other stub meets the check below.
    if (
      !!holder.deleted_at &&
      (conversationId === undefined || conversationId === holder.conversation_id)
    ) {
      logger.info("attachments.stub_for_deleted_message", { messageId, attachmentId });
      return;
    }
    const named = parseEmbeddedAttachments(holder.metadata).some(
      a => a.attachment_id === attachmentId,
    );
    if (!named || (conversationId !== undefined && conversationId !== holder.conversation_id)) {
      logger.warn("attachments.stub_not_named_by_its_message", { messageId, attachmentId });
      return;
    }
    // The stored file the event names (migration 0309). An event from before it
    // names a content id (`cid`) that no download reads: no stub is written
    // for it, and it is said.
    const fileId = data.file_id;
    if (typeof fileId !== "string" || !fileId) {
      logger.warn("attachments.stub_names_no_stored_file", { messageId, attachmentId });
      return;
    }
    // Stub: real per-file metadata (encryption_key, dimensions, duration)
    // fills in after the message body is decrypted. attachment_type now
    // travels in the wake/event payload so receiving devices render the
    // correct UI (IMAGE/VIDEO/AUDIO/FILE) immediately. Falls
    // back to "FILE" for pre-fix server events.
    await deps.attachmentRepo.upsertFromSync(
      {
        attachment_id: attachmentId,
        message_id: messageId,
        attachment_type: ((data.attachment_type as string) || "FILE") as
          "IMAGE" | "VIDEO" | "AUDIO" | "FILE",
        file_name: null,
        encrypted_file_url: fileId,
        encryption_key: null, // client fills in from message body
        file_size: null,
        mime_type: null,
        thumbnail_url: null,
        metadata: null,
        uploaded_at: new Date().toISOString(),
        file_hash: null,
        server_seq: canonicalSeq(data, event),
      },
      tx,
    );
  };

/**
 * `attachment.freed` — the storage network released the attachment's file (the
 * sender's "Free up space", tier retention, a lost owner). Emitted on the
 * conversation topic so EVERY device (recipients + the sender's other devices)
 * learns it.
 *
 * The row is KEPT and marked `unpinned_at`, not deleted. A device that
 * still holds the file — the sender's own original, or a copy a recipient
 * downloaded — now holds the ONLY copy, and a deleted row made that
 * indistinguishable from "never had it": the cache cleanup then destroyed it for
 * good. Readers answer by the row: with a local file the bubble shows it and the
 * cleanup keeps it; without one the bubble draws the "no longer stored"
 * placeholder (`decodeRow`, `UnavailableMedia`).
 *
 * Idempotent: a replay finds the row already marked and changes nothing.
 */
export const applyAttachmentFreed =
  (deps: MessageApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    const attachmentId = data.attachment_id as string | undefined;
    if (!attachmentId) return;
    // Only that message's attachment. Both emitters name the
    // message; an event that does not cannot say whose file it frees.
    const messageId = data.message_id as string | undefined;
    if (!messageId) {
      logger.warn("attachments.freed_without_message", { attachmentId });
      return;
    }
    // The sender's own release moves the storage card's numbers whether or not
    // this device had already marked the row (the device that tapped "Free up
    // space" did, at the tap): announced before either answer below.
    await deps.attachmentRepo.announceOwnRelease(messageId, deps.selfUserId(), tx);
    if (
      await deps.attachmentRepo.markUnpinnedOfMessage(
        attachmentId,
        messageId,
        event.server_timestamp,
        tx,
      )
    ) {
      return;
    }
    const held = await deps.attachmentRepo.findById(attachmentId, tx);
    if (held && held.message_id !== messageId) {
      logger.warn("attachments.id_held_by_another_message", { messageId, attachmentId });
    } else if (!held) {
      // The row is not on this device (yet): a message not stored here, or one
      // whose attachments are written when it is opened. Said, because nothing
      // else records that this file is gone.
      logger.info("attachments.freed_before_its_row", { messageId, attachmentId });
    }
  };

/** Convenience: register every messages-slice handler on a SyncEngine. */
export function registerMessageApplyHandlers(engine: SyncEngine, deps: MessageApplyDeps): void {
  engine.registerHandler("message.new", applyMessageNew(deps));
  engine.registerHandler("message.edited", applyMessageEdited(deps));
  engine.registerHandler("message.deleted", applyMessageDeleted(deps));
  engine.registerHandler("messages.deleted", applyMessagesDeleted(deps));
  engine.registerHandler("receipt.cursor.advanced", applyReceiptCursorAdvanced(deps));
  engine.registerHandler(
    "participant.seen-cursor.advanced",
    applyParticipantSeenCursorAdvanced(deps),
  );
  engine.registerHandler("reaction.added", applyReactionAdded(deps));
  engine.registerHandler("reaction.removed", applyReactionRemoved(deps));
  engine.registerHandler("message.pinned", applyMessagePinned(deps));
  engine.registerHandler("message.unpinned", applyMessageUnpinned(deps));
  engine.registerHandler("attachment.uploaded", applyAttachmentAdded(deps));
  engine.registerHandler("attachment.freed", applyAttachmentFreed(deps));

  // ARCHIVE KEY DELIVERY — two ephemeral signals, one handler shape.
  //
  // Neither writes anything. They record the same intent every other key path
  // records — "this conversation needs a reconcile" — and the settled-batch
  // drain does the work, outside any transaction, where it is allowed to go to
  // the network.
  //
  // `wanted` is heard by the HOLDERS: a member is missing a key and whoever has
  // it should answer. Without this line the want sits on the server until some
  // holder happens to reconcile for an unrelated reason, which for a device
  // that can read everything is never — the asker waits forever while the
  // answer is one round trip away. That is exactly what a device showed.
  //
  // `delivered` is heard by the ASKER: its key has arrived, and the same
  // reconcile collects it and re-opens the messages that were waiting.
  engine.registerHandler("archive-key.wanted", applyArchiveKeySignal(deps));
  engine.registerHandler("archive-key.delivered", applyArchiveKeySignal(deps));
  // A sender key arrived: the reconcile collects it and re-opens the messages
  // that were waiting for it.
  engine.registerHandler("sender-key.delivered", applySenderKeyDelivered(deps));
}
