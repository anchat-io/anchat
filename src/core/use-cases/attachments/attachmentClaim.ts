/**
 * The account-plane calls of a DM's (and a private group's) files:
 * `attachment.claim` and `attachment.release`.
 *
 * A public group's file is registered through its message (`attachment.upload-meta`,
 * which needs the server's conversation row). A DM has no server conversation,
 * so its file is claimed by the uploader alone: the reservation consumed, the
 * stored file counted against the uploader's storage and released at the end of
 * the uploader's tier retention. The claim names the uploader and the stored file
 * (its file id, migration 0309), NEVER the message or the conversation — the
 * server learns that this account stored a file, not to whom it went. The message
 * carries the file ids, keys and fetch caps inside its seal.
 *
 * THE CLAIM GOES BEFORE THE MESSAGE THAT REVEALS IT. The recipient
 * learns the file id from the message; a recipient who could name it before
 * the uploader's claim existed (in a public group's message, say) would have the
 * claim refused `file_taken` for good. So the claim is a STEP OF THE UPLOAD JOB —
 * reserve → upload → record → claim → mint caps → complete — never an outbox row
 * of its own: the message's send stays the job's child, its parent never changes,
 * and it cannot start before the job has completed, which it does only once every
 * claim was answered yes (`runQueuedUpload`). "Record" is the job's durable log:
 * before its first claim call the job writes the claims it is about to send into
 * its own payload (`claims_sent`), so whatever ends the message unsent can release
 * exactly what the server may hold.
 *
 * ONE RULE FOR A FILE MESSAGE THAT ENDS UNSENT (`releaseUnsentFilesOf`): whatever
 * ends it — a take-back, a send refused for good, the send closed with its job, the
 * job refused, a conversation's removal or erase — releases what its job may have
 * claimed, in the transaction that ends it. Release (`attachment.release`) is also
 * the uploader's on a delete for everyone; a file nobody releases is unpinned at
 * its expiry by the storage prune.
 */

import type { Tx } from "@/infrastructure/db";
import type { OutboxOpInput, OutboxRow } from "@/infrastructure/sync/types";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { storedFileIdOf } from "@/shared/storedFile";
import { generateUUID } from "@/shared/uuid";
import { logger } from "@/infrastructure/logger";
import { DM_SEND_OP, isUnplannedDmJob } from "@/core/use-cases/dm/sendDm";
import { GRP_SEND_OP } from "@/core/use-cases/groups/grpPlanners";
import { QUEUED_SEND_OP, isUnsealedJob } from "@/core/use-cases/messages/queuedSend";
import { QUEUED_UPLOAD_OP } from "./queuedUploadJob";

export const ATTACHMENT_CLAIM_OP = "attachment.claim";
export const ATTACHMENT_RELEASE_OP = "attachment.release";

/**
 * The most objects one release names, claim ids and file ids together: `attachment-release`'s
 * bound (`oh.FileReleasesPerCall`). It said 128 here while the server refuses more than 32.
 */
export const ATTACHMENT_RELEASE_MAX_IDS = 32;

/** The sends whose files their upload job claims: a DM's and a private group's. */
export function isMessageSendOp(op: string): boolean {
  return op === DM_SEND_OP || op === GRP_SEND_OP;
}

/** One claim as the job logs it before sending it (`claims_sent`). */
export interface LoggedClaim {
  /** The attachment id of a file; a thumbnail's claim id for a thumbnail. */
  claim_id: string;
  /** The stored file's id. */
  file_id: string;
}

/**
 * The call that claims one stored object (`attachment.claim`, made by the upload
 * job itself). It names the SEALED size the reservation was made for and nothing
 * else of the object: no plaintext size, no kind — the server learns that
 * this account stored a padded object of that size. A video's thumbnail is an
 * object of its own, claimed under its own claim id (`thumbnailClaimIdOf`), never
 * named on its file's claim. The server's write is keyed by
 * the claim id, so a second call is answered from its record.
 */
export function attachmentClaimRequest(input: {
  /** The attachment id of a file; a thumbnail's claim id for a thumbnail. */
  attachmentId: string;
  /** The stored file's id. */
  fileId: string;
  /** The stored file's size (`sealedFileSize` of the plaintext): the reservation's. */
  sealedBytes: number;
}): { idempotencyKey: string; payload: Record<string, unknown> } {
  if (!Number.isSafeInteger(input.sealedBytes) || input.sealedBytes <= 0) {
    throw new Error(`attachment.claim: ${input.attachmentId} has no size`);
  }
  return {
    idempotencyKey: input.attachmentId,
    // No conversation and no message: the claim is the uploader's, and names no pair.
    payload: {
      attachment_id: input.attachmentId,
      file_id: storedFileIdOf(input.fileId, input.attachmentId),
      sealed_bytes: input.sealedBytes,
    },
  };
}

