/**
 * Fetch capabilities of a stored attachment (bound to the file): what lets a
 * recipient download a sealed file with NO credential
 * (`/v1/storage/relayed/files/<file id>`), so the gateway never learns which
 * account reads which file.
 *
 * The uploader mints them per stored file (the file, and its thumbnail) right
 * after the upload, for as long as the file is kept (`lifetime: "file"`): they have no expiry, and end with the file. They travel inside the
 * message's sealed body, beside the file key (`MessageBody.attachmentKeys[id]`).
 * A cap is a gateway token, `base64url(payload).base64url(mac)`: readable by
 * whoever holds it, which is why it rides only inside the seal. A device that
 * holds none (a body without them, an own device added later, caps the gateway
 * refused) asks the author's devices (`attachment.caps-want`), or for a public
 * group the server (`attachment.fetch-caps`): FETCH_CAPS_WANTED.
 *
 * What a device keeps of them is the row's `message_attachments.fetch_caps`
 * (migration 0251; reset by 0310), in `encodeRowCaps`'s shape.
 */

/**
 * Caps minted per stored object (architect): 4 for a file, 2 for its
 * thumbnail. A cap admits 4 concurrent fetches and a 429 rotates to the next
 * one, which is enough for a DM or a private group (at most 256 members; a
 * public group refreshes through `attachment.fetch-caps`), and it keeps the
 * body inside the deposit's 8 classes for both suites. A body may carry fewer
 * (the server mints 2 + 2 for a public group): 1..4 and 1..2 are read.
 */
export const FETCH_CAPS_PER_FILE = 4;
export const FETCH_CAPS_PER_THUMBNAIL = 2;
/** A cap's lifetime as minted: the stored file's own. */
export const FETCH_CAP_LIFETIME = "file";
/**
 * The longest cap the body carries, in characters (one byte each as JSON): what
 * the message ceiling counts per cap (`wireSizes.json`, `message-limits.test.ts`).
 * Orama 0.4.5 mints 392 to 428 (measured from `capability.MintFetch`: 392 for a
 * CIDv0, 410 for a CIDv1 under a 9-character namespace, 428 under a 23-character namespace; the
 * caps answer that carries six of them is content-sized for it); a
 * longer one is refused by name at the mint, before anything is sealed. A file-bound cap of
 * a stored file (Orama 0.4.6, `capability.MintFetchFileBound`) is shorter, about 215 to 235.
 */
export const FETCH_CAP_MAX_CHARS = 512;

/** A cap as the gateway writes it: base64url, a dot, base64url. One JSON byte per character. */
const FETCH_CAP = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/** The caps of one stored attachment, as the body and the row carry them: no expiry. */
export interface FetchCaps {
  /** The file's caps. */
  caps: string[];
  /** The thumbnail's caps, when the attachment has one. */
  thumbCaps?: string[];
}

/** A cap over `FETCH_CAP_MAX_CHARS`, or not in the gateway's alphabet: refused before sealing. */
export class FetchCapUnsealableError extends Error {
  readonly code = "FETCH_CAP_UNSEALABLE";
  constructor(detail: string) {
    super(`fetch cap refused before sealing: ${detail}`);
    this.name = "FetchCapUnsealableError";
  }
}

/**
 * The named state FETCH_CAPS_WANTED: this device holds no cap it can
 * use for an attachment — none on its row (`absent`), or the gateway refused
 * the ones it holds (`refused`: revoked, or of a file that is gone). The
 * download does not happen; caps are asked for and the bubble waits for them.
 * Never retried with the same caps.
 */
export class FetchCapsWantedError extends Error {
  readonly code = "FETCH_CAPS_WANTED";
  constructor(
    readonly attachmentId: string,
    readonly why: "absent" | "refused",
  ) {
    super(`the fetch caps of attachment ${attachmentId} are ${why}`);
    this.name = "FetchCapsWantedError";
  }
}

/** True when `cap` is one the body may carry. */
export function isSealableCap(cap: unknown): cap is string {
  return typeof cap === "string" && cap.length <= FETCH_CAP_MAX_CHARS && FETCH_CAP.test(cap);
}

/**
 * Throws `FetchCapUnsealableError` unless there are 1..`most` caps and every one
 * is one the body may carry.
 */
