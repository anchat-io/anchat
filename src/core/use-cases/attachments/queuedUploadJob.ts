/**
 * An attachment is sealed at the tap and UPLOADED BY THE OUTBOX:
 * the JOB — its payload, the errors it speaks in, what is final and what is
 * not, and the descriptors it fills in. The executor is `runQueuedUpload`; the
 * take-back is `takeBackQueuedUpload`.
 *
 * WHY. The tap used to compress, encrypt and upload to storage over HTTP, and
 * only then write the message and its outbox job. Offline, the upload failed in
 * the tap's own call: "Couldn't send attachment — Network request failed", and
 * nothing was queued. Text was already durable; an image or a file
 * was not. The outbox is where a write survives the network, so the network work
 * moves to it, exactly as the seal did.
 *
 * THE SHAPE.
 *   1. The tap seals each file on this phone (AttachmentManager.sealForUpload):
 *      ciphertext in the account's `outgoing/` directory (documents, not cache),
 *      named from the attachment id, and the sender's own copy that draws the
 *      bubble. No network.
 *   2. In ONE local transaction it writes the message row (PENDING), its
 *      attachment rows (PENDING, pointing at the local copy, no content id yet)
 *      and two outbox jobs: `attachment.upload`, and the message's
 *      `message.create` as ITS CHILD (parent link, as an edit or a pin is the
 *      create's). The create cannot be sent before the upload has landed.
 *   3. The flusher runs the upload when it can. Offline, it does not try and
 *      spends no attempt; the reconnect releases it. Each sealed file goes up as
 *      a STORED FILE in parts (`storedFileUpload.ts`). When the files
 *      are stored, ONE transaction writes their file ids into the attachment rows, into
 *      the descriptors of the still-unsent `message.create` and of the message
 *      row, enqueues each attachment's `attachment.upload-meta` behind the
 *      create, and settles the upload job. Only then can the create go, carrying
 *      the file ids where the content ids used to be. A DM's or a private group's job
 *      (its message sent by a `dm.send` / `grp.send`) first CLAIMS every stored
 *      object as its uploader, logging the claims in its own payload before
 *      sending them (`attachmentClaim.ts`): the message that reveals a
 *      file id never leaves before its claim.
 *
 * WHAT IS IN THE JOB. The attachment ids, names and types, and the stored-file
 * sessions the upload began (`sessions`: file ids and sizes): never a key, never
 * a path. This database is encrypted at rest and a file key still
 * does not sit in its rows in the clear: it lives in the
 * message body sealed under this device's key and in the attachment row sealed
 * the same way. The sealed files are found by `outgoingFilePathFor(account, id)`,
 * the same function the writer and the erase use, for the account that OWNS the
 * job.
 *
 * WHY A RESTART IS SAFE. A stored file's session is kept in the job before its
 * first part is sent, so an upload repeated after a kill, a lost answer or a retry
 * asks the gateway which parts it holds and sends the others, into the same file. Which attachments are stored is read from the rows (the file id is
 * on the row once the file is up and completed), so a retry skips them. The
 * completion is one transaction; before it commits nothing the create carries has
 * changed.
 *
 * FINAL AND TRANSIENT ARE TOLD APART HERE, as the queued send does for the seal:
 * `refusalOfUpload` is the only place that says an error is a final answer.
 * Everything else — a dropped connection, a gateway that could not take the
 * call, a node that lacks the route — is retried, and the message stays PENDING.
 */

import type { OutboxOpInput } from "@/infrastructure/sync/types";
import { OutgoingFileLostError } from "@/shared/attachmentErrors";
import { isStoredFileId, NotAStoredFileError, storedFileIdOf } from "@/shared/storedFile";
import {
  StoredFileMismatchError,
  type StoredFileSession,
} from "@/data/attachments/storedFileUpload";
import { fileTooLargeReason, SEND_REFUSED, type SendFailureReason } from "@/shared/sendFailure";

/** The server's reason for a file over its tier's cap (oramahost `UploadFileTooLarge`). */
export const FILE_TOO_LARGE = "file_too_large";

/** The outbox op that uploads a message's sealed attachments. */
export const QUEUED_UPLOAD_OP = "attachment.upload";

