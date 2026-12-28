/**
 * A video's stored thumbnail, read once and kept on this device (sealed at rest under the
 * account's key, `writeSealedMedia`). One reader for the two callers:
 *
 *  - the bubble (`AttachmentBubble`), when it draws the video;
 *  - the EAGER fetch on receipt: a thumbnail is read
 *    as soon as its message lands with fresh fetch caps, while they are still good (7 days until
 *    Orama F2). A chat opened a week later then draws the frame from this device instead of
 *    asking the author for new caps, and the author does not learn, by a want, that this device
 *    looked at an old message.
 *
 * Both may ask for the same thumbnail at once (the eager read is running when the chat opens):
 * the read is merged while in flight and nothing is kept once it settles, the rule of
 * `LocalDb.get` (the rule: "Reads are merged while in flight, and nothing is kept").
 *
 * One answer is kept: the storage's final 404 (`isStorageNotFound`), a thumbnail the network no
 * longer holds. It is `AttachmentReleasedError`, and the thumbnail is not asked for again for the
 * life of the process: every mount of its bubble would otherwise ask once more. A wait (a pin
 * still on its way) is never that answer, and is asked again.
 */

import * as FileSystem from "expo-file-system/legacy";
import { Buffer } from "buffer";

import { decryptBytes } from "@/data/crypto/core/files";
import { keepOnlyIfStillNamed } from "@/shared/attachmentCache";
import { AccountScopedMap } from "@/shared/accountScopedMap";
import { activeMediaAccount, ensureDir, mediaRoot, videoThumbnailPath } from "@/shared/mediaPaths";
import { IN_MEMORY_MAX_BYTES, writeSealedMedia } from "@/shared/plainMedia";
import { AttachmentReleasedError, isStorageNotFound } from "@/shared/storageAvailability";
import { downloadThumbnailBytes, type AttachmentMetadata } from "./AttachmentService";

/** A thumbnail this device cannot open, by name (never read as "no thumbnail"). */
export class ThumbnailUnreadableError extends Error {
  constructor(readonly why: "no-key" | "too-large") {
    super(
      why === "no-key"
        ? "thumbnail has no encryption key"
        : "thumbnail larger than any thumbnail this app sends",
    );
    this.name = "ThumbnailUnreadableError";
  }
}

export interface VideoThumbnailDeps {
  /** The thumbnail key, opened from its at-rest seal (`directCrypto.openAttachmentKey`): hex. */
  openAttachmentKey(sealed: string): Promise<string>;
}

const inFlight = new Map<string, Promise<string>>();
/**
 * Thumbnails the storage answered are gone (its final 404), by stored id: kept for the open
 * account, and dropped with the account's other in-memory stores when it is released.
 */
const released = new AccountScopedMap<true>();

/** Whether the thumbnail is on this device already: its path, or null. */
export async function heldVideoThumbnail(thumbnailUrl: string): Promise<string | null> {
  const path = videoThumbnailPath(thumbnailUrl);
  return (await FileSystem.getInfoAsync(path)).exists ? path : null;
}

/**
 * The thumbnail's file on this device: the one held, or read now (relayed with one of its fetch
 * caps, no credential), opened under its own key and written sealed. Throws what the read threw
 * (`FetchCapsWantedError`, a transport that is down, `AttachmentGoneError`),
 * `ThumbnailUnreadableError`, or `AttachmentReleasedError` for a thumbnail the network no longer
 * holds (asked once while the account is open).
 */
export function loadVideoThumbnail(
  attachment: AttachmentMetadata & { thumbnail_url: string },
  deps: VideoThumbnailDeps,
): Promise<string> {
  const key = attachment.thumbnail_url;
  // MUTATION: not kept — every mount of its bubble asks again for a thumbnail said to be gone.
  if (released.has(key)) return Promise.reject(new AttachmentReleasedError());
  const running = inFlight.get(key);
  if (running) return running;
  const run = readThumbnail(attachment, deps).finally(() => inFlight.delete(key));
  inFlight.set(key, run);
  return run;
}

async function readThumbnail(
  attachment: AttachmentMetadata & { thumbnail_url: string },
  deps: VideoThumbnailDeps,
): Promise<string> {
  // The account the read is for: an answer that lands after a switch is not the next one's.
  const account = activeMediaAccount();
  const held = await heldVideoThumbnail(attachment.thumbnail_url);
  if (held) return held;
  // Every thumbnail this build writes is sealed, and its key rides with it (AttachmentManager).
  // One without a key is not something we wrote: its bytes are never rendered.
  if (!attachment.thumbnail_encryption_key) throw new ThumbnailUnreadableError("no-key");
  const sealed = await downloadThumbnailBytes(attachment).catch((err: unknown) => {
    if (!isStorageNotFound(err)) throw err;
    released.setIn(account, attachment.thumbnail_url, true);
    throw new AttachmentReleasedError();
  });
  if (sealed.length > IN_MEMORY_MAX_BYTES) throw new ThumbnailUnreadableError("too-large");
  // The thumbnail's own key is sealed at rest for this device (it came in the message body, as
  // the file key did); the frame is opened in memory in the core's file format, refused by name
  // on any tampering.
  const thumbnailKey = new Uint8Array(
    Buffer.from(await deps.openAttachmentKey(attachment.thumbnail_encryption_key), "hex"),
  );
  const plain = decryptBytes(thumbnailKey, sealed);
  const path = videoThumbnailPath(attachment.thumbnail_url);
  await ensureDir(mediaRoot());
  await writeSealedMedia(path, plain);
  await keepOnlyIfStillNamed(attachment, path);
  return path;
}