export function attachmentReleaseOp(input: {
  attachmentIds: readonly string[];
  /** Thumbnails, by stored file id (their claim id is derived from a key a delete does not open). */
  thumbnailFileIds?: readonly string[];
  /** Unique per release (a delete), so a retry dedupes and another delete does not. */
  requestId: string;
}): OutboxOpInput {
  const fileIds = (input.thumbnailFileIds ?? []).map(id => storedFileIdOf(id));
  const names = input.attachmentIds.length + fileIds.length;
  if (names === 0 || names > ATTACHMENT_RELEASE_MAX_IDS) {
    throw new Error(`attachment.release: 1 to ${ATTACHMENT_RELEASE_MAX_IDS} names, not ${names}`);
  }
  return {
    op: ATTACHMENT_RELEASE_OP,
    idempotency_key: input.requestId,
    payload: {
      attachment_ids: [...input.attachmentIds],
      ...(fileIds.length > 0 ? { file_ids: fileIds } : {}),
    },
  };
}

// ── The job's log ───────────────────────────────────────────────────────────

/** The parsed payload of an upload job row; a row that is not JSON is a fault, said. */
function jobPayloadOf(job: OutboxRow): Record<string, unknown> {
  const parsed = JSON.parse(job.payload) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`attachmentClaim: upload job ${job.outbox_id} carries no payload object`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * The claims an upload job logged as sent and that no release has named yet. A log
 * that is not a list of `{ claim_id, file_id }` is a fault, thrown: a release built from
 * a part of it would leave the rest claimed with nothing saying so.
 */
export function claimsSentOf(payload: Record<string, unknown>): LoggedClaim[] {
  const raw = payload.claims_sent;
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error("an upload job's claims_sent is not a list");
  return raw.map(entry => {
    const e = entry as Partial<LoggedClaim> | null;
    if (!e || typeof e.claim_id !== "string" || !e.claim_id || typeof e.file_id !== "string") {
      throw new Error("an upload job's claims_sent names an unreadable claim");
    }
    return { claim_id: e.claim_id, file_id: e.file_id };
  });
}

/** Whether an upload job was told to end itself (`markCancelled`). */
export function isCancelledJob(job: OutboxRow): boolean {
  return jobPayloadOf(job).cancelled === true;
}

/**
 * Queue the release of every claim `job` logged and no release has named yet, with
 * no parent (nothing else has to land first: the claims were answered before the
 * job could log them as anything to release), and empty the log in the same
 * transaction, so whoever ends the message next finds nothing left to name. Named by
 * claim id: `attachment-release` matches a claim by its id or its file id, and a
 * thumbnail's claim id is in the log. Returns the claims released.
 */
export async function releaseLoggedClaims(
  job: OutboxRow,
  tx: Tx,
  outbox: Pick<OutboxRepository, "enqueue" | "updatePayload">,
): Promise<LoggedClaim[]> {
  const payload = jobPayloadOf(job);
  const claims = claimsSentOf(payload);
  if (claims.length === 0) return [];
  for (let i = 0; i < claims.length; i += ATTACHMENT_RELEASE_MAX_IDS) {
    await outbox.enqueue(
      tx,
      attachmentReleaseOp({
        attachmentIds: claims.slice(i, i + ATTACHMENT_RELEASE_MAX_IDS).map(c => c.claim_id),
        requestId: generateUUID(),
      }),
    );
  }
  await outbox.updatePayload(job.outbox_id, { ...payload, claims_sent: [] }, tx);
  logger.info("attachmentClaim.released_unsent", {
    outbox_id: job.outbox_id,
    claims: claims.length,
  });
  return claims;
}

// ── One rule for a file message that ends unsent ───────────────────────────

export type UnsentFilesOutbox = Pick<
  OutboxRepository,
  "findByIdIn" | "findByOpAndKeyIn" | "enqueue" | "updatePayload" | "discardTree" | "markCancelled"
>;

/**
 * What became of the message's upload job:
 *  - `none`: it has none (no file, or a row of an older build), nothing to release;
 *  - `removed`: it never ran (`last_attempt_at IS NULL`), so it claimed nothing; it is
 *    removed with everything hanging off it, and the caller removes its sealed files
 *    after the commit;
 *  - `cancelled`: it ran — not settled (waiting after a try, in flight, parked), or
 *    settled (SYNCED) with its send taken back before it was planned or sealed
 *    (reached by `messageId`: no copy of the message exists anywhere, and nothing will
 *    ever name its files): it created stored files and may have
 *    claimed them, and a claim of it may be in the air. It is told to end itself and
 *    made due now (a settled job is put back to PENDING); its own next run deletes every
 *    stored file it created (its `sessions`: nothing else ever would — a public group's
 *    file is registered only by the send that is gone, and a file nobody claimed or
 *    registered is kept until deleted), releases exactly what it logged, removes its
 *    sealed files and itself (`runQueuedUpload`). A delete that fails keeps the job and
 *    is tried again. No release can overtake a claim, because the only sender of claims
 *    is the job that sends the release after them. A kill in between is healed by the
 *    boot's revive;
 *  - `released`: it was refused for good (its refusal deleted what it stored,
 *    `runQueuedUpload`), or it settled and its send, planned, is being closed (reached by
 *    `send`: copies may have reached this account's own devices, and the stored files stay
 *    theirs). What it logged is released now, with no parent.
 */
export type UnsentFilesOutcome =
  | { job: "none" }
  | { job: "removed"; sealedFiles: string[] }
  | { job: "cancelled" }
  | { job: "released"; claims: LoggedClaim[] };

/**
 * A file message ends unsent: release what its upload job may have claimed, in the
 * caller's transaction. The caller states that the message ends unsent;
 * this decides only what that costs, by the job's state (`UnsentFilesOutcome`).
 *
 * The job is found by the message (`messageId`: a take-back, a conversation's
 * removal) or as the parent of the send being closed (`send`: a send refused for
 * good, or closed with its job). A send whose parent is not an upload job releases
 * nothing: a private group's message re-addressed to a late member (`readdressOwed`)
 * or a row revived for a door (`reviveSynced` cleared its link) went to others
 * already, and its files are theirs too.
 */
export async function releaseUnsentFilesOf(
  input: { messageId: string } | { send: OutboxRow },
  tx: Tx,
  outbox: UnsentFilesOutbox,
): Promise<UnsentFilesOutcome> {
  const job =
    "send" in input
      ? input.send.parent_outbox_id
        ? await outbox.findByIdIn(input.send.parent_outbox_id, tx)
        : null
      : await outbox.findByOpAndKeyIn(QUEUED_UPLOAD_OP, input.messageId, tx);
  if (!job || job.op !== QUEUED_UPLOAD_OP) return { job: "none" };
  const refused = job.status === "FAILED" && job.terminal === 1;
  if (refused || (job.status === "SYNCED" && "send" in input)) {
    return { job: "released", claims: await releaseLoggedClaims(job, tx, outbox) };
  }
  // A settled job ran, whatever its row says of its attempts: it created what it stored.
  if (job.last_attempt_at === null && job.status !== "SYNCED") {
    const files = (jobPayloadOf(job).files ?? []) as Array<{ attachment_id?: unknown }>;
    await outbox.discardTree(job.outbox_id, tx);
    return {
      job: "removed",
      sealedFiles: files.flatMap(f =>
        typeof f.attachment_id === "string" ? [f.attachment_id] : [],
      ),
    };
  }
  // A settled job whose send never left, too: MUTATION: its claims released
  // here and the job left SYNCED — a public group's stored file (never claimed, registered only
  // by the send that is gone) is kept until deleted, and nothing ever names it again.
  const changed = await outbox.markCancelled(
    job.outbox_id,
    { ...jobPayloadOf(job), cancelled: true },
    tx,
  );
  if (changed !== 1) {
    throw new Error(`attachmentClaim: upload job ${job.outbox_id} could not be told to end`);
  }
  logger.info("attachmentClaim.job_cancelled", { outbox_id: job.outbox_id, status: job.status });
  return { job: "cancelled" };
}

/**
 * A conversation's queued rows are about to be removed (its deletion, a phantom
 * group's rollback, its erase): every file message of it still on its way ends
 * unsent, and its job's claims are released by the one rule. A job whose message's
 * send has started its deposits is left alone — copies of it may have gone, and
 * their readers' files with them — as is one whose send has landed. Only jobs queued
 * at or before `queuedBy` when the removal is bounded by time (the erase's).
 * Call it BEFORE the removal, in its transaction; the removal keeps a cancelled job
 * (`CANCELLED_UPLOAD_JOB`), which then ends itself.
 */
export async function releaseUnsentFilesOfConversation(
  conversationId: string,
  tx: Tx,
  outbox: UnsentFilesOutbox,
  queuedBy?: string,
): Promise<UnsentFilesOutcome[]> {
  const jobs = await tx.getAll<{ idempotency_key: string; status: string }>(
    `SELECT idempotency_key, status FROM outbox
      WHERE op = ? AND conversation_id = ? AND (? IS NULL OR enqueued_at <= ?)`,
    [QUEUED_UPLOAD_OP, conversationId, queuedBy ?? null, queuedBy ?? null],
  );
  const outcomes: UnsentFilesOutcome[] = [];
  for (const job of jobs) {
    if (job.status === "SYNCED") {
      // Settled: its send carries the files. Unsent only while that send is unplanned (a DM's,
      // a private group's) or unsealed (a public group's `message.create`).
      const dmSend =
        (await outbox.findByOpAndKeyIn(DM_SEND_OP, job.idempotency_key, tx)) ??
        (await outbox.findByOpAndKeyIn(GRP_SEND_OP, job.idempotency_key, tx));
      const create = dmSend
        ? null
        : await outbox.findByOpAndKeyIn(QUEUED_SEND_OP, job.idempotency_key, tx);
      const unsent = dmSend ? isUnplannedDmJob(dmSend) : create ? isUnsealedJob(create) : false;
      if (!unsent) continue;
    }
    outcomes.push(await releaseUnsentFilesOf({ messageId: job.idempotency_key }, tx, outbox));
  }
  return outcomes;
}