/** One attachment of a queued upload: what is needed to find and name its sealed files. */
export interface QueuedUploadFile {
  attachment_id: string;
  /** The name the storage is given; the user's file name or the kind's default. */
  file_name: string;
  mime_type: string;
  /** A sealed thumbnail was written beside the file (a video's). */
  thumbnail: boolean;
}

/** The payload of an `attachment.upload` job. Keyed by its message. */
export interface QueuedUploadPayload {
  message_id: string;
  conversation_id: string;
  files: QueuedUploadFile[];
  /**
   * The job's log of the claims it sent and that no release has named yet: written
   * before its first `attachment.claim` call, narrowed to those answered yes when one is refused
   * for good, emptied when a release names them (`attachmentClaim.releaseLoggedClaims`). A DM's
   * or a private group's job only; ids and content ids, never a key.
   */
  claims_sent?: Array<{ claim_id: string; file_id: string }>;
  /**
   * The stored-file uploads this job began, by attachment id and role: kept before the
   * first part of each is sent, read by the next run to go on from the parts the gateway holds.
   * Ids and sizes, never a key or a path.
   */
  sessions?: Record<string, Partial<Record<"file" | "thumbnail", StoredFileSession>>>;
  /**
   * The part the gateway answered busy (409 PART_IN_PROGRESS), and when it first did, unix ms
   * (`runQueuedUpload`): the job waits for it at most `PART_BUSY_BOUND_MS` from then, across
   * restarts. Cleared by any other outcome of the upload. Ids and a time, never a key.
   */
  part_busy?: PartBusyMark;
  /**
   * Its message ended unsent while the job may have spoken to the server (`releaseUnsentFilesOf`):
   * the job's next run deletes the stored files it created (`sessions`), releases what it
   * logged, removes its sealed files and itself.
   */
  cancelled?: true;
}

/**
 * A queued upload's row that cannot be read: not a payload this build writes, or
 * naming attachments the message does not have. FINAL — the same bytes read the
 * same way — and `refusalOfUpload` says so.
 */
export class UploadUnreadableError extends Error {
  constructor(why: string) {
    super(why);
    this.name = "UploadUnreadableError";
  }
}

/**
 * The server refused an attachment's reservation for good (`attachment.reserve`): the file is over its tier's cap, the quota is full, or the id is
 * another's. Nothing was uploaded. FINAL — the message fails at its own job, its
 * create is never sent — and `refusalOfUpload` says so, with the cap.
 */
export class ReservationRefusedError extends Error {
  constructor(
    readonly code: string,
    readonly reason: string | null,
    readonly limitBytes: number | null,
  ) {
    super(`the server refused the upload's reservation: ${code}${reason ? ` (${reason})` : ""}`);
    this.name = "ReservationRefusedError";
  }
}

/**
 * A claim of one of the message's stored files answered no, with the code and reason it came
 * with. Final only when `refusalOfUpload` says so — the answer names the FILE, its
 * reservation or the request (`FINAL_CLAIM_REASONS`, `VALIDATION_FAILED`): the content id is
 * another account's (`file_taken`), the reservation is gone (`reservation_expired`), the stored
 * object is not what was reserved. The message's send never left — it waits for the job, which
 * never completes — so no message names a file nobody holds: the message fails with
 * `attachment-not-claimed` (UPL-013), and the claims that had landed are released with it
 * (`failQueuedUpload`). Any other answer (the session, the device, a budget, the node) is not
 * this error: the claim step throws it as it came and the outbox's one rule judges it.
 */
export class ClaimRefusedError extends Error {
  constructor(
    readonly code: string,
    readonly reason: string | null,
  ) {
    super(`the server refused a file's claim: ${code}${reason ? ` (${reason})` : ""}`);
    this.name = "ClaimRefusedError";
  }
}

/**
 * Stored files this job created could not all be deleted for a message that ends unsent: its take-back, its removal, or a final refusal of its upload.
 * NEVER FINAL — `refusalOfUpload` answers null — so the outbox retries the job with its backoff
 * (parked after its attempts, sent again at boot), and a job that ends unsent goes only once
 * every file it created is gone. `cause` is what the delete was answered.
 */
