/**
 * A stored attachment, downloaded RELAYED with one of its fetch caps and no
 * credential, IN RANGES.
 *
 * WHY RANGES. A relay stream carries at most 64 MiB each way (Orama 0.4.5
 * `relay_tunnel_handler.go` `relayMaxBytes`), and a VIP file is up to 500 MB. So
 * every download asks `Range: bytes=a-b` of at most `RANGE_BYTES` (32 MiB, half
 * the limit) — the first answer's `Content-Range` names the object's size — and
 * the ranges land as part files that the core joins (`joinFiles`) into the one
 * sealed file it then opens. Nothing is trusted on the way: a range is only
 * bytes; opening the joined stream (its chunk tags, its last-chunk length, its
 * padding) is what proves the whole is the object.
 *
 * BY FILE ID. An attachment is a stored file (migration 0309): the route is
 * `/v1/storage/relayed/files/<file id>`, ranged, answered as
 * `GET /v1/storage/files/<id>/content` is. A row naming anything else (a content
 * id of an older build) is `NotAStoredFileError` before any request.
 *
 * RESUMABLE. The parts live under `downloads/<file id>/` with the object's size
 * beside them (`total`). A transfer the connection could not complete keeps
 * them, and the next attempt asks only for the ranges it lacks; every other end
 * (opened, refused, a cap refused, a damaged stream) deletes them.
 *
 * CAPS. Each range takes a cap at random; a cap at its concurrency bound (429)
 * moves that range to another one. A cap the gateway will not honour is
 * `FetchCapsWantedError` "refused": fresh caps are asked for, never these again.
 * No credential ever rides beside the cap (Orama answers `FETCH_CAP_NOT_ALONE`),
 * held by `tests/specs/relayed-download-no-bearer.test.ts`.
 */

import { NetworkError, SDKError } from "@orama-network/orama";
import * as FileSystem from "expo-file-system/legacy";

import { FetchCapsWantedError, pickCap } from "@/data/crypto/v2/fetchCaps";
import { joinFiles } from "@/data/crypto/core/files";
import { noStoreFetch } from "@/infrastructure/sdk/noStoreFetch";
import { ensureDir } from "@/shared/mediaPaths";
import { storedFileIdOf } from "@/shared/storedFile";
import { isTransportDown } from "@/shared/transportDown";
import { parsed, storageUrl, transportDown } from "./storageTransfer";

/** The relayed read route of a stored file (Orama `RelayedPathPrefix` + `files/`). */
export const RELAYED_FILES_PATH = "/v1/storage/relayed/files/";
/** The header a relayed download carries its cap in, alone (Orama `FetchCapHeader`). */
export const FETCH_CAP_HEADER = "X-Orama-Fetch-Cap";
/** The most one request asks for: half of what a relay stream carries (64 MiB). */
export const RANGE_BYTES = 32 * 1024 * 1024;
/** The gateway's codes for a cap it will not honour: this device needs fresh ones. */
const CAP_REFUSED_CODES: ReadonlySet<string> = new Set([
  "FETCH_CAP_INVALID",
  "FETCH_CAP_REVOKED",
  "FETCH_CAP_MISSING",
]);
const TOO_MANY_ON_CAP = 429;
const PARTIAL_CONTENT = 206;
/** An error body worth reading back from a download's file: a gateway's JSON. */
const ERROR_BODY_MAX_BYTES = 64 * 1024;

export interface DownloadCaps {
  attachmentId: string;
  tokens: readonly string[];
}

/** Where downloads land before the core opens them: ciphertext only. */
function downloadsDirectory(): string {
  const dir = FileSystem.cacheDirectory;
  if (!dir) throw new Error("[relayedDownload] cacheDirectory unavailable on this platform");
  return `${dir}downloads/`;
}

