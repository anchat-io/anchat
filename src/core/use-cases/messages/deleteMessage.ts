/**
 * deleteMessage / deleteMessages — single + bulk delete with role-aware permission.
 */

import { isStoredFileId } from "@/shared/storedFile";
import { generateUUID } from "@/shared/uuid";
import type { LocalDb, Tx } from "@/infrastructure/db";
import type { MessageRepository } from "@/data/repositories/MessageRepository";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { logger } from "@/infrastructure/logger";
import { takeBackQueuedUpload } from "@/core/use-cases/attachments/takeBackQueuedUpload";
import { DomainError } from "./sendMessage";
import { QUEUED_SEND_OP, isUnsealedJob, pendingCreateJobOf } from "./queuedSend";
import { DM_SEND_OP, dmPeerOf, isUnplannedDmJob } from "@/core/use-cases/dm/sendDm";
import { DM_DELETE_OP, dmDeletePayload } from "@/core/use-cases/dm/deleteDm";
import { GRP_DELETE_OP, GRP_SEND_OP, grpDeletePayload } from "@/core/use-cases/groups/grpPlanners";
import { GROUP_DELETE_MAX_IDS } from "@/data/crypto/v2/groupEvent";
import { isPrivateGroupIn } from "@/core/use-cases/groups/privateGroup";
import { DM_DELETE_MAX_IDS, dmControlCapacity } from "@/data/crypto/v2/dmEvent";
import { dmDeleteIdsPerControl } from "@/data/crypto/v2/dmControlBounds";
import {
  ATTACHMENT_RELEASE_MAX_IDS,
  attachmentReleaseOp,
  releaseUnsentFilesOf,
} from "@/core/use-cases/attachments/attachmentClaim";

export type ParticipantRole = "OWNER" | "ADMIN" | "MEMBER";

function canDeleteMessage(
  msg: { sender_id: string; deleted_at: string | null },
  userId: string,
  role: ParticipantRole,
): boolean {
  if (msg.deleted_at !== null) return false;
  if (msg.sender_id === userId) return true;
  return role === "OWNER" || role === "ADMIN";
}

interface DeleteMessageInput {
  messageId: string;
  userId: string;
  userRole: ParticipantRole;
}

interface DeleteMessagesInput {
  conversationId: string;
  messageIds: string[];
  userId: string;
  userRole: ParticipantRole;
}

interface DeleteMessageDeps {
  db: LocalDb;
  messageRepo: MessageRepository;
  outbox: OutboxRepository;
  /**
   * Removes the sealed files of attachments that never left this phone. Required: a take-back that left them would leave ciphertext
   * nothing names, because the rows that name them go with the message.
   */
  discardSealed: (attachmentIds: readonly string[]) => Promise<void>;
  now?: () => Date;
}

/**
 * Take back a message that has not left this phone, if it has not. An unfinished
 * upload goes first: its send waits for it, so the message has not
 * left, and the job is taken back by its state (`takeBackQueuedUpload`: removed,
 * or told to end itself and release what it claimed). Otherwise a send nothing has
 * planned or sealed; its files, stored (and, for a DM or a private
 * group, claimed) by a job that settled, go by the one rule for a file message that
 * ends unsent: the job is told to end itself, and its next run deletes the
 * stored files it created and releases what it claimed — a durable step, retried
 * until it lands. True when the message was taken back and nothing is to be sent.
 */
async function takeBackUnsent(
  messageId: string,
  tx: Tx,
  deps: DeleteMessageDeps,
  sealedFiles: string[],
): Promise<boolean> {
  const unfinished = await takeBackQueuedUpload(messageId, tx, deps.outbox);
  if (unfinished) sealedFiles.push(...unfinished);
  else if (
    // A DM's send not planned yet, or a group's create not sealed yet: the one
    // op that queued the message is the one taken back.
    !(await deps.outbox.discardIf(DM_SEND_OP, messageId, tx, isUnplannedDmJob)) &&
    !(await deps.outbox.discardIf(GRP_SEND_OP, messageId, tx, isUnplannedDmJob)) &&
    !(await deps.outbox.discardIf(QUEUED_SEND_OP, messageId, tx, isUnsealedJob))
  ) {
    return false;
  } else {
    // Its job settled: the files are stored (and claimed, for a DM or a private group), and the
    // send that would have revealed them is gone. The job ends itself: deletes and releases.
    // MUTATION: not called — a public group's files are kept until deleted, a DM's stay claimed.
    await releaseUnsentFilesOf({ messageId }, tx, deps.outbox);
  }
  await deps.messageRepo.removeUndelivered(messageId, tx);
  logger.info("deleteMessage.taken_back", { messageId, upload: unfinished !== null });
  return true;
}

/** The sealed files of the messages just taken back, after their transaction has committed. */
async function discardTakenBack(
  sealedFiles: readonly string[],
  deps: DeleteMessageDeps,
): Promise<void> {
  if (sealedFiles.length === 0) return;
  try {
    await deps.discardSealed(sealedFiles);
  } catch (err) {
    // The message is taken back; what is left is ciphertext in the account's
    // directory, which the account's erase removes. Said, not thrown over a
    // delete that happened.
    logger.error("deleteMessage.sealed_files_not_removed", err, { count: sealedFiles.length });
  }
}

