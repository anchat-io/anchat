/**
 * A sealed attachment uploaded as a STORED FILE, in parts, resumable (`/v1/storage/files`).
 *
 * WHY. The upload used to be one request carrying the whole sealed object, and
 * the namespace gateway cuts every request at 5 minutes: a file whose upload
 * needed longer than that on the user's link could never be sent (a 390 MB file
 * on a Seeker), and every retry began again from byte 0.
 *
 * THE SHAPE. The sealed file (ANCHFILE v2, written by the core to the account's
 * `outgoing/` directory, nothing around it) is created as a stored file of its
 * exact size (`POST /v1/storage/files`), sent as parts of `PART_BYTES` (`PUT
 * …/parts/{n}`, each a short request, idempotent on the gateway) and completed
 * (`POST …/complete`). The gateway names it by a FILE ID, which is what the
 * claim, the registration, the caps and the download name from then on.
 *
 * RESUMABLE, AFTER A KILL TOO. The session (the file id, the part size, the
 * size) is handed to `onSession` BEFORE the first part is sent, and the outbox
 * job keeps it in its payload (`runQueuedUpload`). The next run — a retry, a
 * restart, the app killed mid-upload — asks the gateway which parts it holds
 * (`GET …/{id}`, `received`) and sends only the others. A session the gateway
 * no longer has (404, 410: deleted, or lapsed after 24 hours with no part) is
 * started again, once per run; one that is not the one this file was begun with
 * (another size or part size) is a fault, refused by name.
 *
 * What a session holds is ids and sizes only: never a key, never a path.
 */

import { isStoredFileId } from "@/shared/storedFile";
import { logger } from "@/infrastructure/logger";

/** Bytes per part: Orama's largest (`MaxPartSize`), so a 500 MB file is 60 short requests. */
export const PART_BYTES = 8 * 1024 * 1024;

/** An upload begun: what a later run needs to go on with it. */
export interface StoredFileSession {
  file_id: string;
  part_size: number;
  /** The sealed file's size, as the stored file was created for. */
  size: number;
}

/** The gateway's state of a stored file, as `GET /v1/storage/files/{id}` answers it. */
export interface StoredFileStatus {
  state: string;
  size: number;
  part_size: number;
  received: number[];
}

/** What the upload asks of the gateway and of the disk; `storageTransfer` is the real one. */
export interface StoredFileTransport {
  /** `POST /v1/storage/files`: a new stored file of `size` bytes in parts of `partSize`. */
  create(size: number, partSize: number): Promise<{ id: string }>;
  /** `GET /v1/storage/files/{id}`: its state, or null when the gateway no longer has it (404, 410). */
  status(id: string): Promise<StoredFileStatus | null>;
  /**
   * `PUT …/parts/{index}`: bytes [from, from + length) of the sealed file. Throws
   * `SessionGoneError` on 410, `PartBusyError` on 409 PART_IN_PROGRESS.
   */
  putPart(
    id: string,
    index: number,
    from: number,
    length: number,
    onBytes: (sent: number) => void,
  ): Promise<void>;
  /** `POST …/complete`. Throws `SessionGoneError` on 410. */
  complete(id: string): Promise<void>;
}

/** The gateway no longer has the upload session (410 UPLOAD_EXPIRED). */
export class SessionGoneError extends Error {
  readonly code = "UPLOAD_EXPIRED";
  constructor(id: string) {
    super(`the upload session of stored file ${id} is gone`);
    this.name = "SessionGoneError";
  }
}

/** The gateway's code for a part another request is still receiving (Orama `ErrPartBusy`). */
export const PART_IN_PROGRESS = "PART_IN_PROGRESS";

/**
 * A part the gateway is still receiving from another request (409 PART_IN_PROGRESS): a PUT
 * cut by a lost connection holds the part until Orama sees that request dead, at most its
 * takeover window (`partTakeover`, 10 minutes of silence). Not a failure of the upload: the
 * job waits it out (`runQueuedUpload`, the wait `UploadPartBusy`).
 */
export class PartBusyError extends Error {
  readonly code = PART_IN_PROGRESS;
  constructor(
    readonly fileId: string,
    readonly part: number,
  ) {
    super(`part ${part} of stored file ${fileId} is being received by another request`);
    this.name = "PartBusyError";
  }
}

/**
 * A saved session that is not this file's (another size or part size), or a
 * gateway answer of a shape no stored file has. A fault in what this device
 * wrote or read, FINAL: `refusalOfUpload` names it.
 */
export class StoredFileMismatchError extends Error {
  readonly code = "STORED_FILE_MISMATCH";
  constructor(detail: string) {
    super(`stored file upload: ${detail}`);
    this.name = "StoredFileMismatchError";
  }
}

/**
 * Whether the gateway's answer to `DELETE /v1/storage/files/{id}` says the file is gone, and
 * nothing else (Orama 0.4.7, `files_handler.go`): 404 with the envelope
 * `{"error": {"code": "NOT_FOUND", "message": "no such file"}}`, which the gateway gives for a
 * file the cluster registry holds no row of in the namespace, or one being deleted or past its
 * retention. The same code with "no such stored-file route" (a route this gateway lacks), or a
 * 404 with no envelope at all (a proxy, a node without the storage routes), says nothing of the
 * file: not gone. Orama has no code of its own for "no such file"; the message is the only
 * thing that tells the two NOT_FOUNDs apart (asked of Orama).
 */
