/**
 * A sealed file to the storage network and back, streamed from and to disk.
 *
 * WHY NOT THE SDK'S CALLS. `httpClient.uploadFile` sends a `FormData` through
 * React Native's fetch, and `getBinary` hands back a `Response` whose body the
 * caller reads with `arrayBuffer()`: either way the whole file passes through
 * memory. A 500 MB file cannot go that way. The SDK's own stored-file upload
 * (`storage.files`) encrypts with ORSE1 in JavaScript; an attachment is sealed by
 * the native core (ANCHFILE v2) before it is ever uploaded, so its bytes go up as
 * they are.
 *
 * AN ATTACHMENT (`storedFileTransport`, `storedFileUpload.ts`). The sealed file is
 * a STORED FILE (`/v1/storage/files`): created at its size, sent
 * in parts of 8 MiB — each part cut from the sealed file into a part file of its
 * own (`FileHandle`, one part in memory at a time) and sent by `expo-file-system`'s
 * upload task (`URLSession.uploadTask(fromFile:)` on iOS, OkHttp's file body on
 * Android), a short request each, under the gateway's 5-minute budget — and
 * completed. Resumable across runs and kills. Named by its FILE ID.
 *
 * AN AVATAR (`uploadFramedFile`). A profile picture, small by construction, keeps
 * the content-addressed upload: the core seals it INSIDE the frame of a
 * `multipart/form-data` body (`uploadFrameFor`) and the upload task sends the file
 * as it is to `/v1/storage/upload`. Its MULTIPART mode is not used: on iOS it reads
 * the whole file into memory to frame it.
 *
 * DOWNLOAD (`relayedDownload.ts`). `createDownloadResumable` writes the response
 * to a file as it arrives, range by range; the core joins and then opens it file
 * to file.
 *
 * AUTH. An upload, and the mint of its fetch caps, is the storage contract of
 * `storageAuth.ts`: the resident user's JWT, bound before the call, as
 * `Authorization: Bearer`, renewed once on a 401 (`withStorageAuthRetry`). A
 * DOWNLOAD carries no credential at all: it is relayed
 * (`/v1/storage/relayed/files/<file id>`, `relayedDownload.ts`) with one of the
 * attachment's fetch caps in `X-Orama-Fetch-Cap`, so the gateway never learns
 * which account reads which file. Orama refuses a cap that arrives beside a
 * credential (`FETCH_CAP_NOT_ALONE`), so no bearer may ever be added to it
 * (`tests/specs/relayed-download-no-bearer.test.ts`).
 */

import { NetworkError, SDKError } from "@orama-network/orama";
import { Buffer } from "buffer";
import { File } from "expo-file-system";
import * as FileSystem from "expo-file-system/legacy";

import { FETCH_CAP_LIFETIME, requireSealableCaps } from "@/data/crypto/v2/fetchCaps";
import { getClient } from "@/infrastructure/sdk/client";
import { noStoreFetch } from "@/infrastructure/sdk/noStoreFetch";
import { getConnectionLayer } from "@/infrastructure/sync/connection/ConnectionLayer";
import { StorageSessionMissingError } from "@/auth/sessionMissing";
import type { FileFrame } from "@/data/crypto/core/files";
import { ensureDir } from "@/shared/mediaPaths";
import { storedFileIdOf } from "@/shared/storedFile";
import {
  isStoredFileGoneAnswer,
  PART_IN_PROGRESS,
  PartBusyError,
  SessionGoneError,
  StoredFileMismatchError,
  type StoredFileStatus,
  type StoredFileTransport,
} from "./storedFileUpload";

/** The avatar's upload route, the stored files' and the fetch caps', on the SDK's own gateway. */
const UPLOAD_PATH = "/v1/storage/upload";
export const FILES_PATH = "/v1/storage/files";
const FETCH_CAPS_PATH = "/v1/storage/fetch-caps";
const GONE = 410;
const NOT_FOUND = 404;
const CONFLICT = 409;

/** The frame of an avatar's upload body, and the boundary its Content-Type names. */
export interface UploadFrame {
  boundary: string;
  frame: FileFrame;
}

const ascii = (s: string) => new Uint8Array(Buffer.from(s, "ascii"));

/**
 * The `multipart/form-data` frame of the upload of one sealed avatar: a single
 * `file` part. The boundary is derived from the attachment id, so the uploader
 * re-derives it from the job (which carries no path and no key) instead of
 * storing it; it cannot occur in the sealed bytes but by a 2^-256 accident. The
 * part's file name is neutral: the storage is never told the user's.
 */