export function requireSealableCaps(caps: readonly unknown[], most: number): void {
  if (caps.length < 1 || caps.length > most) {
    throw new FetchCapUnsealableError(`${caps.length} caps, 1 to ${most} are carried`);
  }
  for (const cap of caps) {
    if (!isSealableCap(cap)) {
      throw new FetchCapUnsealableError(
        `a cap of ${typeof cap === "string" ? cap.length : "no"} characters (the most is ${FETCH_CAP_MAX_CHARS}), or outside the gateway's alphabet`,
      );
    }
  }
}

/** The row's `fetch_caps` text, the body's wire names. */
export function encodeRowCaps(caps: FetchCaps): string {
  return JSON.stringify({
    caps: caps.caps,
    ...(caps.thumbCaps ? { thumb_caps: caps.thumbCaps } : {}),
  });
}

/**
 * The field an older build's caps carried: their expiry, in minutes. Those caps
 * opened a CONTENT ID (the attachment of an upload of the old kind), which no
 * download reads any more (migration 0309): an entry that carries it holds no
 * cap this build can use, and its file is named `NotAStoredFileError` by the
 * download. Kept apart, never read as caps.
 */
export const CONTENT_ID_CAPS_FIELD = "caps_expire_min";

/**
 * The caps of the body's wire form (`caps`, `thumb_caps`), or null when none is
 * there — or when they are an older build's (`CONTENT_ID_CAPS_FIELD`); throws
 * `FetchCapUnsealableError` for a form that is not one (thumbnail caps without
 * the file's, a cap outside its alphabet or bound).
 */
export function readWireCaps(wire: Record<string, unknown>): FetchCaps | null {
  const { caps, thumb_caps: thumbCaps } = wire;
  if (wire[CONTENT_ID_CAPS_FIELD] !== undefined) return null;
  if (caps === undefined && thumbCaps === undefined) return null;
  if (!Array.isArray(caps)) {
    throw new FetchCapUnsealableError("thumbnail caps without the file's, or caps not a list");
  }
  requireSealableCaps(caps as string[], FETCH_CAPS_PER_FILE);
  if (thumbCaps !== undefined) {
    if (!Array.isArray(thumbCaps)) throw new FetchCapUnsealableError("thumbnail caps not a list");
    requireSealableCaps(thumbCaps as string[], FETCH_CAPS_PER_THUMBNAIL);
  }
  return {
    caps: [...(caps as string[])],
    ...(thumbCaps !== undefined ? { thumbCaps: [...(thumbCaps as string[])] } : {}),
  };
}

/**
 * The caps `attachment.fetch-caps` answered for a public group's file. The
 * server answers `thumb_caps: []` for a file that has no thumbnail: read as "no thumbnail caps"
 * for such a file, and ONLY for it — an empty list for a file whose row names a thumbnail is a
 * malformed answer (the thumbnail could never be read), refused by name like any other.
 */
export function readServerCaps(wire: Record<string, unknown>, hasThumbnail: boolean): FetchCaps {
  const { thumb_caps: thumbCaps, ...rest } = wire;
  const emptyThumbs = Array.isArray(thumbCaps) && thumbCaps.length === 0;
  if (emptyThumbs && hasThumbnail) {
    throw new FetchCapUnsealableError("no thumbnail caps for a file that has a thumbnail");
  }
  if (!emptyThumbs && thumbCaps !== undefined && !hasThumbnail) {
    throw new FetchCapUnsealableError("thumbnail caps for a file that has no thumbnail");
  }
  const caps = readWireCaps(emptyThumbs ? rest : wire);
  if (!caps) throw new FetchCapUnsealableError("attachment.fetch-caps answered without caps");
  if (hasThumbnail && !caps.thumbCaps) {
    throw new FetchCapUnsealableError("no thumbnail caps for a file that has a thumbnail");
  }
  return caps;
}

/** The row's `fetch_caps` text read back; null for a row that holds none. */
export function decodeRowCaps(text: string | null | undefined): FetchCaps | null {
  if (!text) return null;
  const parsed = JSON.parse(text) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new FetchCapUnsealableError("a row's fetch caps are not an object");
  }
  return readWireCaps(parsed as Record<string, unknown>);
}

/** One of `caps` at random, other than those in `tried` (a 429 moves to another); null when none is left. */
export function pickCap(
  caps: readonly string[],
  tried: ReadonlySet<string>,
  random: () => number = Math.random,
): string | null {
  const left = caps.filter(c => !tried.has(c));
  if (left.length === 0) return null;
  return left[Math.min(left.length - 1, Math.floor(random() * left.length))];
}
