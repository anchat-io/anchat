/**
 * anchat-quick-look — JS entry for the native iOS QuickLook document preview.
 *
 * The Expo native module is registered under the name "AnchatQuickLook" and is
 * iOS-only (QLPreviewController). On Android — or on an iOS dev-client built
 * before this module was added — `requireNativeModule` throws; we swallow that
 * and report `isQuickLookAvailable() === false` so callers fall back to the
 * platform share/intent path. After `pnpm ios:devnet` rebuilds the dev client,
 * the module resolves and `previewDocument` presents the real inline preview.
 */

import { Platform } from "react-native";

interface NativeAnchatQuickLook {
  preview(uri: string): Promise<void>;
  thumbnail(uri: string, maxPixel: number): Promise<string | null>;
  protect(uri: string): Promise<void>;
  isProtectedDataAvailable(): Promise<boolean>;
  addListener(event: "protectedDataAvailable", listener: () => void): { remove(): void };
}

let nativeModule: NativeAnchatQuickLook | null = null;

if (Platform.OS === "ios") {
  try {
    // Lazy require so a missing native module (pre-rebuild) degrades gracefully.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { requireNativeModule } = require("expo");
    nativeModule = requireNativeModule("AnchatQuickLook") as NativeAnchatQuickLook;
  } catch {
    nativeModule = null;
  }
}

/** True only when the native QLPreviewController module is in the running binary. */
export function isQuickLookAvailable(): boolean {
  return nativeModule != null;
}

/**
 * Present a native inline preview for a LOCAL, decrypted file URI. The file must
 * have the correct extension (QuickLook infers the type from it). Resolves when
 * the preview is DISMISSED, so the caller can delete the decrypted copy it showed. Rejects if the module is unavailable or the file can't be
 * previewed — callers should catch and fall back to sharing.
 */
export async function previewDocument(uri: string): Promise<void> {
  if (!nativeModule) {
    throw new Error("QuickLook is not available on this platform/build");
  }
  await nativeModule.preview(uri);
}

/**
 * Generate a thumbnail PNG (first page / representative image) for a LOCAL file
 * and return its BYTES as base64 — nothing is written to disk by the native side — an inline document preview. Resolves null when the module
 * is unavailable or the file has no thumbnail representation; callers fall back
 * to a type icon.
 */
export async function generateThumbnail(
  uri: string,
  maxPixel: number = 240,
): Promise<string | null> {
  if (!nativeModule) return null;
  try {
    return await nativeModule.thumbnail(uri, maxPixel);
  } catch {
    return null;
  }
}

/**
 * Give a file or directory the strictest data-protection class the platform
 * offers: iOS `NSFileProtectionComplete`, unreadable while the
 * device is locked. On Android the decrypted copies live in app-private storage,
 * which is the platform's boundary, and there is nothing further to set.
 *
 * On iOS a build without the module (a dev client older than this change) THROWS:
 * a decrypted copy that cannot be protected is not written. Rebuild the client.
 */
export async function protectPath(uri: string): Promise<void> {
  if (Platform.OS !== "ios") return;
  if (!nativeModule) {
    throw new Error("anchat-quick-look is not in this iOS build: cannot protect a decrypted file");
  }
  await nativeModule.protect(uri);
}

/** Whether protected data can be read now: always on Android; on iOS, unlocked since the last lock. */
export async function isProtectedDataAvailableNow(): Promise<boolean> {
  if (Platform.OS !== "ios") return true;
  if (!nativeModule) {
    throw new Error(
      "anchat-quick-look is not in this iOS build: cannot tell whether the phone is unlocked",
    );
  }
  return nativeModule.isProtectedDataAvailable();
}

/**
 * Resolves once files of the strictest protection class can be written and read: at once when they can, else at the first unlock. A call
 * rings on a locked iPhone and wakes the app; until the phone is unlocked a
 * decrypted copy cannot be made in `plain/` (EPERM), and that is a wait, not a
 * broken file. Android has no such class here: resolves at once.
 */
export async function whenProtectedDataAvailable(): Promise<void> {
  if (Platform.OS !== "ios") return;
  if (!nativeModule) {
    throw new Error(
      "anchat-quick-look is not in this iOS build: cannot tell whether the phone is unlocked",
    );
  }
  const native = nativeModule;
  if (await native.isProtectedDataAvailable()) return;
  await new Promise<void>((resolve, reject) => {
    const subscription = native.addListener("protectedDataAvailable", () => {
      subscription.remove();
      resolve();
    });
    // The unlock may have come between the question and the subscription.
    native.isProtectedDataAvailable().then(
      available => {
        if (!available) return;
        subscription.remove();
        resolve();
      },
      err => {
        subscription.remove();
        reject(err);
      },
    );
  });
}
