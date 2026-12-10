/**
 * The outbox's upload step: upload what is not stored yet, then
 * complete — see `queuedUploadJob` for the whole shape.
 *
 * BOUND TO THE JOB'S ACCOUNT. The upload goes out under the resident session's
 * token and reads sealed files from a directory. Both are asked of the account
 * that OWNS the job (`row.user_id`), never of whoever is active when the flush
 * runs: a flush racing an account switch would otherwise upload account A's file
 * under B's token, or read B's directory and fail A's message as "file lost" —
 * for good. The session is checked before every file (`UploadWaitingForSession`
 * defers, fails nothing) and the paths are named from the job's account.
 */

import type { LocalDb, Tx } from "@/infrastructure/db";
import type { OutboxRow } from "@/infrastructure/sync/types";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { MessageRepository } from "@/data/repositories/MessageRepository";
import type {
  AttachmentRepository,
  AttachmentRow,
  AttachmentType,
} from "@/data/repositories/AttachmentRepository";
import { isStoredFileId } from "@/shared/storedFile";
import { PartBusyError, type StoredFileSession } from "@/data/attachments/storedFileUpload";
import { RpcError } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";
import type { SendFailureReason } from "@/shared/sendFailure";
import { QUEUED_SEND_OP, readQueuedSend } from "@/core/use-cases/messages/queuedSend";
import { DM_SEND_OP } from "@/core/use-cases/dm/sendDm";
import { GRP_SEND_OP } from "@/core/use-cases/groups/grpPlanners";
import {
  attachmentClaimRequest,
  claimsSentOf,
  isCancelledJob,
  releaseLoggedClaims,
  type LoggedClaim,
} from "./attachmentClaim";
import {
  ClaimRefusedError,
  PART_BUSY_BOUND_MS,
  ReservationRefusedError,
  StoredFilesNotDeletedError,
  UploadPartBusy,
  UploadUnreadableError,
  UploadWaitingForConnection,
  UploadWaitingForSession,
  createdFileIdsOf,
  isTransportDown,
  partBusyOf,
  readQueuedUpload,
  refusalOfUpload,
  sessionsOf,
  withSession,
  withStoredFiles,
  type QueuedUploadPayload,
  type StoredFiles,
} from "./queuedUploadJob";
import { uploadMetaOp } from "./uploadMeta";
import { mintCapsOf, ownCopyWithCaps, type CapsIntoSendDeps } from "./capsIntoSend";
import { forgetSendCapsules } from "@/shared/sendCapsules";
import { encodeRowCaps, type FetchCaps } from "@/data/crypto/v2/fetchCaps";
import { attachmentRowToDescriptor } from "@/shared/attachmentDescriptor";

export interface QueuedUploadDeps {
  /** `getFresh`: the rows were written moments ago, on the write connection. */
  db: Pick<LocalDb, "getFresh" | "getAllFresh" | "runInTransaction">;
  outbox: Pick<
    OutboxRepository,
    | "findById"
    | "findByIdIn"
    | "findByOpAndKey"
    | "updatePayload"
    | "markSynced"
    | "enqueue"
    | "discardTree"
  >;
  attachments: Pick<
    AttachmentRepository,
    | "markUploading"
    | "markUploadProgress"
    | "markUploaded"
    | "releaseUploading"
    | "markFailedOfMessage"
    | "setFetchCaps"
  >;
  messageRepo: Pick<MessageRepository, "setMetadataOfPending" | "removeUndelivered" | "markFailed">;
  /** The user id of the session signed in NOW, or null. */
  sessionAccount: () => string | null;
  /**
   * Reserve one attachment's storage before its upload (`attachment.reserve`): the server judges the tier's cap and the quota for its SEALED
   * size alone (the padded size is all the server learns of a file).
   * Throws the RpcError it was answered.
   */
  reserve: (input: { attachmentId: string; sealedBytes: number }) => Promise<void>;
  /**
   * Claim one stored object as its uploader (`attachment.claim`): the request
   * `attachmentClaimRequest` builds, keyed by its claim id (a second call is answered from the
   * server's record). Throws the RpcError it was answered.
   */
  claim: (request: { idempotencyKey: string; payload: Record<string, unknown> }) => Promise<void>;
  /** The sealed size of a file of `plainBytes` (the core's `sealedFileSize`, ANCHFILE v2). */
  sealedBytesOf: (plainBytes: number) => number;
  /**
   * A video's thumbnail as a stored object of its own:
   * its claim id, derived from its key (`thumbnailClaimIdOf`, opened from the row's at-rest seal),
   * and its sealed size (the sealed thumbnail waiting in `accountId`'s directory). Reserved and
   * claimed under that id, never named on its file's claim.
   */
  thumbnailObjectOf: (input: {
    accountId: string;
    attachmentId: string;
    sealedThumbnailKey: string;
  }) => Promise<{ claimId: string; sealedBytes: number }>;
  /** The fetch caps of the stored files, into the message's sealed body. */
  caps: CapsIntoSendDeps;
  /**
   * Upload one attachment's sealed files as stored files, in parts, read from
   * `accountId`'s directory; throws `OutgoingFileLostError` if they are
   * gone. `sessions` are what earlier runs began; `onSession` keeps a new one in
   * the job before its first part; `beforeEach` is asked before every request, each
   * part included, and throws to stop (a take-back among the reasons).
   */
  upload: (input: {
    accountId: string;
    attachmentId: string;
    filename: string;
    mimeType: string;
    hasThumbnail: boolean;
    sessions: Partial<Record<"file" | "thumbnail", StoredFileSession>>;
    onSession: (role: "file" | "thumbnail", session: StoredFileSession) => Promise<void>;
    beforeEach: () => Promise<void>;
    signal: AbortSignal;
    /** The fraction of the file the gateway holds. */
    onProgress: (fraction: number) => void;
  }) => Promise<{ fileId: string; thumbnailFileId: string | null }>;
  /**
   * Delete stored files this job created, under the resident session (the caller has checked it
   * is the job's account): resolves once every one is gone, throws the first answer that is not
   * (`AttachmentManager.deleteStoredFiles`). Idempotent: a file already gone is done.
   */
  deleteStoredFiles: (fileIds: readonly string[]) => Promise<void>;
  /** Delete the sealed files of these attachments of `accountId`. Idempotent. */
  discardSealed: (attachmentIds: readonly string[], accountId: string) => Promise<void>;
  /** Index the sender's own copy under the stored file id, for the cache. */
  rememberSentCopy: (input: {
    fileId: string;
    localPath: string;
    type: AttachmentType;
    fileHash: string | null;
  }) => Promise<void>;
}