export class StoredFilesNotDeletedError extends Error {
  readonly code = "STORED_FILES_NOT_DELETED";
  constructor(
    readonly fileIds: readonly string[],
    readonly cause: unknown,
  ) {
    super(
      `the stored files of an unsent message could not be deleted (${fileIds.length}): ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
    this.name = "StoredFilesNotDeletedError";
  }
}

/**
 * The upload cannot start because the connection is not there: nothing of the
 * attempt left the device (the never-sent rule). The flusher defers the
 * job without spending an attempt; the reconnect releases it.
 */
export class UploadWaitingForConnection extends Error {
  constructor() {
    super("the connection is down; the upload waits for it");
    this.name = "UploadWaitingForConnection";
  }
}

/**
 * The session now signed in is not the account that owns the job — an account
 * switch is under way. The upload would go out under the other account's token,
 * so nothing is attempted: the job waits (no attempt spent, nothing failed) for
 * its own account's session, and is sent by that account's stack.
 */
export class UploadWaitingForSession extends Error {
  constructor() {
    super("the signed-in session is not the account that owns this upload");
    this.name = "UploadWaitingForSession";
  }
}

/** Which part of which stored file was answered busy, and when it first was (unix ms). */
export interface PartBusyMark {
  file_id: string;
  part: number;
  since: number;
}

/**
 * How long a job waits out a part the gateway holds for another request: Orama's own takeover
 * window (`partTakeover`, 10 minutes, core/pkg/gateway/handlers/storage/files_store.go), counted
 * from the first busy answer for that part. Past it the part is not held by a dead request but
 * by something else, and the answer falls through to the ordinary failure path.
 */
export const PART_BUSY_BOUND_MS = 10 * 60_000;
/** How often a busy part is asked again while it waits: one short request each time. */
export const PART_BUSY_RECHECK_MS = 15_000;
/** The wait's reason on the row (the gateway's code). */
export const PART_BUSY_REASON = "PART_IN_PROGRESS";

/**
 * A part the gateway is still receiving from a request that is gone (a PUT cut by a lost
 * connection), inside `PART_BUSY_BOUND_MS` of its first busy answer: a WAIT, never a failed
 * attempt (each busy answer spent an attempt and the job backed off for 30
 * minutes after the part was free). The flusher defers the job `PART_BUSY_RECHECK_MS`.
 */
export class UploadPartBusy extends Error {
  constructor(
    readonly part: number,
    readonly waitedMs: number,
  ) {
    super(`part ${part} is held by another request; the upload waits for it`);
    this.name = "UploadPartBusy";
  }
}

/** The job's busy-part mark, checked, or null when it has none. */
export function partBusyOf(job: QueuedUploadPayload): PartBusyMark | null {
  const mark = job.part_busy;
  if (mark === undefined) return null;
  if (
    !mark ||
    !isStoredFileId(mark.file_id) ||
    !Number.isSafeInteger(mark.part) ||
    mark.part < 0 ||
    !Number.isSafeInteger(mark.since) ||
    mark.since <= 0
  ) {
    // MUTATION: an unreadable mark read as none — the bound restarts at every run.
    throw new UploadUnreadableError("the upload's busy-part mark is unreadable");
  }
  return mark;
}

export function queuedUploadOp(payload: QueuedUploadPayload): OutboxOpInput {
  return {
    op: QUEUED_UPLOAD_OP,
    // One job per message: the take-back finds it by the message id.
    idempotency_key: payload.message_id,
    conversation_id: payload.conversation_id,
    payload: { ...payload },
  };
}

/** The payload of an `attachment.upload` row, checked. */
export function readQueuedUpload(raw: string): QueuedUploadPayload {
  let parsed: Partial<QueuedUploadPayload> | null;
  try {
    parsed = JSON.parse(raw) as Partial<QueuedUploadPayload> | null;
  } catch {
    throw new UploadUnreadableError("a queued upload row is not JSON");
  }
  if (
    !parsed ||
    typeof parsed.message_id !== "string" ||
    typeof parsed.conversation_id !== "string" ||
    !Array.isArray(parsed.files) ||
    parsed.files.length === 0
  ) {
    throw new UploadUnreadableError("a queued upload row carries an unreadable payload");
  }
  for (const f of parsed.files as Array<Partial<QueuedUploadFile>>) {
    if (
      typeof f?.attachment_id !== "string" ||
      !f.attachment_id ||
      typeof f.file_name !== "string" ||
      typeof f.mime_type !== "string" ||
      typeof f.thumbnail !== "boolean"
    ) {
      throw new UploadUnreadableError("a queued upload row names an unreadable attachment");
    }
  }
  return parsed as QueuedUploadPayload;
}

/**
 * The stored-file sessions the job began for one attachment, checked: a session
 * the job holds that is not ids and sizes of a stored file is a row this build
 * cannot go on with — final (`UploadUnreadableError`), never sent as it is.
 */
export function sessionsOf(
  job: QueuedUploadPayload,
  attachmentId: string,
): Partial<Record<"file" | "thumbnail", StoredFileSession>> {
  const raw = job.sessions?.[attachmentId];
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object") {
    throw new UploadUnreadableError(`the upload sessions of ${attachmentId} are unreadable`);
  }
  const out: Partial<Record<"file" | "thumbnail", StoredFileSession>> = {};
  for (const role of ["file", "thumbnail"] as const) {
    const s = raw[role];
    if (s === undefined) continue;
    if (
      !s ||
      !isStoredFileId(s.file_id) ||
      !Number.isSafeInteger(s.part_size) ||
      s.part_size <= 0 ||
      !Number.isSafeInteger(s.size) ||
      s.size <= 0
    ) {
      // MUTATION: a session of another shape resumed — a URL built from what the row holds.
      throw new UploadUnreadableError(
        `the ${role} upload session of ${attachmentId} is unreadable`,
      );
    }
    out[role] = { file_id: s.file_id, part_size: s.part_size, size: s.size };
  }
  return out;
}

/** The job's payload with `session` kept for `attachmentId`'s `role`. */
export function withSession(
  payload: Record<string, unknown>,
  attachmentId: string,
  role: "file" | "thumbnail",
  session: StoredFileSession,
): Record<string, unknown> {
  const sessions = (payload.sessions ?? {}) as NonNullable<QueuedUploadPayload["sessions"]>;
  return {
    ...payload,
    sessions: {
      ...sessions,
      [attachmentId]: { ...(sessions[attachmentId] ?? {}), [role]: session },
    },
  };
}

/**
 * Every stored file the job created (`sessions`, file and thumbnail), whatever became of it:
 * what a message that ends unsent deletes. Read from the job's own log, never from the rows (a
 * file created and not yet completed is on no row). A session that is unreadable is said, not
 * skipped (`UploadUnreadableError`): a file left out would stay stored for good.
 */
export function createdFileIdsOf(job: QueuedUploadPayload): string[] {
  const ids: string[] = [];
  for (const attachmentId of Object.keys(job.sessions ?? {})) {
    const sessions = sessionsOf(job, attachmentId);
    for (const role of ["file", "thumbnail"] as const) {
      const id = sessions[role]?.file_id;
      if (id && !ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}

// ── Final versus transient ──────────────────────────────────────────────────

/**
 * The reasons a claim (`attachment-claim`, its stored-file measurement `oh.AckStoredFile`) is
 * refused for the FILE or its reservation, each final on the server's side: nothing a retry
 * does changes a reservation that is gone or expired, a file id another account holds, or a
 * stored file of another size. Every other refusal a claim can meet — a device not admitted or
 * not registered, an unbound session, this build refused, a budget, `stored_object_not_visible`,
 * `stored_file_incomplete`, a host failure — names the session, the device or the node, and is
 * waited out or retried.
 */
const FINAL_CLAIM_REASONS: ReadonlySet<string> = new Set([
  "reservation_missing",
  "reservation_expired",
  "file_taken",
  "size_differs_from_reservation",
  "file_not_stored",
  "stored_size_differs",
  "stored_too_large",
]);

/**
 * Whether a claim's answer is final: refused for good (`retryable: false`) AND naming the file,
 * its reservation, or the request itself (`VALIDATION_FAILED`: a field the server could not
 * take — the same request is refused the same way every time).
 */
function isFinalClaimRefusal(err: ClaimRefusedError): boolean {
  if (err.code === "VALIDATION_FAILED") return true;
  return err.reason !== null && FINAL_CLAIM_REASONS.has(err.reason);
}

/**
 * The answers of the storage that name THE REQUEST as the fault, whatever node
 * answered: bad request, too large, unprocessable. A 404 (a node that lacks the
 * storage route, the open platform issues), a 403 for a scope or a configuration, a 401,
 * a 408, a 425 or a 429 name the connection, the session or the node — the next
 * attempt may find them changed, so they are retried (bounded as usual:
 * MAX_ATTEMPTS parks the job until the next boot) and never delete a file that
 * cannot be made again.
 */
const FINAL_STATUSES: ReadonlySet<number> = new Set([400, 413, 422]);

/**
 * A 403 is final only when it says WHY, with a code that is the account's and not
 * the node's: the quota. A 403 without a known code is a scope or a config.
 */
const FINAL_FORBIDDEN_CODES: ReadonlySet<string> = new Set(["TIER_GATE"]);

function httpStatusOf(err: unknown): number | null {
  const status = (err as { httpStatus?: unknown } | null)?.httpStatus;
  return typeof status === "number" ? status : null;
}

function codeOf(err: unknown): string | null {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && code ? code : null;
}

/**
 * The cap a TIER_GATE `file_too_large` refusal names (`details.limit_bytes`), or null when the error is not that refusal.
 */
function fileTooLargeLimit(err: unknown): number | null {
  if (codeOf(err) !== "TIER_GATE") return null;
  const details = (err as { details?: { reason?: unknown; limit_bytes?: unknown } } | null)
    ?.details;
  if (details?.reason !== FILE_TOO_LARGE) return null;
  const limit = Number(details.limit_bytes);
  return Number.isSafeInteger(limit) && limit > 0 ? limit : null;
}

/**
 * ONE PLACE decides final versus transient for an upload: the final
 * answer an error is, or null when it is not one. Final: the sealed file is not
 * on this phone, the job cannot be read, or the storage answered the request
 * itself (`FINAL_STATUSES`, a 403 `TIER_GATE`), or the file is over its tier's cap
 * (a `TIER_GATE` whose reason is `file_too_large`, whatever its status: the
 * reason is `file-too-large:<cap>`) — the message is then FAILED with that
 * answer's own code. Not final, and retried: everything else.
 */
export function refusalOfUpload(err: unknown): SendFailureReason | null {
  if (err instanceof OutgoingFileLostError) return SEND_REFUSED.attachmentFileLost;
  if (err instanceof UploadUnreadableError) return SEND_REFUSED.sealUnreadable;
  // A saved stored-file session that is not this file's, or a gateway answer no stored file
  // has: the same job reads the same way every time.
  // MUTATION: retried — a job that can never complete spends its attempts and is parked at
  // every boot.
  if (err instanceof StoredFileMismatchError) return `rejected:${err.code}`;
  // A job of an older build whose rows name a content id: nothing claims, mints for
  // or registers one any more, so the same job is refused the same way every time.
  // MUTATION: left to the status rule (it has none) — the job is retried, parked, and sent again
  // at every boot.
  if (err instanceof NotAStoredFileError) return `rejected:${err.code}`;
  // Its message ends unsent and a file it created is still stored: retried until it is gone.
  // MUTATION: read as final — the job fails with the file still stored, and nothing deletes it.
  if (err instanceof StoredFilesNotDeletedError) return null;
  // A claim refused for good: the files are stored, the message never left. Only a
  // refusal of the file, its reservation or the request.
  if (err instanceof ClaimRefusedError) {
    return isFinalClaimRefusal(err) ? SEND_REFUSED.attachmentNotClaimed : null;
  }
  // The reservation refused before any byte went up: the cap, named
  // with its limit; the quota; any other final answer by its code.
  if (err instanceof ReservationRefusedError) {
    if (err.reason === FILE_TOO_LARGE && err.limitBytes !== null) {
      return fileTooLargeReason(err.limitBytes);
    }
    return `rejected:${err.code}`;
  }
  // A file over its tier's cap: final, whatever status carried it,
  // and the cap is kept with the reason so the words can name it.
  const tooLarge = fileTooLargeLimit(err);
  if (tooLarge !== null) return fileTooLargeReason(tooLarge);
  const status = httpStatusOf(err);
  const code = codeOf(err);
  if (status === null) return null;
  const final =
    FINAL_STATUSES.has(status) ||
    (status === 403 && code !== null && FINAL_FORBIDDEN_CODES.has(code));
  return final ? `rejected:${code ?? `HTTP_${status}`}` : null;
}

/**
 * The SDK's own words for "no answer came": the request did not complete. An RPC
 * (the claim) says it as TIMEOUT too, or INTERRUPTED when its deadline passed while
 * the app was suspended.
 */
export function isTransportDown(err: unknown): boolean {
  const code = codeOf(err);
  return code === "NETWORK_ERROR" || code === "TIMEOUT" || code === "INTERRUPTED";
}

// ── The descriptors the server and the recipients are sent ──────────────────

/**
 * The fields of an attachment descriptor that stay on this device: the path of
 * the sender's own copy, the build-time flags of the tap, its upload state, the
 * file keys and the fetch caps, which go into the message body sealed,
 * never into the column the server reads.
 */
const LOCAL_ONLY_FIELDS = [
  "local_uri",
  "has_thumbnail",
  "upload_status",
  "upload_progress",
  "encryption_key",
  "thumbnail_encryption_key",
  "key_version",
  "fetch_caps",
] as const;

/**
 * The descriptor as the recipients get it: nothing that is this device's own,
 * and nothing that is the message's content. It travels in the plaintext
 * metadata the server stores, so the file's name (`file_name`,
 * `metadata.filename`) is not in it: the name rides inside the sealed body,
 * with the file's key.
 */
export function wireDescriptorOf(raw: Record<string, unknown>): Record<string, unknown> {
  const wire = { ...raw };
  for (const field of LOCAL_ONLY_FIELDS) delete wire[field];
  delete wire.file_name;
  if (wire.metadata && typeof wire.metadata === "object") {
    const display = { ...(wire.metadata as Record<string, unknown>) };
    delete display.filename;
    wire.metadata = display;
  }
  return wire;
}

/** What the upload step learned: the stored files of one attachment. */
export interface StoredFiles {
  attachmentId: string;
  fileId: string;
  thumbnailFileId: string | null;
}

/**
 * The `message.create` payload with the stored files' ids in the descriptors of
 * its metadata (`encrypted_file_url`, `thumbnail_url`), and that metadata on its
 * own. Bare file ids, as the server holds them (migration 0309). A descriptor the upload did not name is
 * left as it is; one named that the metadata does not hold is a fault (the job
 * and the message disagree), said, not skipped.
 */
export function withStoredFiles(
  payload: Record<string, unknown>,
  stored: readonly StoredFiles[],
): { payload: Record<string, unknown>; metadata: string } {
  const text = payload.metadata;
  if (typeof text !== "string") {
    throw new UploadUnreadableError("a queued message carries no metadata to put the files in");
  }
  const meta = JSON.parse(text) as { attachments?: Array<Record<string, unknown>> };
  const descriptors = meta.attachments;
  if (!Array.isArray(descriptors)) {
    throw new UploadUnreadableError("a queued message names no attachments");
  }
  for (const s of stored) {
    const descriptor = descriptors.find(d => d.attachment_id === s.attachmentId);
    if (!descriptor) {
      throw new UploadUnreadableError(`attachment ${s.attachmentId} is not in its message`);
    }
    descriptor.encrypted_file_url = storedFileIdOf(s.fileId, s.attachmentId);
    if (s.thumbnailFileId) {
      descriptor.thumbnail_url = storedFileIdOf(s.thumbnailFileId, s.attachmentId);
    }
  }
  const metadata = JSON.stringify(meta);
  return { payload: { ...payload, metadata }, metadata };
}
