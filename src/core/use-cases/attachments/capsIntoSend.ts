/**
 * The fetch caps of a message's stored files, minted by the uploader and put
 * into the message's SEALED body before it is sent.
 *
 * A recipient downloads a file relayed, with one of its caps and no credential
 * (`storageTransfer.withDownloadedFile`), so the caps must reach every reader
 * with the file key: inside the seal, never in a descriptor the server stores
 * (`wireDescriptorOf` keeps them out). The body a send seals is opened from the
 * message's own copy (`self_sealed`, sealed under this device's key at the tap),
 * so the caps go INTO that copy: it is opened, its attachment entries gain their
 * caps, and it is sealed again for the queued send's payload, in the upload's
 * completion (`runQueuedUpload`). The tap could not do it: the caps name a stored
 * file, and nothing is stored before the outbox uploads it. They live as long as
 * the file (`lifetime: "file"`): nothing renews them.
 */

import type { AttachmentRow } from "@/data/repositories/AttachmentRepository";
import type { AttachmentKeyEntry } from "@/data/crypto/v2/messageBody";
import {
  FETCH_CAPS_PER_FILE,
  FETCH_CAPS_PER_THUMBNAIL,
  type FetchCaps,
} from "@/data/crypto/v2/fetchCaps";
import { storedFileIdOf } from "@/shared/storedFile";

/** The message as the own copy holds it (`DirectMessageCrypto.openOwn`). */
export interface OwnCopyBody {
  text: string;
  linkPreview?: Record<string, unknown>;
  attachmentKeys?: Record<string, AttachmentKeyEntry>;
}

export interface CapsIntoSendDeps {
  /**
   * Mint the fetch caps of the stored file `fileId` as `accountId`, the uploader
   * (`POST /v1/storage/fetch-caps {file_id, lifetime: "file"}` under its
   * session). Throws the storage's answer, as an upload does.
   */
  mintCaps: (input: { accountId: string; fileId: string; count: number }) => Promise<{
    caps: string[];
  }>;
  /** Open the message's own copy (`directCrypto.openOwn`). */
  openOwnCopy: (sealed: string) => Promise<OwnCopyBody>;
  /** Seal it again under this device's key (`directCrypto.sealForSelf`). */
  sealOwnCopy: (body: OwnCopyBody) => Promise<string>;
}

/**
 * The caps of each stored attachment, minted one object at a time (the file,
 * then its thumbnail). `beforeEach` is asked before every mint: the job's own
 * stop, connection and session checks, as for an upload.
 */
export async function mintCapsOf(
  rows: readonly Pick<AttachmentRow, "attachment_id" | "encrypted_file_url" | "thumbnail_url">[],
  accountId: string,
  deps: Pick<CapsIntoSendDeps, "mintCaps">,
  beforeEach: () => void,
): Promise<Map<string, FetchCaps>> {
  const out = new Map<string, FetchCaps>();
  for (const r of rows) {
    beforeEach();
    const file = await deps.mintCaps({
      accountId,
      fileId: storedFileIdOf(r.encrypted_file_url, r.attachment_id),
      count: FETCH_CAPS_PER_FILE,
    });
    let thumb: { caps: string[] } | null = null;
    if (r.thumbnail_url) {
      beforeEach();
      thumb = await deps.mintCaps({
        accountId,
        fileId: storedFileIdOf(r.thumbnail_url, r.attachment_id),
        count: FETCH_CAPS_PER_THUMBNAIL,
      });
    }
    out.set(r.attachment_id, {
      caps: file.caps,
      ...(thumb ? { thumbCaps: thumb.caps } : {}),
    });
  }
  return out;
}

/**
 * The own copy `selfSealed` sealed again with each attachment's caps beside its
 * key. An entry the copy does not hold (a file sealed without a key: none this
 * build writes) is a fault, said.
 */
export async function ownCopyWithCaps(
  selfSealed: string,
  caps: ReadonlyMap<string, FetchCaps>,
  deps: Pick<CapsIntoSendDeps, "openOwnCopy" | "sealOwnCopy">,
): Promise<string> {
  const body = await deps.openOwnCopy(selfSealed);
  const keys: Record<string, AttachmentKeyEntry> = { ...(body.attachmentKeys ?? {}) };
  for (const [id, c] of caps) {
    const entry = keys[id];
    if (!entry) throw new Error(`attachment ${id} has no key in its message's own copy`);
    keys[id] = { ...entry, ...c };
  }
  return deps.sealOwnCopy({ ...body, attachmentKeys: keys });
}