export type QueuedUploadOutcome = "uploaded" | "moot";

/** The job's row was removed (a take-back, a wipe) while the upload ran. */
class UploadRowGone extends Error {
  constructor(readonly state: Exclude<QueuedState, "queued"> = "message-gone") {
    super("the outbox row of an upload is gone");
    this.name = "UploadRowGone";
  }
}

/** The upload was stopped (logout, vanish, a suspended app) while it ran. */
class UploadStopped extends Error {
  constructor() {
    super("the upload was stopped");
    this.name = "UploadStopped";
  }
}

/**
 * Throws when the signal has fired. React Native's AbortSignal (the
 * `abort-controller` package it installs) has `aborted` and nothing newer: no
 * `throwIfAborted`, no `reason` — calling the first threw a TypeError on every
 * upload on the device, while Node's signal in the tests has it.
 */
function throwIfStopped(signal: AbortSignal): void {
  if (signal.aborted) throw new UploadStopped();
}

/** Where the job stands: still queued, its message gone, or its message deleted. */
type QueuedState = "queued" | "message-gone" | "message-deleted";

async function queuedState(
  row: OutboxRow,
  messageId: string,
  deps: QueuedUploadDeps,
): Promise<QueuedState> {
  // A job taken back is gone with its message, or — once it may have claimed — told to end
  // itself: either says "no longer wanted".
  const current = await deps.outbox.findById(row.outbox_id);
  if (!current || isCancelledJob(current)) return "message-gone";
  const message = await deps.db.getFresh<{ deleted_at: string | null }>(
    `SELECT deleted_at FROM messages WHERE message_id = ?`,
    [messageId],
  );
  if (!message) return "message-gone";
  return message.deleted_at !== null ? "message-deleted" : "queued";
}

/**
 * Sealed files removed AFTER a transaction has committed. A failure here is said
 * and never rethrown: the commit stands, and a throw would revive a job already
 * SYNCED or flip a message to FAILED over files that are merely left behind (the
 * account's erase removes them) — as `deleteMessage` does for a take-back.
 */
async function discardQuietly(
  ids: readonly string[],
  accountId: string,
  deps: Pick<QueuedUploadDeps, "discardSealed">,
  messageId: string,
): Promise<void> {
  try {
    await deps.discardSealed(ids, accountId);
  } catch (err) {
    logger.error("queuedUpload.sealed_files_not_removed", err, { messageId, count: ids.length });
  }
}

/**
 * Run an `attachment.upload` job. Resolves "moot" when there is nothing left to
 * do because the message is gone from this device or was taken back — SETTLED
 * here, in one transaction, so the flusher only has to stop. Throws everything
 * else; whether that is a final answer is `refusalOfUpload`'s to say.
 *
 * `connected` is asked before every upload, not once: nothing is attempted with
 * the connection down, and an attempt that fails with the transport after the
 * connection went down is the same fact (`UploadWaitingForConnection`). The job
 * is re-checked between files and when a file fails: a take-back that landed
 * mid-upload ends the job moot, and is never read as a refusal.
 */
export async function runQueuedUpload(
  input: { row: OutboxRow; signal: AbortSignal; connected: () => boolean },
  deps: QueuedUploadDeps,
): Promise<QueuedUploadOutcome> {
  const job = readQueuedUpload(input.row.payload);
  const accountId = input.row.user_id;
  if (!accountId) throw new UploadUnreadableError("an upload job names no account");
  const ids = job.files.map(f => f.attachment_id);
  // The job ends itself: the stored files it created are deleted first (nothing else ever would), then what it logged as claimed is released (nothing of it
  // may stay held for a message nobody will see), and it goes with everything hanging off it. A
  // delete that fails throws, the job stays (told to end itself) and its next run tries again.
  const settleMoot = async (state: QueuedState): Promise<QueuedUploadOutcome> => {
    await deleteCreatedFiles(input.row, accountId, input, deps);
    await deps.db.runInTransaction(async tx => {
      const current = await deps.outbox.findByIdIn(input.row.outbox_id, tx);
      if (current) await releaseLoggedClaims(current, tx, deps.outbox);
      await deps.outbox.discardTree(input.row.outbox_id, tx);
      if (state === "message-deleted") await deps.messageRepo.removeUndelivered(job.message_id, tx);
    });
    await discardQuietly(ids, accountId, deps, job.message_id);
    logger.info("queuedUpload.moot", { messageId: job.message_id, state });
    return "moot";
  };

  // Gone from this device (an erase), or deleted before it was sent: a message
  // nobody will see is not uploaded for anyone.
  const first = await queuedState(input.row, job.message_id, deps);
  if (first !== "queued") return settleMoot(first);

  try {
    await uploadMissing(input.row, job, accountId, input, deps);
    return await complete(input.row, job, accountId, input, deps);
  } catch (err) {
    // Stopped (logout, vanish): the database may be closing, and the row is
    // revived at the next boot. Nothing is read or written — asked FIRST, before
    // any branch that settles the job in the database.
    if (input.signal.aborted) throw err;
    if (err instanceof UploadRowGone) return settleMoot(err.state);
    // A take-back that landed while this ran must not read as a refusal: the
    // sealed files it removed make the NEXT read of one `OutgoingFileLostError`.
    const state = await stateAfterFailure(input.row, job.message_id, deps);
    if (state !== "queued") return settleMoot(state);
    // Whatever stopped it, no bubble keeps spinning for an upload nobody runs.
    await releaseAfterFailure(job.message_id, deps);
    // A final answer: the message will never leave, so the stored files the job created are
    // deleted before the refusal is reported (the flusher fails the job for good after it, and a
    // job refused for good never runs again). A delete that fails is thrown instead; the job is
    // retried, answered the same way, and deletes again.
    // MUTATION: no delete here — a claim refused for good leaves the file stored, kept until
    // deleted, with nothing that ever names it again.
    if (refusalOfUpload(err) !== null) {
      try {
        await deleteCreatedFiles(input.row, accountId, input, deps);
      } catch (deleteErr) {
        logger.warn("queuedUpload.refusal_waits_for_delete", {
          messageId: job.message_id,
          refusal: refusalOfUpload(err),
          detail: deleteErr instanceof Error ? deleteErr.message : String(deleteErr),
        });
        throw deleteErr;
      }
    }
    throw err;
  }
}

