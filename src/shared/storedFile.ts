/**
 * An attachment's file is a STORED FILE on the storage network, named by the
 * file id the gateway issued when the upload was created (server migration 0309): 16 random bytes in lower-case
 * hex (Orama `newFileID`), never a content id. It is what the rows carry
 * (`message_attachments.encrypted_file_url` / `thumbnail_url`), bare; what the
 * descriptors, the claim, the registration and the release name; and what the
 * relayed download reads (`/v1/storage/relayed/files/<id>`).
 *
 * A row whose file is anything else was sent by an older build as a content id
 * (`ipfs://Qm…`): nothing downloads, claims or releases one any more. It is a
 * fact of its own, `NotAStoredFileError`, drawn as a file from an older version
 * and never asked for again.
 */

const STORED_FILE_ID = /^[0-9a-f]{32}$/;

/** Whether `value` is a stored file's id, exactly as the gateway issues it. */
export function isStoredFileId(value: unknown): value is string {
  return typeof value === "string" && STORED_FILE_ID.test(value);
}

/** A row or descriptor names no stored file: a content id of an older build, or nothing usable. */
export class NotAStoredFileError extends Error {
  readonly code = "NOT_A_STORED_FILE";
  constructor(readonly attachmentId: string | null) {
    super(
      `attachment ${attachmentId ?? "(unnamed)"} names no stored file: it was sent by an older version`,
    );
    this.name = "NotAStoredFileError";
  }
}

/** The stored file id `ref` is, or `NotAStoredFileError`. */
export function storedFileIdOf(
  ref: string | null | undefined,
  attachmentId: string | null = null,
): string {
  if (!isStoredFileId(ref)) throw new NotAStoredFileError(attachmentId);
  return ref;
}
