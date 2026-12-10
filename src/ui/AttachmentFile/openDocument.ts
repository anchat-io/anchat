/**
 * Open a document's file on this phone (moved unchanged from `DocumentBubble`): the chat's document bubble and a profile's Files tab open a
 * file through this one function.
 *
 * The file at rest is an envelope; whatever opens it needs a decrypted copy under
 * its own name (plainMedia). The previewer, the share sheet and
 * another app all read THAT copy, never the media path. The order of tries: iOS
 * QuickLook, the iOS share sheet, an Android viewer by intent, Android's share
 * sheet, then `Linking`.
 *
 * `suppressWhile` is the caller's `useLockSuppressed()`: a hand-off to another app
 * or the share sheet is not a return to lock. The in-app QuickLook is not wrapped,
 * because `previewDocument` lasts as long as the preview is open and the lock must
 * not be off that long.
 */

import type { ExcursionKind } from "@/infrastructure/lifecycle/appExcursion";
import { isQuickLookAvailable, previewDocument } from "anchat-quick-look";
import * as FileSystem from "expo-file-system/legacy";
import * as IntentLauncher from "expo-intent-launcher";
import * as Sharing from "expo-sharing";
import { Linking, Platform } from "react-native";

import { showAlert } from "@/shared/alert";
import { copyWithOriginalName } from "@/shared/mediaFilename";

type SuppressWhile = <T>(
  handOff: () => Promise<T>,
  kind?: ExcursionKind,
  opts?: { launch?: boolean },
) => Promise<T>;

/** What a failed open says, in the chat and in a profile's Files tab alike. */
export function showDocumentOpenFailed(): void {
  showAlert("Error", "Could not open document. Please try again.");
}

export async function openDocument(
  uri: string,
  mimeType: string,
  fileName: string,
  suppressWhile: SuppressWhile,
): Promise<void> {
  // iOS: native QuickLook inline preview when the module is in the build.
  // `previewDocument` resolves when the preview is dismissed, which is when
  // the copy is deleted.
  if (Platform.OS === "ios" && isQuickLookAvailable()) {
    const copy = await copyWithOriginalName(uri, fileName);
    try {
      await previewDocument(copy.uri);
      return;
    } catch (err) {
      console.warn("[DocumentBubble] QuickLook failed, falling back to share:", err);
    } finally {
      await copy.discard();
    }
  }

  // On iOS, use sharing which allows native preview. The sheet returns when it
  // is dismissed: the copy goes with it.
  if (Platform.OS === "ios") {
    const canShare = await Sharing.isAvailableAsync();
    if (canShare) {
      const copy = await copyWithOriginalName(uri, fileName);
      try {
        // The share sheet hands the screen over: not a return to lock.
        await suppressWhile(() =>
          Sharing.shareAsync(copy.uri, {
            mimeType,
            dialogTitle: fileName,
            UTI: getUTIFromMimeType(mimeType),
          }),
        );
      } finally {
        await copy.discard();
      }
      return;
    }
  }

  // Everything below hands the file to ANOTHER app, which reads the copy after
  // this returns and never says when it is done: the copy is not deleted here.
  // It is owned until it has been handed over, and then left to the next
  // return-from-background sweep (`leaveToSweep`, plainMedia).
  const copy = await copyWithOriginalName(uri, fileName);

  // On Android, try to open with intent launcher
  if (Platform.OS === "android") {
    try {
      // Convert file:// URI to content:// URI for Android
      const contentUri = await FileSystem.getContentUriAsync(copy.uri);
      // The viewer is another app: coming back from it is not a return to lock.
      await suppressWhile(() =>
        IntentLauncher.startActivityAsync("android.intent.action.VIEW", {
          data: contentUri,
          flags: 1, // FLAG_GRANT_READ_URI_PERMISSION
          type: mimeType,
        }),
      );
      copy.leaveToSweep();
      return;
    } catch (err) {
      console.warn("[DocumentBubble] Intent launch failed, trying sharing:", err);
      // Fallback to sharing
      const canShare = await Sharing.isAvailableAsync();
      if (canShare) {
        await suppressWhile(() => Sharing.shareAsync(copy.uri, { mimeType }));
        copy.leaveToSweep();
        return;
      }
    }
  }

  // Final fallback - try to open with Linking
  const canOpen = await Linking.canOpenURL(copy.uri);
  if (canOpen) {
    // A launch: it answers before the app has left, so the excursion is not ended by it.
    await suppressWhile(() => Linking.openURL(copy.uri), "browser", { launch: true });
    copy.leaveToSweep();
  } else {
    await copy.discard();
    throw new Error("No app available to open this file type");
  }
}

function getUTIFromMimeType(mimeType: string): string | undefined {
  // Map common MIME types to UTIs for iOS
  const utiMap: Record<string, string> = {
    "application/pdf": "com.adobe.pdf",
    "application/msword": "com.microsoft.word.doc",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
      "org.openxmlformats.wordprocessingml.document",
    "application/vnd.ms-excel": "com.microsoft.excel.xls",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
      "org.openxmlformats.spreadsheetml.sheet",
    "text/plain": "public.plain-text",
    "text/html": "public.html",
    "application/zip": "com.pkware.zip-archive",
  };
  return utiMap[mimeType];
}