/**
 * Delete every stored file the job created (its `sessions`, read fresh from its row), for a
 * message that ends unsent. Behind the same checks as an upload: stopped, offline (nothing
 * attempted, `UploadWaitingForConnection`), another account's session (`UploadWaitingForSession`).
 * Any other failure is `StoredFilesNotDeletedError`, never final: the job is retried. A job whose
 * row is gone has nothing left to name; one that created nothing deletes nothing.
 */
async function deleteCreatedFiles(
  row: OutboxRow,
  accountId: string,
  input: { signal: AbortSignal; connected: () => boolean },
  deps: QueuedUploadDeps,
): Promise<void> {
  // On the write connection: a session kept moments ago is in it.
  const current = await deps.db.runInTransaction(tx => deps.outbox.findByIdIn(row.outbox_id, tx));
  if (!current) return;
  const fileIds = createdFileIdsOf(readQueuedUpload(current.payload));
  if (fileIds.length === 0) return;
  throwIfStopped(input.signal);
  if (!input.connected()) throw new UploadWaitingForConnection();
  if (deps.sessionAccount() !== accountId) throw new UploadWaitingForSession();
  try {
    await deps.deleteStoredFiles(fileIds);
  } catch (err) {
    if (input.signal.aborted) throw new UploadStopped();
    if (isTransportDown(err) && !input.connected()) throw new UploadWaitingForConnection();
    throw new StoredFilesNotDeletedError(fileIds, err);
  }
  logger.info("queuedUpload.stored_files_deleted", {
    outbox_id: row.outbox_id,
    files: fileIds.length,
  });
}

async function stateAfterFailure(
  row: OutboxRow,
  messageId: string,
  deps: QueuedUploadDeps,
): Promise<QueuedState> {
  try {
    return await queuedState(row, messageId, deps);
  } catch (stateErr) {
    // The original error is what the flusher must see; this one is said.
    logger.warn("queuedUpload.state_unreadable", {
      messageId,
      detail: stateErr instanceof Error ? stateErr.message : String(stateErr),
    });
    return "queued";
  }
}

async function releaseAfterFailure(messageId: string, deps: QueuedUploadDeps): Promise<void> {
  try {
    await deps.db.runInTransaction(tx => deps.attachments.releaseUploading(messageId, tx));
  } catch (releaseErr) {
    logger.warn("queuedUpload.release_failed", {
      messageId,
      detail: releaseErr instanceof Error ? releaseErr.message : String(releaseErr),
    });
  }
}

async function attachmentRowsOf(messageId: string, deps: QueuedUploadDeps) {
  return deps.db.getAllFresh<AttachmentRow>(
    `SELECT * FROM message_attachments WHERE message_id = ? ORDER BY uploaded_at ASC`,
    [messageId],
  );
}

/** What a storage answer must be before it is recorded as an attachment's file. */
function checkedAnswer(stored: { fileId: string; thumbnailFileId: string | null }): {
  fileId: string;
  thumbnailFileId: string | null;
} {
  if (!isStoredFileId(stored.fileId)) {
    throw new Error("the storage answered an upload with a file id of an unknown shape");
  }
  if (stored.thumbnailFileId !== null && !isStoredFileId(stored.thumbnailFileId)) {
    throw new Error("the storage answered a thumbnail upload with a file id of an unknown shape");
  }
  return stored;
}

/**
 * Keep a stored-file session in the job's payload before its first part is sent:
 * the next run, after a retry, a restart or a kill, goes on with it. A job told to end itself
 * meanwhile keeps it all the same — the file was created, and the job's end deletes what its
 * log names — and the upload stops (`UploadRowGone`). A job whose row is gone has no log: the
 * file it created has no part, and the gateway lets it lapse after 24 hours.
 */
async function keepSession(
  jobRow: OutboxRow,
  attachmentId: string,
  role: "file" | "thumbnail",
  session: StoredFileSession,
  deps: QueuedUploadDeps,
): Promise<void> {
  const cancelled = await deps.db.runInTransaction(async tx => {
    const current = await deps.outbox.findByIdIn(jobRow.outbox_id, tx);
    if (!current) throw new UploadRowGone();
    const payload = JSON.parse(current.payload) as Record<string, unknown>;
    // MUTATION: nothing kept for a cancelled job — the file created a moment ago is named
    // nowhere, and its end deletes everything but it.
    await deps.outbox.updatePayload(
      jobRow.outbox_id,
      withSession(payload, attachmentId, role, session),
      tx,
    );
    return isCancelledJob(current);
  });
  // Thrown after the commit: the session is in the log either way.
  if (cancelled) throw new UploadRowGone();
}

