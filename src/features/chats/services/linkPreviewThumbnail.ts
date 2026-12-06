/**
 * The link preview's picture, made small on the sender's phone.
 *
 * The page's og:image is decoded and re-encoded here as a JPEG of at most
 * `LINK_PREVIEW_THUMB_MAX_DIMENSION` px, and the BYTES travel inside the
 * encrypted message. Recipients draw them and fetch nothing (they used to fetch
 * the image URL through the gateway proxy, which saw which account drew which
 * URL — a URL the sender chose). Re-encoding also drops the original's metadata
 * and hands recipients a picture this phone's decoder already read.
 *
 * The bytes count inside the preview's wire bound (`WIRE_LINK_PREVIEW_MAX_BYTES`,
 * the one size fact): the caller says how many base64 characters are left, and
 * the steps below go smaller until the picture fits, or there is none.
 */

import * as FileSystem from "expo-file-system/legacy";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";

import { toBase64 } from "@/data/crypto/utils/encoding";
import { LINK_PREVIEW_THUMB_MAX_DIMENSION } from "@/shared/linkPreviewShape";
import { readImageHeader } from "@/shared/linkPreviewImageHeader";

export { readImageHeader, type ImageHeader } from "@/shared/linkPreviewImageHeader";

/**
 * Longest edge and JPEG quality of each try, largest first. Inside the wire
 * bound a typical page picture at 320 px and quality 0.5 does not fit, and the
 * old steps fell to 160 or 120 px, drawn blurred at the card's width. The quality is lowered at each edge before the edge is: a larger
 * picture at a lower quality reads sharper than a small one stretched.
 */
export const LINK_PREVIEW_THUMB_STEPS: readonly { edge: number; quality: number }[] = [
  { edge: LINK_PREVIEW_THUMB_MAX_DIMENSION, quality: 0.7 },
  { edge: LINK_PREVIEW_THUMB_MAX_DIMENSION, quality: 0.5 },
  { edge: LINK_PREVIEW_THUMB_MAX_DIMENSION, quality: 0.38 },
  { edge: LINK_PREVIEW_THUMB_MAX_DIMENSION, quality: 0.28 },
  { edge: 280, quality: 0.3 },
  { edge: 240, quality: 0.32 },
  { edge: 200, quality: 0.35 },
  { edge: 160, quality: 0.4 },
  { edge: 120, quality: 0.4 },
];

/**
 * The most pixels a picture may declare before it is decoded. A 2 MiB PNG of one
 * colour can declare a hundred million pixels, and the decoder allocates them
 * all: such a page would take the sender's app down. 24 MP is a large photo.
 */
export const LINK_PREVIEW_IMAGE_MAX_PIXELS = 24_000_000;

export interface LinkPreviewThumb {
  base64: string;
  width: number;
  height: number;
}

export type ThumbOutcome =
  | { kind: "thumb"; thumb: LinkPreviewThumb }
  | { kind: "none"; reason: "unknown_format" | "too_many_pixels" | "over_room" };

/**
 * The picture as a JPEG whose base64 is at most `maxBase64Chars`, or the named
 * reason there is none. A picture that declares a readable header but that this
 * phone cannot decode throws (the caller sends the preview without one, and
 * logs why).
 */
export async function makeLinkPreviewThumb(
  bytes: Uint8Array,
  maxBase64Chars: number,
): Promise<ThumbOutcome> {
  const header = readImageHeader(bytes);
  if (!header || header.width < 1 || header.height < 1) {
    return { kind: "none", reason: "unknown_format" };
  }
  if (header.width * header.height > LINK_PREVIEW_IMAGE_MAX_PIXELS) {
    return { kind: "none", reason: "too_many_pixels" };
  }
  // From memory: the original never touches the disk (a data URI is decoded by
  // the platform's loader, Glide on Android, UIImage on iOS). Every native
  // bitmap is released and every file the manipulator writes is deleted on
  // every exit, a throw included: the plaintext JPEG is not
  // left in the cache directory, and no decoded page picture outlives this call.
  const source = await ImageManipulator.manipulate(
    `data:${header.mediaType};base64,${toBase64(bytes)}`,
  ).renderAsync();
  try {
    const { width, height } = source;
    for (const step of LINK_PREVIEW_THUMB_STEPS) {
      let context = ImageManipulator.manipulate(source);
      // Cap the longer edge; never enlarge.
      if (Math.max(width, height) > step.edge) {
        context =
          width >= height
            ? context.resize({ width: step.edge })
            : context.resize({ height: step.edge });
      }
      const rendered = await context.renderAsync();
      let savedUri: string | null = null;
      try {
        const saved = await rendered.saveAsync({
          format: SaveFormat.JPEG,
          compress: step.quality,
          base64: true,
        });
        savedUri = saved.uri;
        const base64 = saved.base64 ?? "";
        if (base64 === "") throw new Error("the image manipulator returned no bytes");
        if (base64.length <= maxBase64Chars) {
          return { kind: "thumb", thumb: { base64, width: saved.width, height: saved.height } };
        }
      } finally {
        // The manipulator writes its result to a file as well: not ours to keep.
        if (savedUri !== null) await FileSystem.deleteAsync(savedUri, { idempotent: true });
        rendered.release();
      }
    }
  } finally {
    source.release();
  }
  return { kind: "none", reason: "over_room" };
}
