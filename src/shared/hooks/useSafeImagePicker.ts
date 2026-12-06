import { useCallback } from "react";
import * as DocumentPicker from "expo-document-picker";
import * as ImagePicker from "expo-image-picker";
import { useLockSuppressed } from "@/shared/hooks/useLockSuppressed";

/**
 * The system pickers WITHOUT tripping the biometric auto-lock:
 * each hands the screen to another app, which on Android sends this one to the
 * background. See `useLockSuppressed`. iOS presents them modally, so the app
 * never fully backgrounds there and the seam is a no-op in effect.
 */
export function useSafeImagePicker() {
  const suppressWhile = useLockSuppressed();

  const launchImageLibraryAsync = useCallback(
    (options?: ImagePicker.ImagePickerOptions): Promise<ImagePicker.ImagePickerResult> =>
      suppressWhile(() => ImagePicker.launchImageLibraryAsync(options)),
    [suppressWhile],
  );

  // The camera has the SAME problem: its capture UI backgrounds the app.
  const launchCameraAsync = useCallback(
    (options?: ImagePicker.ImagePickerOptions): Promise<ImagePicker.ImagePickerResult> =>
      suppressWhile(() => ImagePicker.launchCameraAsync(options)),
    [suppressWhile],
  );

  // The document picker too: it asked for the PIN after every pick (seen
  // on a phone — `appLock.appstate` "lock":true at each pick).
  const getDocumentAsync = useCallback(
    (
      options?: DocumentPicker.DocumentPickerOptions,
    ): Promise<DocumentPicker.DocumentPickerResult> =>
      suppressWhile(() => DocumentPicker.getDocumentAsync(options)),
    [suppressWhile],
  );

  return { launchImageLibraryAsync, launchCameraAsync, getDocumentAsync };
}