/**
 * A DM's delete for everyone releases the files this account uploaded for the
 * messages it deletes (`attachment.release`): the uploader's claim,
 * ended. A child of the `dm.delete` row — a delete the peer was never told
 * (refused, restored) releases nothing. A file of the peer's is the peer's to
 * release; a file never stored has nothing to release.
 */
async function releaseOwnFiles(
  messageIds: readonly string[],
  userId: string,
  deleteOutboxId: string,
  tx: Tx,
  deps: Pick<DeleteMessageDeps, "outbox">,
): Promise<void> {
  // Each stored file is named once: a file by its attachment id, a video's thumbnail (a claim
  // of its own) by its stored file id. A thumbnail an older build sent as a
  // content id has no claim left to release (migration 0309), and is not named.
  const names: Array<{ id: string } | { fileId: string }> = [];
  for (const messageId of messageIds) {
    const rows = await tx.getAll<{ attachment_id: string; thumbnail_url: string | null }>(
      `SELECT a.attachment_id, a.thumbnail_url FROM message_attachments a
         JOIN messages m ON m.message_id = a.message_id
        WHERE a.message_id = ? AND m.sender_id = ? AND a.encrypted_file_url != ''`,
      [messageId, userId],
    );
    for (const r of rows) {
      names.push({ id: r.attachment_id });
      if (isStoredFileId(r.thumbnail_url)) names.push({ fileId: r.thumbnail_url });
    }
  }
  for (let i = 0; i < names.length; i += ATTACHMENT_RELEASE_MAX_IDS) {
    const page = names.slice(i, i + ATTACHMENT_RELEASE_MAX_IDS);
    await deps.outbox.enqueue(tx, {
      ...attachmentReleaseOp({
        attachmentIds: page.flatMap(n => ("id" in n ? [n.id] : [])),
        thumbnailFileIds: page.flatMap(n => ("fileId" in n ? [n.fileId] : [])),
        requestId: generateUUID(),
      }),
      parent_outbox_id: deleteOutboxId,
    });
  }
}

export async function deleteMessage(
  input: DeleteMessageInput,
  deps: DeleteMessageDeps,
): Promise<void> {
  const msg = await deps.messageRepo.findById(input.messageId);
  if (!msg) return; // already gone — idempotent
  if (!canDeleteMessage(msg, input.userId, input.userRole)) {
    throw new DomainError("NOT_ALLOWED");
  }

  const deletedAt = (deps.now?.() ?? new Date()).toISOString();
  // Not before the message it deletes: see `pendingCreateJobOf`.
  const createJob = await pendingCreateJobOf(deps.outbox, input.messageId);
  // A DM's delete is a deposit to the peer, a group's an RPC.
  const peer = await dmPeerOf(deps.db, msg.conversation_id, input.userId);
  const sealedFiles: string[] = [];
  await deps.db.runInTransaction(async tx => {
    // A message that was never sealed or sent is not sent now: its job goes,
    // and with it everything hanging off the job, and the message leaves this
    // device with no tombstone — the server never heard of it. Decided in this
    // transaction, against the row as it is NOW (a claim is its own
    // transaction, so it cannot slip in between). Once sealed it may be on its
    // way, and the delete chains behind it below.
    if (await takeBackUnsent(input.messageId, tx, deps, sealedFiles)) return;
    await deps.messageRepo.deleteLocal(input.messageId, deletedAt, tx);
    if (peer !== null) {
      const del = await deps.outbox.enqueue(tx, {
        op: DM_DELETE_OP,
        idempotency_key: `${input.messageId}:delete`,
        conversation_id: msg.conversation_id,
        parent_outbox_id: createJob,
        payload: dmDeletePayload({
          conversation_id: msg.conversation_id,
          peer_user_id: peer,
          message_ids: [input.messageId],
          deleted_at: deletedAt,
        }),
      });
      await releaseOwnFiles([input.messageId], input.userId, del.outbox_id, tx, deps);
      return;
    }
    // A private group's delete is a `grp.delete` deposit to the members.
    if (await isPrivateGroupIn(tx, msg.conversation_id)) {
      const del = await deps.outbox.enqueue(tx, {
        op: GRP_DELETE_OP,
        idempotency_key: `${input.messageId}:delete`,
        conversation_id: msg.conversation_id,
        parent_outbox_id: createJob,
        payload: grpDeletePayload({
          conversation_id: msg.conversation_id,
          message_ids: [input.messageId],
          deleted_at: deletedAt,
        }),
      });
      await releaseOwnFiles([input.messageId], input.userId, del.outbox_id, tx, deps);
      return;
    }
    await deps.outbox.enqueue(tx, {
      op: "message.delete",
      idempotency_key: `${input.messageId}:delete`,
      conversation_id: msg.conversation_id,
      parent_outbox_id: createJob,
      payload: {
        message_id: input.messageId,
        conversation_id: msg.conversation_id,
        deleted_at: deletedAt,
      },
    });
  });
  await discardTakenBack(sealedFiles, deps);
}

