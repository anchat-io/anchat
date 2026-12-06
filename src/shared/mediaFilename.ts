/**
 * Media Filename Utility
 * Creates user-friendly filenames for sharing and saving media
 */

import { handOffCopy, type HandOffCopy } from "./plainMedia";

/**
 * Generate a user-friendly filename for media
 * Format: Photo_2026-02-21_143052.jpg or Video_2026-02-21_143052.mp4
 */
function generateMediaFilename(isVideo: boolean, extension?: string): string {
  const now = new Date();
  const date = now.toISOString().split("T")[0]; // 2026-02-21
  const time = now.toTimeString().split(" ")[0].replace(/:/g, ""); // 143052

  const prefix = isVideo ? "Video" : "Image";
  const ext = extension || (isVideo ? "mp4" : "jpg");

  return `${prefix}_${date}_${time}.${ext}`;
}

/** What a data URI is handed as: nothing on disk to delete. */
function nothingOnDisk(uri: string): HandOffCopy {
  return { uri, discard: async () => {}, leaveToSweep: () => {} };
}

/**
 * A decrypted copy of a media file under a nice filename, for the share sheet or
 * the gallery. Media is ciphertext at rest, so this is where the
 * plaintext is made: in `plain/handoff/` (plainMedia). The CALLER owns the copy
 * and `discard`s it when the share or the save is over: each caller
 * ends its own copy, never another's — a module-wide "delete every share copy"
 * used to take the copy a second share was still handing over.
 */
export async function copyWithFriendlyFilename(
  sourceUri: string,
  isVideo: boolean,
): Promise<HandOffCopy> {
  // Skip if it's a data URI (can't copy, and sharing won't work anyway)
  if (sourceUri.startsWith("data:")) {
    return nothingOnDisk(sourceUri);
  }

  // Get extension from source file
  const sourceExtension = sourceUri.split(".").pop()?.toLowerCase();
  const extension =
    sourceExtension &&
    ["jpg", "jpeg", "png", "gif", "mp4", "mov", "m4v", "webm"].includes(sourceExtension)
      ? sourceExtension
      : isVideo
        ? "mp4"
        : "jpg";

  return handOffCopy(sourceUri, generateMediaFilename(isVideo, extension));
}

export { previewFileName } from "./mediaPaths";

/**
 * A decrypted copy of a file under its ORIGINAL filename so a native previewer
 * (QuickLook) shows the real name + infers the type from the extension. The
 * on-disk cache name is `attachment-<digest>.<ext>` — correct extension but an
 * opaque title, and an envelope that no previewer could read anyway.
 *
 * The caller owns the copy: `discard()` it when the previewer is dismissed. A
 * data URI is returned as it is (there is nothing on disk to decrypt).
 */
export async function copyWithOriginalName(
  sourceUri: string,
  fileName: string | null | undefined,
): Promise<HandOffCopy> {
  if (sourceUri.startsWith("data:")) return nothingOnDisk(sourceUri);
  return handOffCopy(sourceUri, fileName ?? "");
}
