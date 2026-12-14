/**
 * SealedImage — an expo-image for a media path that is ciphertext at rest.
 *
 * The caller hands it the path it already holds; the decrypted copy is made when
 * this mounts and deleted when it unmounts (`usePlainMedia`). While the file is
 * opening it draws an empty box of the same size, and when it cannot be opened
 * it calls `onError` — the same place a file that fails to decode already goes —
 * with the gate's code, so each screen's existing error state applies.
 *
 * `cachePolicy` is "memory": expo-image must not keep a disk copy of what this
 * module just worked to keep off the disk.
 *
 * A READ REFUSED BECAUSE THE PHONE IS LOCKED IS NOT AN ERROR.
 * The copy is iOS-protected `complete`: a ring on a locked iPhone mounts it and
 * expo-image's read fails EPERM. That failure is not handed to `onError` (whose
 * callers retry, drop the copy, clear their caches); the image waits for the
 * unlock and reads again (`usePlainReadRetry`).
 *
 * A COPY THE VAULT'S CLOSE TOOK IS NOT A BAD FILE EITHER. It is opened again from the sealed
 * file (`useShownPlainCopy`), and `onError` never hears it.
 *
 * KEYED BY THE SEALED PATH (`sealedImageKeys`): the memory cache and
 * the recycled view name the picture, not this mount's decrypted copy of it.
 */

import React, { useEffect } from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { Image, type ImageProps } from "expo-image";

import { useShownPlainCopy } from "@/presentation/hooks/usePlainMedia";
import { isSealedMediaPath, type UnsealReason } from "@/shared/plainMedia";
import { sealedImageKeys } from "./sealedImageKeys";

/**
 * What `onError` is told: expo-image's decode error (`error` only), or the gate's
 * code with the core's `reason` for a file it refused.
 */
export interface SealedImageError {
  error: string;
  reason?: UnsealReason | null;
}

export interface SealedImageProps extends Omit<ImageProps, "source" | "cachePolicy" | "onError"> {
  /** The media path (or any URI: one that is not a media path is shown as it is). */
  uri: string | null | undefined;
  onError?: (event: SealedImageError) => void;
  /**
   * What stands in its place while the phone is locked and the file cannot be read (the
   * account's media key is not held, or the protected copy is refused): an avatar's initials.
   * Without it, an empty box of the image's size (a call on a locked
   * Pixel drew the caller as a black circle).
   */
  whileLocked?: React.ReactNode;
}

export function SealedImage({ uri, onError, style, whileLocked, ...rest }: SealedImageProps) {
  const copy = useShownPlainCopy(uri);
  const { state, readRetry } = copy;
  const failed = state.kind === "failed";
  const code = failed ? state.code : null;
  const reason = failed ? state.reason : null;
  // Only a decrypted copy is protected: any other URI's failure is its own.
  const sealed = !!uri && isSealedMediaPath(uri);

  useEffect(() => {
    if (code !== null) onError?.({ error: code, reason });
    // onError is the caller's inline handler: a new function each render must not re-report.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code, reason]);

  if ((state.kind === "locked" || readRetry.awaitingUnlock) && whileLocked !== undefined) {
    return <>{whileLocked}</>;
  }
  if (state.kind !== "ready" || readRetry.awaitingUnlock) {
    return <View style={style as StyleProp<ViewStyle>} />;
  }
  const readCopy = state.uri;
  return (
    <Image
      {...rest}
      // One view per decrypted copy (and per read after an unlock): the error event does not
      // say which file it failed on, so a view never outlives the copy it was handed, and its
      // failure is judged against that copy (`useShownPlainCopy`). The memory cache and the
      // recycled view stay keyed by the sealed path (`sealedImageKeys`), so a new view of the
      // same picture draws without a flash.
      key={`${readCopy}#${readRetry.readEpoch}`}
      style={style}
      // `uri` is non-null here: the state is `ready` only for a path it was asked.
      {...sealedImageKeys(uri as string, readCopy)}
      cachePolicy="memory"
      onError={event =>
        sealed ? copy.readFailed(readCopy, () => onError?.(event)) : onError?.(event)
      }
    />
  );
}