export async function deleteMessages(
  input: DeleteMessagesInput,
  deps: DeleteMessageDeps,
): Promise<{ deleted: string[]; skipped: string[] }> {
  const deleted: string[] = [];
  const skipped: string[] = [];
  /** The deleted ones the server is asked to delete (not those that never left). */
  const toSend: string[] = [];
  const deletedAt = (deps.now?.() ?? new Date()).toISOString();
  const sealedFiles: string[] = [];
  const peer = await dmPeerOf(deps.db, input.conversationId, input.userId);
  // Not before the messages it deletes: each one's unsettled send, read
  // before the transaction (see `pendingCreateJobOf`), whichever plane queued it.
  const createJobs = new Map<string, string>();
  for (const id of input.messageIds) {
    const job = await pendingCreateJobOf(deps.outbox, id);
    if (job !== undefined) createJobs.set(id, job);
  }

  await deps.db.runInTransaction(async tx => {
    for (const id of input.messageIds) {
      const msg = await deps.messageRepo.findById(id, tx);
      if (!msg) {
        skipped.push(id);
        continue;
      }
      if (!canDeleteMessage(msg, input.userId, input.userRole)) {
        skipped.push(id);
        continue;
      }
      // Never sealed or sent: it goes without being sent, and is not asked of
      // the server — see `deleteMessage`.
      if (await takeBackUnsent(id, tx, deps, sealedFiles)) {
        deleted.push(id);
        continue;
      }
      await deps.messageRepo.deleteLocal(id, deletedAt, tx);
      deleted.push(id);
      toSend.push(id);
    }
    if (toSend.length === 0) return;
    // A row has one parent: a message whose send is still on its way is deleted by a row of its
    // own, chained behind that send; the others go together, in rows of the plane's bound.
    // MUTATION: every id batched with no parent — a delete overtakes the send it deletes.
    const groups: Array<{ ids: string[]; parent?: string }> = toSend
      .filter(id => createJobs.has(id))
      .map(id => ({ ids: [id], parent: createJobs.get(id) }));
    const free = toSend.filter(id => !createJobs.has(id));
    if (peer !== null) {
      // The delete of a DM is the peer's to apply, never a server's:
      // deposits, each naming at most what ONE control holds — computed from the control
      // capacity, never the reader's bound alone: cut by 100 it was refused
      // at the plan past 32 ids, and a bulk delete never reached the peer.
      const perControl = Math.min(
        DM_DELETE_MAX_IDS,
        dmDeleteIdsPerControl(dmControlCapacity("message.deleted")),
      );
      for (let i = 0; i < free.length; i += perControl) {
        groups.push({ ids: free.slice(i, i + perControl) });
      }
      for (const { ids, parent } of groups) {
        const del = await deps.outbox.enqueue(tx, {
          op: DM_DELETE_OP,
          idempotency_key: generateUUID(),
          conversation_id: input.conversationId,
          parent_outbox_id: parent,
          payload: dmDeletePayload({
            conversation_id: input.conversationId,
            peer_user_id: peer,
            message_ids: ids,
            deleted_at: deletedAt,
          }),
        });
        await releaseOwnFiles(ids, input.userId, del.outbox_id, tx, deps);
      }
    } else if (await isPrivateGroupIn(tx, input.conversationId)) {
      // A private group's bulk delete: deposits, each naming at most the bound one event carries.
      for (let i = 0; i < free.length; i += GROUP_DELETE_MAX_IDS) {
        groups.push({ ids: free.slice(i, i + GROUP_DELETE_MAX_IDS) });
      }
      for (const { ids, parent } of groups) {
        const del = await deps.outbox.enqueue(tx, {
          op: GRP_DELETE_OP,
          idempotency_key: generateUUID(),
          conversation_id: input.conversationId,
          parent_outbox_id: parent,
          payload: grpDeletePayload({
            conversation_id: input.conversationId,
            message_ids: ids,
            deleted_at: deletedAt,
          }),
        });
        await releaseOwnFiles(ids, input.userId, del.outbox_id, tx, deps);
      }
    } else {
      if (free.length > 0) groups.push({ ids: free });
      for (const { ids, parent } of groups) {
        // Server requires request_id IN the payload (used as idempotency
        // anchor at serverless/message-delete-bulk/function.go:30). The
        // outbox row's idempotency_key is metadata for the outbox table
        // only; the RPC body that gets `oh.ReadStdin`'d needs its own
        // request_id field. We share the same UUID for both so retries
        // collapse symmetrically on either side.
        const requestId = generateUUID();
        await deps.outbox.enqueue(tx, {
          op: "message.delete-bulk",
          idempotency_key: requestId,
          conversation_id: input.conversationId,
          parent_outbox_id: parent,
          payload: {
            request_id: requestId,
            conversation_id: input.conversationId,
            message_ids: ids,
            deleted_at: deletedAt,
          },
        });
      }
    }
  });

  await discardTakenBack(sealedFiles, deps);
  return { deleted, skipped };
}