/** Upload every attachment whose files are not stored yet, one at a time. */
async function uploadMissing(
  jobRow: OutboxRow,
  job: QueuedUploadPayload,
  accountId: string,
  input: { signal: AbortSignal; connected: () => boolean },
  deps: QueuedUploadDeps,
): Promise<void> {
  const rows = new Map(
    (await attachmentRowsOf(job.message_id, deps)).map(r => [r.attachment_id, r]),
  );
  // A DM's or a private group's files are claimed by their uploader (a thumbnail as an object of
  // its own, reserved here); a public group's are registered with their message and reserve none.
  const claimed =
    (await deps.outbox.findByOpAndKey(DM_SEND_OP, job.message_id)) !== null ||
    (await deps.outbox.findByOpAndKey(GRP_SEND_OP, job.message_id)) !== null;
  for (const file of job.files) {
    const row = rows.get(file.attachment_id);
    if (!row) throw new UploadUnreadableError(`attachment ${file.attachment_id} has no row`);
    // The file id on the row is the record that it is stored and completed: a
    // retry, a restart or a second pass skips it.
    if (row.encrypted_file_url !== "" && row.client_upload_status === "UPLOADED") continue;
    // Between files the job may have been taken back: stop, do not upload for a
    // message that is gone.
    const state = await queuedState(jobRow, job.message_id, deps);
    if (state !== "queued") throw new UploadRowGone(state);
    throwIfStopped(input.signal);
    if (!input.connected()) throw new UploadWaitingForConnection();
    // The token the upload would go out under is the resident session's.
    if (deps.sessionAccount() !== accountId) throw new UploadWaitingForSession();
    // Reserved before a byte is sent: the cap and the quota are the
    // server's to judge, and a refusal costs no upload and sends no message.
    await reserveOrRefuse(file.attachment_id, row.file_size, input, deps);
    // A video's thumbnail is reserved as an object of its own, under its own claim id.
    if (file.thumbnail && claimed) {
      const thumb = await thumbnailObject(row, accountId, deps);
      await reserveSealed(thumb.claimId, thumb.sealedBytes, input, deps);
    }
    throwIfStopped(input.signal);
    await deps.db.runInTransaction(tx => deps.attachments.markUploading(file.attachment_id, tx));
    const progress = progressWriter(file.attachment_id, deps);
    let stored;
    try {
      stored = await deps.upload({
        accountId,
        attachmentId: file.attachment_id,
        filename: file.file_name,
        mimeType: file.mime_type,
        hasThumbnail: file.thumbnail,
        sessions: sessionsOf(job, file.attachment_id),
        onSession: (role, session) => keepSession(jobRow, file.attachment_id, role, session, deps),
        // Before every request of the upload, each part included: the same checks as before
        // the file, the take-back among them — a take-back mid-file stops at the next part, not
        // after the last.
        // MUTATION: the job's state not asked here — a 500 MB file taken back at its first part
        // sends all 60 before the job ends.
        beforeEach: async () => {
          throwIfStopped(input.signal);
          if (!input.connected()) throw new UploadWaitingForConnection();
          if (deps.sessionAccount() !== accountId) throw new UploadWaitingForSession();
          const now = await queuedState(jobRow, job.message_id, deps);
          if (now !== "queued") throw new UploadRowGone(now);
        },
        signal: input.signal,
        onProgress: progress.report,
      });
    } catch (err) {
      // A part held by a request that is gone: waited out inside Orama's takeover window.
      if (err instanceof PartBusyError) throw await partBusyOutcome(jobRow, err, deps);
      // Any other outcome ends the busy spell: a later busy answer is a new one, counted anew.
      if (!input.signal.aborted)
        await deps.db.runInTransaction(tx => dropPartBusy(jobRow, deps, tx));
      if (isTransportDown(err) && !input.connected()) throw new UploadWaitingForConnection();
      throw err;
    } finally {
      // No progress write may land after the row moved on.
      await progress.drained();
    }
    // A stack stopped while the request was in the air (or in the JWT call before
    // it, which takes no signal) writes nothing when the answer comes late.
    throwIfStopped(input.signal);
    const checked = checkedAnswer(stored);
    await deps.db.runInTransaction(async tx => {
      await deps.attachments.markUploaded(
        file.attachment_id,
        checked.fileId,
        checked.thumbnailFileId,
        tx,
      );
      await dropPartBusy(jobRow, deps, tx);
    });
  }
}

/**
 * What a busy part (409 PART_IN_PROGRESS) is for this job: `UploadPartBusy`, a wait, inside
 * `PART_BUSY_BOUND_MS` of the first busy answer for that part; past it, the gateway's answer as
 * it came, judged by the ordinary failure path. The first answer's time is kept on the job, in
 * the transaction that reads it, so a restart keeps the bound; a busy answer for another part
 * or file starts its own.
 */
async function partBusyOutcome(
  jobRow: OutboxRow,
  err: PartBusyError,
  deps: QueuedUploadDeps,
): Promise<Error> {
  const now = Date.now();
  const since = await deps.db.runInTransaction(async tx => {
    const current = await deps.outbox.findByIdIn(jobRow.outbox_id, tx);
    if (!current) throw new UploadRowGone();
    const payload = JSON.parse(current.payload) as QueuedUploadPayload;
    const mark = partBusyOf(payload);
    if (mark && mark.file_id === err.fileId && mark.part === err.part) return mark.since;
    // MUTATION: the mark not kept — every run counts from its own first answer, and a part
    // held for good is waited on for ever.
    await deps.outbox.updatePayload(
      jobRow.outbox_id,
      { ...payload, part_busy: { file_id: err.fileId, part: err.part, since: now } },
      tx,
    );
    return now;
  });
  const waitedMs = now - since;
  // MUTATION: no bound — a part another live request holds is asked every 15 s, for ever.
  const overBound = waitedMs >= PART_BUSY_BOUND_MS;
  logger[overBound ? "warn" : "info"]("outbox.upload_part_busy", {
    outbox_id: jobRow.outbox_id,
    part: err.part,
    waited_ms: waitedMs,
    over_bound: overBound,
  });
  return overBound ? err : new UploadPartBusy(err.part, waitedMs);
}

