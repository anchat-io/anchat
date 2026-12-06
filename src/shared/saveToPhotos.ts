/**
 * saveToPhotos — the ONE way to put a media file into the device gallery.
 *
 * Two things were wrong with the copies this replaces (AttachmentBubble and
 * MessageContextMenu held identical ones):
 *
 * 1. A DEAD END once permission was refused. iOS never prompts a second time:
 *    the request returns denied immediately, with no system dialog, forever.
 *    The alert said "please grant access" and offered nothing that could grant
 *    it. The permissions module owns the answer now: a refusal gets its sheet
 *    with a route into Settings.
 *
 * 2. It asked to READ the entire photo library in order to WRITE one file.
 *    Saving needs add-only access, which iOS grants through a separate, much
 *    narrower prompt. Asking for full access to perform a save is over-asking
 *    in an app whose picker deliberately takes no library permission at all
 *    (see useAttachmentPicker), and it made refusal — and therefore the dead
 *    end above — far more likely than it had to be.
 *
 * Returns whether the file landed. Every failure path has already told the user
 * what happened, so callers only decide what SUCCESS looks like (haptics, the
 * "Done" indicator, closing a menu).
 */
import { formatUserError } from "@/shared/errorMessages";
import { logger } from "@/infrastructure/logger";
import { copyWithFriendlyFilename } from "@/shared/mediaFilename";
import { ensureGranted } from "@/infrastructure/permissions";
// The legacy entry (Expo SDK 57): the root `saveToLibraryAsync` is now a stub that
// throws at run time ("import this method from expo-media-library/legacy"); the
// legacy one is the add-only save the permissions module asks for (writeOnly).
import { saveToLibraryAsync } from "expo-media-library/legacy";
import { showAlert } from "@/shared/alert";

export async function saveMediaToPhotos(uri: string, isVideo: boolean): Promise<boolean> {
  // Add-only access (see the permissions module): saving is all we do. A refusal
  // has already been explained by the module's sheet, with the way into Settings.
  if (!(await ensureGranted("photosSave"))) return false;

  try {
    // A friendly filename so the gallery shows "Image_2026-08-22_…" rather than
    // the cache's opaque id.
    // This save's own copy, ended when the gallery has it.
    const copy = await copyWithFriendlyFilename(uri, isVideo);
    try {
      await saveToLibraryAsync(copy.uri);
    } finally {
      await copy.discard();
    }
    return true;
  } catch (error) {
    logger.error("saveToPhotos.failed", error, { isVideo });
    showAlert(
      "Not saved",
      formatUserError({
        message: "Couldn't save to your gallery. Try again.",
        code: "MEDIA-021",
        retryable: true,
      }),
    );
    return false;
  }
}