function refusalCode(body: unknown): string | null {
  const code = (body as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : null;
}

async function sizeOf(uri: string): Promise<number | null> {
  const info = await FileSystem.getInfoAsync(uri);
  return info.exists && "size" in info ? (info.size ?? 0) : null;
}

/** A refusal's body as the gateway wrote it into the download's file, when it is small. */
async function errorBodyOf(target: string): Promise<unknown> {
  const size = await sizeOf(target);
  return size !== null && size <= ERROR_BODY_MAX_BYTES
    ? parsed(await FileSystem.readAsStringAsync(target))
    : {};
}

/** `bytes a-b/total` of a 206, or null. */
function contentRangeOf(headers: Record<string, string> | undefined) {
  const raw = Object.entries(headers ?? {}).find(([k]) => k.toLowerCase() === "content-range")?.[1];
  const m = raw?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
  return m ? { start: Number(m[1]), end: Number(m[2]), total: Number(m[3]) } : null;
}

/** One relayed GET of `[start, end]` under `cap` into `target`. No credential rides with it. */
async function relayedGet(
  fileId: string,
  cap: string,
  range: { start: number; end: number },
  target: string,
  onBytes?: (written: number) => void,
): Promise<{ status: number; headers: Record<string, string> }> {
  const task = FileSystem.createDownloadResumable(
    storageUrl(`${RELAYED_FILES_PATH}${storedFileIdOf(fileId)}`),
    target,
    { headers: { [FETCH_CAP_HEADER]: cap, Range: `bytes=${range.start}-${range.end}` } },
    onBytes ? p => onBytes(p.totalBytesWritten) : undefined,
  );
  let result: Awaited<ReturnType<typeof task.downloadAsync>>;
  try {
    result = await task.downloadAsync();
  } catch (err) {
    throw transportDown(err);
  }
  if (!result) throw new NetworkError("download cancelled", "ABORTED");
  return { status: result.status, headers: result.headers ?? {} };
}

/**
 * One range into `target`, each attempt under another cap after a 429. Its
 * answer's status and `Content-Range`; a refusal thrown by name.
 */
async function fetchRange(
  fileId: string,
  caps: DownloadCaps,
  range: { start: number; end: number },
  target: string,
  onBytes?: (written: number) => void,
) {
  const tried = new Set<string>();
  for (;;) {
    const cap = pickCap(caps.tokens, tried);
    if (cap === null) {
      // Every cap is at its bound right now: busy, not refused — waited out.
      throw SDKError.fromResponse(TOO_MANY_ON_CAP, { code: "RATE_LIMITED" });
    }
    tried.add(cap);
    const answer = await relayedGet(fileId, cap, range, target, onBytes);
    if (answer.status === TOO_MANY_ON_CAP) continue;
    if (answer.status < 200 || answer.status >= 300) {
      const body = await errorBodyOf(target);
      await FileSystem.deleteAsync(target, { idempotent: true });
      if (CAP_REFUSED_CODES.has(refusalCode(body) ?? "")) {
        throw new FetchCapsWantedError(caps.attachmentId, "refused");
      }
      throw SDKError.fromResponse(answer.status, body);
    }
    return { status: answer.status, contentRange: contentRangeOf(answer.headers) };
  }
}

/** A range that arrived other than asked: the part is dropped and the transfer is retried. */
function shortRange(target: string): Promise<never> {
  return FileSystem.deleteAsync(target, { idempotent: true }).then(() => {
    throw new NetworkError("a range arrived other than it was asked", "NETWORK_ERROR");
  });
}

const partOf = (dir: string, start: number, end: number) => `${dir}${start}-${end}.part`;

/**
 * The object's size: kept from an earlier attempt, or read off the first
 * range's `Content-Range` (that range is then on disk, under its own name). A
 * 200 is the whole object at once (a gateway that served no range): `whole`.
 */
async function sizeOfObject(
  fileId: string,
  caps: DownloadCaps,
  dir: string,
  onBytes: (written: number) => void,
): Promise<{ total: number; whole?: string }> {
  const totalUri = `${dir}total`;
  if ((await sizeOf(totalUri)) !== null) {
    return { total: Number(await FileSystem.readAsStringAsync(totalUri)) };
  }
  const first = `${dir}first.part`;
  const answer = await fetchRange(fileId, caps, { start: 0, end: RANGE_BYTES - 1 }, first, onBytes);
  const got = (await sizeOf(first)) ?? 0;
  if (answer.status !== PARTIAL_CONTENT) return { total: got, whole: first };
  const r = answer.contentRange;
  if (!r || r.start !== 0 || r.end !== Math.min(RANGE_BYTES, r.total) - 1 || got !== r.end + 1) {
    return shortRange(first);
  }
  await FileSystem.moveAsync({ from: first, to: partOf(dir, 0, r.end) });
  await FileSystem.writeAsStringAsync(totalUri, String(r.total));
  return { total: r.total };
}

/** Every range of an object of `total` bytes on disk, fetching those it lacks; their URIs in order. */
async function rangesOf(
  fileId: string,
  caps: DownloadCaps,
  dir: string,
  total: number,
  onProgress?: (fraction: number) => void,
): Promise<string[]> {
  const parts: string[] = [];
  let done = 0;
  for (let start = 0; start < total; start += RANGE_BYTES) {
    const end = Math.min(start + RANGE_BYTES, total) - 1;
    const part = partOf(dir, start, end);
    parts.push(part);
    if ((await sizeOf(part)) !== end - start + 1) {
      const answer = await fetchRange(fileId, caps, { start, end }, part, w =>
        onProgress?.((done + w) / total),
      );
      const r = answer.contentRange;
      const exact = r !== null && r.start === start && r.end === end && r.total === total;
      if (answer.status !== PARTIAL_CONTENT || !exact) return shortRange(part);
      if ((await sizeOf(part)) !== end - start + 1) return shortRange(part);
    }
    done += end - start + 1;
    onProgress?.(done / total);
  }
  return parts;
}

/**
 * One transfer of one stored object, shared by every download of it that runs meanwhile. The parts live under a directory named for the file, so two downloads of one
 * file side by side (a bubble's auto-download and a tap, a forwarded copy in another chat) wrote
 * the same part files and the first to finish deleted the directory under the other. Now the
 * second JOINS the first: one set of requests, the joined file handed to each consumer in turn,
 * and the directory removed once the last of them has settled — kept instead when the transfer
 * failed for the connection, for the next attempt to resume.
 */
interface Flight {
  /** The URI of the one sealed file, once the transfer has it. */
  ready: Promise<string>;
  holders: number;
  listeners: Set<(fraction: number) => void>;
  /** The transfer failed for the connection: the parts stay for the next attempt. */
  keepForResume: boolean;
  /** Set when the last holder left: the directory is being removed; a newcomer waits for it. */
  closing: Promise<void> | null;
}

const flights = new Map<string, Flight>();

/** The download directory of a stored file: one per file, shared only through its flight. */
function directoryOf(fileId: string): string {
  return `${downloadsDirectory()}${storedFileIdOf(fileId)}/`;
}

/** Every range of the object on disk, joined: the URI of the one sealed file. */
async function transfer(
  fileId: string,
  caps: DownloadCaps,
  dir: string,
  onProgress: (fraction: number) => void,
): Promise<string> {
  await ensureDir(dir);
  const { total, whole: atOnce } = await sizeOfObject(fileId, caps, dir, w =>
    onProgress(w / RANGE_BYTES),
  );
  if (atOnce) return atOnce;
  const parts = await rangesOf(fileId, caps, dir, total, onProgress);
  const whole = parts.length === 1 ? parts[0] : `${dir}whole.bin`;
  if (parts.length > 1) await joinFiles(parts, whole);
  return whole;
}

/**
 * The flight of `dir`: the one in the air, or a new one (after any closing one has closed), with
 * the caller ALREADY counted among its holders. Counted in the same turn as the check that found it
 * open: counted after the await instead, the last holder's cleanup could run in
 * between, see no holder, and delete the directory the newcomer is about to read.
 */
async function joinFlight(fileId: string, caps: DownloadCaps, dir: string): Promise<Flight> {
  for (;;) {
    const running = flights.get(dir);
    if (!running) break;
    if (!running.closing) {
      // MUTATION: counted by the caller after the await — its directory can be deleted.
      running.holders += 1;
      return running;
    }
    await running.closing;
  }
  const flight: Flight = {
    ready: Promise.resolve(""),
    holders: 1,
    listeners: new Set(),
    keepForResume: false,
    closing: null,
  };
  flight.ready = transfer(fileId, caps, dir, fraction => {
    for (const listener of flight.listeners) listener(fraction);
  });
  // Read by the last holder; every holder awaits `ready` and sees the failure itself.
  flight.ready.catch(err => {
    flight.keepForResume = isTransportDown(err);
  });
  flights.set(dir, flight);
  return flight;
}

/**
 * Download the stored object `fileId` relayed, in ranges, and hand the URI of the
 * one sealed file it makes to `consume`. A download of the same object already
 * running is joined, never run beside it (`Flight`). The parts are kept only when
 * the connection let the transfer down (the next attempt resumes); otherwise they
 * are deleted when the last consumer settles.
 */
export async function withDownloadedFile<T>(
  fileId: string,
  caps: DownloadCaps,
  consume: (uri: string) => Promise<T>,
  onProgress?: (fraction: number) => void,
): Promise<T> {
  const dir = directoryOf(fileId);
  const flight = await joinFlight(fileId, caps, dir);
  if (onProgress) flight.listeners.add(onProgress);
  try {
    const uri = await flight.ready;
    return await consume(uri);
  } finally {
    if (onProgress) flight.listeners.delete(onProgress);
    flight.holders -= 1;
    if (flight.holders === 0) {
      flight.closing = (async () => {
        try {
          if (!flight.keepForResume) await FileSystem.deleteAsync(dir, { idempotent: true });
        } finally {
          if (flights.get(dir) === flight) flights.delete(dir);
        }
      })();
      await flight.closing;
    }
  }
}

/**
 * A small stored object (a thumbnail) into memory, relayed with one of `caps`
 * and no credential, as `withDownloadedFile` does for a file.
 */
export async function readRelayedBytes(fileId: string, caps: DownloadCaps): Promise<Uint8Array> {
  const tried = new Set<string>();
  for (;;) {
    const cap = pickCap(caps.tokens, tried);
    if (cap === null) throw SDKError.fromResponse(TOO_MANY_ON_CAP, { code: "RATE_LIMITED" });
    tried.add(cap);
    let response: Response;
    try {
      response = await noStoreFetch(storageUrl(`${RELAYED_FILES_PATH}${storedFileIdOf(fileId)}`), {
        headers: { [FETCH_CAP_HEADER]: cap },
      });
    } catch (err) {
      throw transportDown(err);
    }
    if (response.status === TOO_MANY_ON_CAP) continue;
    if (!response.ok) {
      const body = parsed(await response.text());
      if (CAP_REFUSED_CODES.has(refusalCode(body) ?? "")) {
        throw new FetchCapsWantedError(caps.attachmentId, "refused");
      }
      throw SDKError.fromResponse(response.status, body);
    }
    return new Uint8Array(await response.arrayBuffer());
  }
}