/** End the job's busy spell, if it has one (a row that is gone has none). */
async function dropPartBusy(jobRow: OutboxRow, deps: QueuedUploadDeps, tx: Tx): Promise<void> {
  const current = await deps.outbox.findByIdIn(jobRow.outbox_id, tx);
  if (!current) return;
  const payload = JSON.parse(current.payload) as QueuedUploadPayload;
  if (payload.part_busy === undefined) return;
  const { part_busy: _ended, ...rest } = payload;
  await deps.outbox.updatePayload(jobRow.outbox_id, rest as Record<string, unknown>, tx);
}

/**
 * The upload's progress onto the attachment's row, for the sender's ring
 * (a 390 MB file showed a clock and no word of when it would
 * be sent). The upload task reports many times a second; the row takes a write
 * only when the whole percent moves, one at a time, the newest waiting one
 * replacing an older one. A write that fails is said and the upload goes on:
 * the ring is behind, the file is not.
 */
function progressWriter(attachmentId: string, deps: QueuedUploadDeps) {
  let wanted = -1;
  let written = -1;
  let running: Promise<void> | null = null;
  const pump = async () => {
    while (wanted > written) {
      const percent = wanted;
      try {
        await deps.db.runInTransaction(tx =>
          deps.attachments.markUploadProgress(attachmentId, percent, tx),
        );
      } catch (err) {
        logger.warn("queuedUpload.progress_write_failed", {
          attachmentId,
          percent,
          detail: err instanceof Error ? err.message : String(err),
        });
      }
      written = percent;
    }
    running = null;
  };
  return {
    report: (fraction: number) => {
      const percent = Math.min(99, Math.max(0, Math.floor(fraction * 100)));
      if (percent <= wanted) return;
      wanted = percent;
      if (!running) running = pump();
    },
    drained: async () => {
      while (running) await running;
    },
  };
}

/**
 * Ask for an attachment's reservation. A final answer is `ReservationRefusedError`
 * (refusalOfUpload fails the message with it); an answer that may change, or no
 * answer, is thrown as it came and retried — `UploadWaitingForConnection` when
 * the connection went down under it.
 */
async function reserveOrRefuse(
  attachmentId: string,
  plainBytes: number | null,
  input: { connected: () => boolean },
  deps: QueuedUploadDeps,
): Promise<void> {
  if (typeof plainBytes !== "number" || plainBytes <= 0) {
    throw new UploadUnreadableError(`attachment ${attachmentId} has no size to reserve`);
  }
  await reserveSealed(attachmentId, deps.sealedBytesOf(plainBytes), input, deps);
}

/** `reserveOrRefuse` for an object whose sealed size is known (a thumbnail's). */
async function reserveSealed(
  reservationId: string,
  sealedBytes: number,
  input: { connected: () => boolean },
  deps: QueuedUploadDeps,
): Promise<void> {
  try {
    await deps.reserve({ attachmentId: reservationId, sealedBytes });
  } catch (err) {
    if (err instanceof RpcError && !err.retryable) {
      const details = err.details ?? {};
      const limit = Number(details.limit_bytes);
      throw new ReservationRefusedError(
        err.code,
        typeof details.reason === "string" ? details.reason : null,
        Number.isSafeInteger(limit) && limit > 0 ? limit : null,
      );
    }
    if (!input.connected()) throw new UploadWaitingForConnection();
    throw err;
  }
}

/**
 * The thumbnail of `row` as an object of its own: its claim id and
 * sealed size. A row that has a thumbnail and no key for it is a fault, final.
 */
async function thumbnailObject(
  row: Pick<AttachmentRow, "attachment_id" | "metadata">,
  accountId: string,
  deps: QueuedUploadDeps,
): Promise<{ claimId: string; sealedBytes: number }> {
  const key = attachmentRowToDescriptor(row as AttachmentRow).thumbnail_encryption_key;
  if (!key) {
    throw new UploadUnreadableError(`attachment ${row.attachment_id} has a thumbnail and no key`);
  }
  return deps.thumbnailObjectOf({
    accountId,
    attachmentId: row.attachment_id,
    sealedThumbnailKey: key,
  });
}

/**
 * The fetch caps of every stored file of the message, minted under the job's
 * account, each mint behind the same checks as an upload: stopped,
 * offline (nothing attempted, no attempt spent) or another session.
 */
async function mintAll(
  job: QueuedUploadPayload,
  accountId: string,
  input: { signal: AbortSignal; connected: () => boolean },
  deps: QueuedUploadDeps,
): Promise<Map<string, FetchCaps>> {
  const rows = await attachmentRowsOf(job.message_id, deps);
  try {
    return await mintCapsOf(rows, accountId, deps.caps, () => {
      throwIfStopped(input.signal);
      if (!input.connected()) throw new UploadWaitingForConnection();
      if (deps.sessionAccount() !== accountId) throw new UploadWaitingForSession();
    });
  } catch (err) {
    if (isTransportDown(err) && !input.connected()) throw new UploadWaitingForConnection();
    throw err;
  }
}

/**
 * The message row's own copy replaced by the one with caps, when it is still the
 * copy the send was queued with (an edit made meanwhile sealed its own): what a
 * later resend opens carries the caps too.
 */
