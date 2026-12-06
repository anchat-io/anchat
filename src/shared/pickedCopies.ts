/**
 * The pickers copy what is picked into the app's cache (`ImagePicker/`,
 * `DocumentPicker/`), and nothing names that copy but the attachment waiting in
 * the input. It is spent the moment the attachment leaves the input — sent,
 * failed, rejected as too large, removed, or left behind with the chat. Kept,
 * a full-size copy of the user's file sat in the cache until the account's
 * erase: two 255 MB documents rejected for size were still there (seen on a
 * phone).
 */

import * as FileSystem from "expo-file-system/legacy";
import { logger } from "@/infrastructure/logger";
import { activeMediaAccount, isErasablePath } from "./mediaPaths";

/**
 * Delete a picked copy — only a file this app wrote, for the open account or a
 * picker's (`isErasablePath`): a photo-library asset the user picked is theirs.
 * Idempotent.
 */
export async function discardPickedCopy(uri: string): Promise<void> {
  const account = activeMediaAccount();
  if (!account || !isErasablePath(uri, account)) return;
  try {
    await FileSystem.deleteAsync(uri, { idempotent: true });
  } catch (err) {
    logger.warn("attachment.picked_copy_discard_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