export function uploadFrameFor(attachmentId: string, role: "file" | "thumbnail"): UploadFrame {
  const id = attachmentId.replace(/[^a-zA-Z0-9-]/g, "");
  if (!id) throw new Error("[storageTransfer] an upload frame needs an attachment id");
  const boundary = `anchat-${role}-${id}-file`;
  return {
    boundary,
    frame: {
      head: ascii(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="file"; filename="${role}.bin"\r\n` +
          "Content-Type: application/octet-stream\r\n\r\n",
      ),
      tail: ascii(`\r\n--${boundary}--\r\n`),
    },
  };
}

function bearer(): Record<string, string> {
  const jwt = getConnectionLayer().getJwt();
  if (!jwt) throw new StorageSessionMissingError("no_live_jwt");
  return { Authorization: `Bearer ${jwt}` };
}

/** A URL on the SDK's own gateway (`relayedDownload` reads through it too). */
export function storageUrl(path: string): string {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the SDK keeps httpClient off its public type
  return `${(getClient().storage as any).httpClient.getBaseURL()}${path}`;
}

/** A gateway's answer body as JSON, or its first words when it is not JSON. */
export function parsed(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return { error: body.slice(0, 200) };
  }
}

/** A transfer the transport could not complete: no answer came (`isTransportDown`). */
export function transportDown(err: unknown): NetworkError {
  return new NetworkError(err instanceof Error ? err.message : String(err), "NETWORK_ERROR");
}

/**
 * Upload the framed avatar at `uri` (written by `encryptFile` with
 * `uploadFrameFor(...).frame`) and return its content id. Call it inside
 * `withStorageAuthRetry`, which binds the JWT first. A refusal is the SDK's
 * `SDKError` for its status and body, as `uploadFile`'s was, so `refusalOfUpload`
 * reads it the same way; a transfer that never completed is `NETWORK_ERROR`.
 */
export async function uploadFramedFile(
  uri: string,
  boundary: string,
  signal?: AbortSignal,
  /** The fraction of the body sent so far, as the upload task reports it. */
  onProgress?: (fraction: number) => void,
): Promise<string> {
  if (signal?.aborted) throw new NetworkError("upload aborted by caller", "ABORTED");
  const task = FileSystem.createUploadTask(
    storageUrl(UPLOAD_PATH),
    uri,
    {
      httpMethod: "POST",
      uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
      headers: { ...bearer(), "Content-Type": `multipart/form-data; boundary=${boundary}` },
    },
    onProgress
      ? p => {
          if (p.totalBytesExpectedToSend > 0) {
            onProgress(p.totalBytesSent / p.totalBytesExpectedToSend);
          }
        }
      : undefined,
  );
  const cancel = () => void task.cancelAsync();
  signal?.addEventListener("abort", cancel);
  let result: Awaited<ReturnType<typeof task.uploadAsync>>;
  try {
    result = await task.uploadAsync();
  } catch (err) {
    throw transportDown(err);
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
  if (!result || signal?.aborted) throw new NetworkError("upload aborted by caller", "ABORTED");
  const body = parsed(result.body) as { cid?: unknown };
  if (result.status < 200 || result.status >= 300) {
    throw SDKError.fromResponse(result.status, body);
  }
  if (typeof body.cid !== "string" || !body.cid) {
    throw new Error("the storage answered an upload without a content id");
  }
  return body.cid;
}

// ── Stored files: an attachment's upload in parts ─────────────────────────────

/** A gateway answer of a stored-file route that is not 2xx, as the SDK names it. */
function refusal(status: number, body: string): Error {
  return SDKError.fromResponse(status, parsed(body));
}

async function jsonCall(
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: unknown,
): Promise<{ status: number; text: string }> {
  // The session is asked before the call: a missing one is its own fact, never a transport down.
  const headers = {
    ...bearer(),
    ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
  };
  let response: Response;
  try {
    response = await noStoreFetch(storageUrl(path), {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch (err) {
    throw transportDown(err);
  }
  return { status: response.status, text: await response.text() };
}

/** Where a part is cut to before it is sent: ciphertext, deleted once sent. */
function partsDirectory(): string {
  const dir = FileSystem.cacheDirectory;
  if (!dir) throw new Error("[storageTransfer] cacheDirectory unavailable on this platform");
  return `${dir}upload-parts/`;
}

/**
 * Bytes [from, from + length) of the sealed file at `uri` into the part file
 * `partUri`: one part in memory, never the file.
 */
function cutPart(uri: string, partUri: string, from: number, length: number): void {
  const handle = new File(uri).open();
  let bytes: Uint8Array;
  try {
    handle.offset = from;
    bytes = handle.readBytes(length);
  } finally {
    handle.close();
  }
  // MUTATION: a short read sent — the gateway refuses the part (400), and the
  // message fails for good over a file that is whole.
  if (bytes.length !== length) {
    throw new StoredFileMismatchError(`part at ${from} read ${bytes.length} of ${length} bytes`);
  }
  const part = new File(partUri);
  if (part.exists) part.delete();
  part.create();
  const out = part.open();
  try {
    out.writeBytes(bytes);
  } finally {
    out.close();
  }
}

/**
 * What the gateway's answer to a part's PUT is, as an error, or null for a 2xx: 410 the
 * session gone (`SessionGoneError`), 409 PART_IN_PROGRESS the part still held by another
 * request (`PartBusyError`, a wait), anything else the refusal as the SDK names it. A 409
 * with another code (the file's state) stays the refusal.
 */
export function partAnswerError(
  id: string,
  index: number,
  status: number,
  body: string,
): Error | null {
  if (status >= 200 && status < 300) return null;
  if (status === GONE) return new SessionGoneError(id);
  const err = refusal(status, body);
  // MUTATION: left as the refusal — every busy answer spends an attempt and backs off along the
  // outbox curve, and a part free after 3 minutes waits 30.
  if (status === CONFLICT && (err as { code?: unknown }).code === PART_IN_PROGRESS) {
    return new PartBusyError(id, index);
  }
  return err;
}

/**
 * The gateway's side of `uploadStoredFile` for the sealed file at `uri`, under
 * the resident session (call it inside `withStorageAuthRetry`). `partKey` names
 * this upload's part files (the attachment id and the role): two uploads never
 * cut into one file.
 */
export function storedFileTransport(
  uri: string,
  partKey: string,
  signal?: AbortSignal,
): StoredFileTransport {
  const aborted = () => {
    if (signal?.aborted) throw new NetworkError("upload aborted by caller", "ABORTED");
  };
  return {
    async create(size, partSize) {
      aborted();
      // retain_seconds 0: kept until deleted (Orama). The file outlives no message by that:
      // claimed or registered, the server deletes it at its end; a message that ends unsent has
      // its job delete it (`deleteStoredFile`); unfinished, the gateway lets it lapse after 24 h.
      const r = await jsonCall("POST", FILES_PATH, {
        size,
        part_size: partSize,
        retain_seconds: 0,
      });
      if (r.status < 200 || r.status >= 300) throw refusal(r.status, r.text);
      const body = parsed(r.text) as { id?: unknown };
      return { id: typeof body.id === "string" ? body.id : "" };
    },
    async status(id) {
      aborted();
      const r = await jsonCall("GET", `${FILES_PATH}/${storedFileIdOf(id)}`);
      // The gateway no longer has the session: deleted, or never this namespace's.
      if (r.status === NOT_FOUND || r.status === GONE) return null;
      if (r.status < 200 || r.status >= 300) throw refusal(r.status, r.text);
      const body = parsed(r.text) as Partial<StoredFileStatus>;
      if (
        typeof body.state !== "string" ||
        !Number.isSafeInteger(body.size) ||
        !Number.isSafeInteger(body.part_size)
      ) {
        throw new StoredFileMismatchError("the gateway answered a file state of an unknown shape");
      }
      return {
        state: body.state,
        size: body.size as number,
        part_size: body.part_size as number,
        received: Array.isArray(body.received) ? body.received : [],
      };
    },
    async putPart(id, index, from, length, onBytes) {
      aborted();
      const dir = partsDirectory();
      await ensureDir(dir);
      const partUri = `${dir}${partKey.replace(/[^a-zA-Z0-9-]/g, "")}-${index}.part`;
      cutPart(uri, partUri, from, length);
      try {
        const task = FileSystem.createUploadTask(
          storageUrl(`${FILES_PATH}/${storedFileIdOf(id)}/parts/${index}`),
          partUri,
          {
            httpMethod: "PUT",
            uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
            headers: { ...bearer(), "Content-Type": "application/octet-stream" },
          },
          p => onBytes(p.totalBytesSent),
        );
        const cancel = () => void task.cancelAsync();
        signal?.addEventListener("abort", cancel);
        let result: Awaited<ReturnType<typeof task.uploadAsync>>;
        try {
          result = await task.uploadAsync();
        } catch (err) {
          throw transportDown(err);
        } finally {
          signal?.removeEventListener("abort", cancel);
        }
        aborted();
        if (!result) throw new NetworkError("upload aborted by caller", "ABORTED");
        const failed = partAnswerError(id, index, result.status, result.body);
        if (failed) throw failed;
      } finally {
        await FileSystem.deleteAsync(partUri, { idempotent: true });
      }
    },
    async complete(id) {
      aborted();
      const r = await jsonCall("POST", `${FILES_PATH}/${storedFileIdOf(id)}/complete`);
      if (r.status === GONE) throw new SessionGoneError(id);
      if (r.status < 200 || r.status >= 300) throw refusal(r.status, r.text);
    },
  };
}

/**
 * Delete the stored file `fileId` this account created (`DELETE /v1/storage/files/{id}`, under
 * the resident session; call it inside `withStorageAuthRetry`). An upload job whose message ends
 * unsent deletes what it created: created with `retain_seconds: 0`, a
 * stored file is kept until it is deleted, and nothing else names a file whose message never
 * left (a completed one is never swept; an unfinished one only after 24 hours with no part).
 *
 * Resolves when the file is gone: 200 (deleted), 202 (a file of many parts the gateway's sweep
 * is releasing, unreadable from now on), or the answer that names the file as gone
 * (`isStoredFileGoneAnswer`: a second delete, or a session the gateway let lapse). Anything else
 * — a bare 404 included, which says nothing of the file — is thrown: the refusal as the SDK
 * names it, or a transport down. The caller retries; it never reads a failure as done.
 */
export async function deleteStoredFile(fileId: string): Promise<"deleted" | "deleting" | "gone"> {
  const r = await jsonCall("DELETE", `${FILES_PATH}/${storedFileIdOf(fileId)}`);
  if (r.status === 200) return "deleted";
  if (r.status === 202) return "deleting";
  if (isStoredFileGoneAnswer(r.status, r.text)) return "gone";
  // MUTATION: any 404 read as gone — a node without the route deletes nothing, and the job
  // forgets a file that stays stored for good.
  throw refusal(r.status, r.text);
}

/**
 * Mint `count` fetch caps of the stored file `fileId` (`FETCH_CAPS_PER_FILE` /
 * `FETCH_CAPS_PER_THUMBNAIL`), the uploader's (`POST /v1/storage/fetch-caps`,
 * credentialed), living as long as the file is kept (`lifetime: "file"`): what the message's sealed body carries so a recipient downloads
 * with no credential. Call it inside `withStorageAuthRetry`. Their tokens, each
 * checked to be one the body may carry (`FetchCapUnsealableError` before
 * anything is sealed). A cap that answers with an expiry is not a file-bound one
 * and is refused by name: the body promises the file's lifetime.
 */
export async function mintFileFetchCaps(
  fileId: string,
  count: number,
): Promise<{ caps: string[] }> {
  const body0 = JSON.stringify({
    file_id: storedFileIdOf(fileId),
    count,
    lifetime: FETCH_CAP_LIFETIME,
  });
  const headers = { ...bearer(), "Content-Type": "application/json" };
  let response: Response;
  try {
    response = await noStoreFetch(storageUrl(FETCH_CAPS_PATH), {
      method: "POST",
      headers,
      body: body0,
    });
  } catch (err) {
    throw transportDown(err);
  }
  const body = parsed(await response.text()) as {
    file_id?: unknown;
    lifetime?: unknown;
    caps?: Array<{ token?: unknown; expires_at?: unknown }>;
  };
  if (!response.ok) throw SDKError.fromResponse(response.status, body);
  if (body.file_id !== fileId || body.lifetime !== FETCH_CAP_LIFETIME) {
    throw new StoredFileMismatchError("the gateway minted caps of another file or lifetime");
  }
  const minted = Array.isArray(body.caps) ? body.caps : [];
  // MUTATION: a cap with an expiry sealed — it lapses while the body says it lives with the file.
  if (minted.some(c => c.expires_at !== null)) {
    throw new StoredFileMismatchError("the gateway minted caps that expire");
  }
  const caps = minted.map(c => c.token as string);
  requireSealableCaps(caps, count);
  return { caps };
}