async function replaceOwnCopy(
  tx: Parameters<Parameters<QueuedUploadDeps["db"]["runInTransaction"]>[0]>[0],
  messageId: string,
  from: string,
  to: string,
): Promise<void> {
  await tx.execute(
    `UPDATE messages SET encrypted_content = ? WHERE message_id = ? AND encrypted_content = ?`,
    [to, messageId, from],
  );
}

/**
 * The caps the uploader minted, kept on its own attachment rows too: the
 * author's own device re-downloads its own file with them after the cache let it go, as any
 * reader does, instead of finding none and asking itself for caps.
 */
async function keepOwnCaps(
  tx: Parameters<Parameters<QueuedUploadDeps["db"]["runInTransaction"]>[0]>[0],
  caps: ReadonlyMap<string, FetchCaps>,
  deps: QueuedUploadDeps,
): Promise<void> {
  for (const [attachmentId, c] of caps) {
    await deps.attachments.setFetchCaps(attachmentId, encodeRowCaps(c), tx);
  }
}

/** Every file is stored: put the file ids where they are sent, and settle the job. */
async function complete(
  row: OutboxRow,
  job: QueuedUploadPayload,
  accountId: string,
  input: { signal: AbortSignal; connected: () => boolean },
  deps: QueuedUploadDeps,
): Promise<QueuedUploadOutcome> {
  const { signal } = input;
  // A stack that was stopped while the last file was in the air does not write
  // its completion into a database that is closing.
  throwIfStopped(signal);
  // Read BEFORE the transaction: on the write connection, inside it, this read
  // would wait behind it (see `pendingCreateJobOf`). A DM's message is sent by
  // its `dm.send`, a private group's by its `grp.send`, a public group's by
  // its `message.create`: exactly one exists. A `grp.send` reads the stored files from the
  // message row when it is planned, as a `dm.send` does, so it completes the same way.
  // MUTATION: `grp.send` not looked for — a private group's photo uploads, then the job
  // settles moot ("message-gone") and the message is never sent.
  const dmSend =
    (await deps.outbox.findByOpAndKey(DM_SEND_OP, job.message_id)) ??
    (await deps.outbox.findByOpAndKey(GRP_SEND_OP, job.message_id));
  const create = dmSend ? null : await deps.outbox.findByOpAndKey(QUEUED_SEND_OP, job.message_id);
  // Nothing mints caps for a message that was taken back.
  if (!dmSend && !create) throw new UploadRowGone();
  // A DM's or a private group's files are claimed BEFORE anything can reveal them:
  // the send is this job's child and cannot start before the completion below, which runs only
  // once every claim was answered yes.
  if (dmSend) await claimAll(row, job, accountId, input, deps);
  const caps = await mintAll(job, accountId, input, deps);
  if (dmSend) {
    const stored = await completeIntoDmSend(row, job, accountId, dmSend, caps, signal, deps);
    await discardQuietly(
      stored.map(r => r.attachment_id),
      accountId,
      deps,
      job.message_id,
    );
    return rememberStored(stored, job, accountId, deps);
  }
  if (!create) throw new UploadRowGone();
  const queued = readQueuedSend(JSON.parse(create.payload) as Record<string, unknown>);
  if (queued === null) {
    // The create was sealed before its files were stored: it waits for this job,
    // so it cannot be. A fault, final, said.
    throw new UploadUnreadableError("the message was sealed before its attachments were stored");
  }
  const rows = await attachmentRowsOf(job.message_id, deps);
  const stored: StoredFiles[] = rows.map(r => {
    if (!r.encrypted_file_url) {
      throw new UploadUnreadableError(`attachment ${r.attachment_id} has no stored file`);
    }
    return {
      attachmentId: r.attachment_id,
      fileId: r.encrypted_file_url,
      thumbnailFileId: r.thumbnail_url,
    };
  });
  const patched = withStoredFiles(JSON.parse(create.payload) as Record<string, unknown>, stored);
  // The caps go into the copy the flusher seals the message from.
  const selfSealed = await ownCopyWithCaps(queued.seal.self_sealed, caps, deps.caps);
  patched.payload = {
    ...patched.payload,
    seal: { ...queued.seal, self_sealed: selfSealed },
  };

  // Immediately before the transaction: the reads above took time, and a stack
  // stopped meanwhile does not write into a database that is closing.
  throwIfStopped(signal);
  await deps.db.runInTransaction(async tx => {
    await requireLiveJob(row, tx, deps);
    // 0 rows: the create is gone, and its parent with it (a take-back).
    if ((await deps.outbox.updatePayload(create.outbox_id, patched.payload, tx)) === 0) {
      throw new UploadRowGone();
    }
    await deps.messageRepo.setMetadataOfPending(job.message_id, patched.metadata, tx);
    await replaceOwnCopy(tx, job.message_id, queued.seal.self_sealed, selfSealed);
    await keepOwnCaps(tx, caps, deps);
    for (const r of rows) {
      await deps.outbox.enqueue(
        tx,
        uploadMetaOp({
          attachmentId: r.attachment_id,
          messageId: job.message_id,
          conversationId: job.conversation_id,
          attachmentType: r.attachment_type,
          fileId: r.encrypted_file_url,
          thumbnailFileId: r.thumbnail_url,
          mimeType: r.mime_type,
          sealedBytes: deps.sealedBytesOf(r.file_size as number),
          parentOutboxId: create.outbox_id,
        }),
      );
    }
    await deps.outbox.markSynced(row.outbox_id, tx);
  });
  // The copy without the caps is on no row now: what was kept of it for the send goes.
  forgetSendCapsules([queued.seal.self_sealed]);

  // After the commit: the sealed files are spent, and the cache can find the
  // sender's own copy by the file id. Neither can undo the commit.
  await discardQuietly(
    rows.map(r => r.attachment_id),
    accountId,
    deps,
    job.message_id,
  );
  return rememberStored(rows, job, accountId, deps);
}