export function isStoredFileGoneAnswer(status: number, body: string): boolean {
  if (status !== 404) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  const error = (parsed as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  return error?.code === "NOT_FOUND" && error.message === STORED_FILE_GONE_MESSAGE;
}

/** The gateway's words for a stored file it holds no row of (`writeFileError`, ErrFileNotFound). */
export const STORED_FILE_GONE_MESSAGE = "no such file";

/** The number of parts of a file of `size` bytes in parts of `partSize`. */
export function partCountOf(size: number, partSize: number): number {
  return Math.ceil(size / partSize);
}

/** The exact length of part `index`: the last one holds what is left. */
export function partLengthOf(index: number, size: number, partSize: number): number {
  return Math.min(partSize, size - index * partSize);
}

/** The parts not in `received`, in order. An index outside the file is no part of it. */
export function missingParts(
  size: number,
  partSize: number,
  received: readonly number[],
): number[] {
  const have = new Set(received);
  const out: number[] = [];
  for (let i = 0; i < partCountOf(size, partSize); i++) if (!have.has(i)) out.push(i);
  return out;
}

export interface UploadStoredFileInput {
  /** The sealed file's size on disk. */
  size: number;
  /** The session a run before this one began, or null. */
  resume: StoredFileSession | null;
  /** Keep the session, before any part is sent (the outbox job's payload). */
  onSession: (session: StoredFileSession) => Promise<void>;
  /** The fraction of the file the gateway holds, as parts land and as one is sent. */
  onProgress?: (fraction: number) => void;
  /**
   * Asked before every request, the parts included: throws to stop (the job's stop, connection,
   * session checks, and a take-back that told the job to end itself, which is read from the
   * database, hence async).
   */
  beforeEach: () => void | Promise<void>;
}

/**
 * Upload the sealed file as a stored file and return its file id. Resumes
 * `resume` when the gateway still has it; starts a new session otherwise, and
 * once more if the session lapses while this run sends.
 */
export async function uploadStoredFile(
  input: UploadStoredFileInput,
  t: StoredFileTransport,
): Promise<string> {
  if (!Number.isSafeInteger(input.size) || input.size <= 0) {
    throw new StoredFileMismatchError(`a sealed file of ${input.size} bytes`);
  }
  let session = input.resume;
  if (session && (session.size !== input.size || session.part_size !== PART_BYTES)) {
    // MUTATION: a session of another size resumed — its parts are another file's bytes.
    throw new StoredFileMismatchError("the saved session is not this sealed file's");
  }
  for (let attempt = 0; ; attempt++) {
    try {
      return await sendWhole(session, input, t);
    } catch (err) {
      // The gateway let the session go while this run sent (24 hours with no part, or
      // deleted): a new one, once — a second loss in one run is thrown as it came.
      if (err instanceof SessionGoneError && attempt === 0) {
        session = null;
        continue;
      }
      throw err;
    }
  }
}

async function sendWhole(
  saved: StoredFileSession | null,
  input: UploadStoredFileInput,
  t: StoredFileTransport,
): Promise<string> {
  let session = saved;
  let received: number[] = [];
  if (session) {
    await input.beforeEach();
    const status = await t.status(session.file_id);
    if (status === null) {
      session = null;
    } else {
      if (status.size !== session.size || status.part_size !== session.part_size) {
        throw new StoredFileMismatchError("the gateway's file is not the session's");
      }
      if (status.state === "complete") return session.file_id;
      received = status.received.filter(
        i =>
          Number.isSafeInteger(i) && i >= 0 && i < partCountOf(session!.size, session!.part_size),
      );
    }
  }
  if (!session) {
    await input.beforeEach();
    const created = await t.create(input.size, PART_BYTES);
    if (!isStoredFileId(created.id)) {
      throw new StoredFileMismatchError(
        "the gateway created a file with an id of an unknown shape",
      );
    }
    session = { file_id: created.id, part_size: PART_BYTES, size: input.size };
    // Kept before a byte is sent: a kill from here on resumes this file.
    // MUTATION: the session kept after the parts — a kill mid-upload starts over, and
    // leaves a session nobody completes.
    await input.onSession(session);
  }
  const { file_id: id, size, part_size: partSize } = session;
  let stored = received.reduce((sum, i) => sum + partLengthOf(i, size, partSize), 0);
  input.onProgress?.(stored / size);
  const parts = partCountOf(size, partSize);
  const toSend = missingParts(size, partSize, received);
  // Where this run starts: a resumed session says how many parts the gateway already held, so a
  // device test can tell "went on from part N" from "started over". No file id.
  logger.info("storedFile.run", {
    resumed: saved !== null && session === saved,
    parts,
    held: parts - toSend.length,
    bytes: size,
  });
  for (const index of toSend) {
    await input.beforeEach();
    const length = partLengthOf(index, size, partSize);
    await t.putPart(id, index, index * partSize, length, sent =>
      input.onProgress?.((stored + Math.min(sent, length)) / size),
    );
    stored += length;
    input.onProgress?.(stored / size);
    logger.info("storedFile.part_sent", { part: index + 1, of: parts });
  }
  await input.beforeEach();
  await t.complete(id);
  logger.info("storedFile.completed", { parts });
  return id;
}