/**
 * After a completion committed: the sender's own copies indexed by their
 * file ids, and the job said done. Neither can undo the commit.
 */
async function rememberStored(
  rows: Awaited<ReturnType<typeof attachmentRowsOf>>,
  job: QueuedUploadPayload,
  accountId: string,
  deps: QueuedUploadDeps,
): Promise<QueuedUploadOutcome> {
  // The cache index is the open account's (persistentCache is bound to it): an
  // account switched in meanwhile must not get this account's entries, and the
  // index is optional — a download finds the file by its file id.
  const indexable = deps.sessionAccount() === accountId;
  if (!indexable) logger.info("queuedUpload.cache_entry_skipped", { messageId: job.message_id });
  for (const r of rows) {
    if (!indexable || !r.client_local_path) continue;
    try {
      await deps.rememberSentCopy({
        fileId: r.encrypted_file_url,
        localPath: r.client_local_path,
        type: r.attachment_type,
        fileHash: r.file_hash,
      });
    } catch (err) {
      logger.warn("queuedUpload.cache_entry_failed", {
        messageId: job.message_id,
        attachmentId: r.attachment_id,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }
  logger.info("queuedUpload.uploaded", { messageId: job.message_id, files: rows.length });
  return "uploaded";
}

/**
 * Every file of a DM's (or a private group's) message is stored and claimed:
 * the file ids go into the message row's descriptors — the send reads them from the row
 * when it is planned, and seals them inside the message — and the caps into the send's own
 * copy. One transaction, the job settled in it; only then can the send start.
 */
async function completeIntoDmSend(
  row: OutboxRow,
  job: QueuedUploadPayload,
  accountId: string,
  dmSend: OutboxRow,
  caps: ReadonlyMap<string, FetchCaps>,
  signal: AbortSignal,
  deps: QueuedUploadDeps,
): Promise<Awaited<ReturnType<typeof attachmentRowsOf>>> {
  const message = await deps.db.getFresh<{ metadata: string | null }>(
    `SELECT metadata FROM messages WHERE message_id = ?`,
    [job.message_id],
  );
  if (!message) throw new UploadRowGone();
  const rows = await attachmentRowsOf(job.message_id, deps);
  const stored: StoredFiles[] = rows.map(r => {
    if (!r.encrypted_file_url) {
      throw new UploadUnreadableError(`attachment ${r.attachment_id} has no stored file`);
    }
    return {
      attachmentId: r.attachment_id,
      fileId: r.encrypted_file_url,
      thumbnailFileId: r.thumbnail_url,
    };
  });
  const { metadata } = withStoredFiles({ metadata: message.metadata }, stored);
  // The caps go into the copy the planner seals the message from.
  const sendPayload = JSON.parse(dmSend.payload) as Record<string, unknown>;
  const queuedCopy = sendPayload.self_sealed;
  if (typeof queuedCopy !== "string") {
    throw new UploadUnreadableError("the message's send carries no own copy to put the caps in");
  }
  const selfSealed = await ownCopyWithCaps(queuedCopy, caps, deps.caps);
  throwIfStopped(signal);
  await deps.db.runInTransaction(async tx => {
    // Told to end itself meanwhile: it does not complete, it releases.
    await requireLiveJob(row, tx, deps);
    // The send is gone (a take-back): its parent, this job, went with it.
    const patchedSend = { ...sendPayload, self_sealed: selfSealed };
    if ((await deps.outbox.updatePayload(dmSend.outbox_id, patchedSend, tx)) === 0) {
      throw new UploadRowGone();
    }
    await deps.messageRepo.setMetadataOfPending(job.message_id, metadata, tx);
    await replaceOwnCopy(tx, job.message_id, queuedCopy, selfSealed);
    await keepOwnCaps(tx, caps, deps);
    await deps.outbox.markSynced(row.outbox_id, tx);
  });
  // The copy without the caps is on no row now: what was kept of it for the send goes.
  forgetSendCapsules([queuedCopy]);
  return rows;
}

/**
 * The job, as the completion's transaction sees it, still the message's to complete: present,
 * and not told to end itself. A take-back that cancelled it between the claims and
 * here must win: the job then releases what it claimed (`settleMoot`), never completes into a
 * send that could leave.
 */
async function requireLiveJob(
  row: OutboxRow,
  tx: Parameters<Parameters<QueuedUploadDeps["db"]["runInTransaction"]>[0]>[0],
  deps: QueuedUploadDeps,
): Promise<void> {
  const current = await deps.outbox.findByIdIn(row.outbox_id, tx);
  if (!current || isCancelledJob(current)) throw new UploadRowGone();
}

/** One object to claim: its log entry and the sealed size its reservation was made for. */
type ClaimToSend = LoggedClaim & { sealedBytes: number };

/**
 * Claim every stored object of the message as its uploader, BEFORE the message that
 * reveals their file ids can be sent: record → claim.
 *
 * Record: one transaction writes the claims about to be sent into the job's own payload
 * (`claims_sent`) — its durable log, read by whatever ends the message unsent — and refuses to
 * when the job was told to end itself. Claim: `attachment.claim`, one object at a time (the file,
 * then a video's thumbnail under its own claim id), each behind the same checks as an upload:
 * stopped, offline (nothing attempted), another session. A claim answered no for good narrows the
 * log to the claims answered yes — a refused claim holds nothing, a claim never sent holds nothing
 * — and fails the job (`ClaimRefusedError`, final). Which answers are final is `refusalOfUpload`'s
 * alone: any other failure — a refusal of the session or the device, a budget, a
 * node — is thrown as it came, judged by the outbox's one rule (`waitOf`, then a retry), its log
 * kept (a retry claims again: the server answers from its record).
 */
async function claimAll(
  jobRow: OutboxRow,
  job: QueuedUploadPayload,
  accountId: string,
  input: { signal: AbortSignal; connected: () => boolean },
  deps: QueuedUploadDeps,
): Promise<void> {
  const claims: ClaimToSend[] = [];
  for (const r of await attachmentRowsOf(job.message_id, deps)) {
    if (!r.encrypted_file_url) {
      throw new UploadUnreadableError(`attachment ${r.attachment_id} has no stored file`);
    }
    if (r.file_size === null || r.file_size <= 0) {
      throw new UploadUnreadableError(`attachment ${r.attachment_id} has no size to claim`);
    }
    claims.push({
      claim_id: r.attachment_id,
      file_id: r.encrypted_file_url,
      sealedBytes: deps.sealedBytesOf(r.file_size),
    });
    // Its thumbnail is an object of its own, claimed under the id it was
    // reserved under.
    if (r.thumbnail_url) {
      const thumb = await thumbnailObject(r, accountId, deps);
      claims.push({
        claim_id: thumb.claimId,
        file_id: r.thumbnail_url,
        sealedBytes: thumb.sealedBytes,
      });
    }
  }
  throwIfStopped(input.signal);
  // MUTATION: the log written after the claims — a take-back meanwhile finds nothing to release,
  // and a claim that landed holds the file for the tier's retention with no message.
  await deps.db.runInTransaction(async tx => {
    const current = await deps.outbox.findByIdIn(jobRow.outbox_id, tx);
    if (!current || isCancelledJob(current)) throw new UploadRowGone();
    const payload = JSON.parse(current.payload) as Record<string, unknown>;
    const logged = claimsSentOf(payload);
    const added = claims
      .filter(c => !logged.some(l => l.claim_id === c.claim_id))
      .map(c => ({ claim_id: c.claim_id, file_id: c.file_id }));
    await deps.outbox.updatePayload(
      jobRow.outbox_id,
      { ...payload, claims_sent: [...logged, ...added] },
      tx,
    );
  });
  const landed = new Set<string>();
  for (const c of claims) {
    // Taken back since the last claim: claim nothing more; the job ends itself and releases
    // its log (`settleMoot`).
    if (landed.size > 0) {
      const state = await queuedState(jobRow, job.message_id, deps);
      if (state !== "queued") throw new UploadRowGone(state);
    }
    throwIfStopped(input.signal);
    if (!input.connected()) throw new UploadWaitingForConnection();
    if (deps.sessionAccount() !== accountId) throw new UploadWaitingForSession();
    try {
      await deps.claim(
        attachmentClaimRequest({
          attachmentId: c.claim_id,
          fileId: c.file_id,
          sealedBytes: c.sealedBytes,
        }),
      );
    } catch (err) {
      if (err instanceof RpcError && !err.retryable) {
        const reason = err.details?.reason;
        const refused = new ClaimRefusedError(err.code, typeof reason === "string" ? reason : null);
        // MUTATION: every non-retryable answer taken as final — a claim refused for the session
        // (DEVICE_UNBOUND) fails a message whose files are stored and whose send would have waited.
        if (refusalOfUpload(refused) !== null) {
          await narrowLogTo(jobRow, landed, deps);
          throw refused;
        }
      }
      if (isTransportDown(err) && !input.connected()) throw new UploadWaitingForConnection();
      throw err;
    }
    landed.add(c.claim_id);
  }
}

/** The job's log narrowed to the claims answered yes in this run (a claim was refused for good). */
async function narrowLogTo(
  jobRow: OutboxRow,
  landed: ReadonlySet<string>,
  deps: QueuedUploadDeps,
): Promise<void> {
  await deps.db.runInTransaction(async tx => {
    const current = await deps.outbox.findByIdIn(jobRow.outbox_id, tx);
    if (!current) return;
    const payload = JSON.parse(current.payload) as Record<string, unknown>;
    const kept = claimsSentOf(payload).filter(c => landed.has(c.claim_id));
    await deps.outbox.updatePayload(jobRow.outbox_id, { ...payload, claims_sent: kept }, tx);
  });
}

/**
 * A job answered for good: the message is FAILED with the answer's own reason,
 * what was not stored is FAILED on its bubble, what the job logged as claimed is
 * released (its message never left, so nothing may hold its files), and
 * the sealed files are removed (nothing will upload them). The flusher marks the
 * OUTBOX row after this, so a crash between the two leaves a job that is run again
 * and answered the same way, never a failed job beside a message still showing a
 * clock — and its log, emptied with the release, is not released twice.
 */
export async function failQueuedUpload(
  input: { row: OutboxRow; reason: SendFailureReason },
  deps: Pick<QueuedUploadDeps, "db" | "attachments" | "messageRepo" | "discardSealed" | "outbox">,
): Promise<void> {
  const job = readQueuedUploadLenient(input.row.payload);
  if (!job || !input.row.user_id) {
    logger.error("queuedUpload.failed_job_unnamed", undefined, { outbox_id: input.row.outbox_id });
    return;
  }
  await deps.db.runInTransaction(async tx => {
    await deps.messageRepo.markFailed(job.message_id, input.reason, tx);
    await deps.attachments.markFailedOfMessage(job.message_id, tx);
    // The log as it stands now: the row the flusher holds predates it.
    // MUTATION: no release here — a claim refused after another landed leaves the landed one
    // held for the tier's retention, for a message that was never sent.
    const current = await deps.outbox.findByIdIn(input.row.outbox_id, tx);
    if (current) await releaseLoggedClaims(current, tx, deps.outbox);
  });
  await discardQuietly(
    job.files.map(f => f.attachment_id),
    input.row.user_id,
    deps,
    job.message_id,
  );
}

/** The payload if it can be read; a corrupt row names no message to fail. */
function readQueuedUploadLenient(raw: string): QueuedUploadPayload | null {
  try {
    return readQueuedUpload(raw);
  } catch {
    return null;
  }
}
