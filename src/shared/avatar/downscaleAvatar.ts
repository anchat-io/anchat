/**
 * Downscale a picked image before it is uploaded as an avatar.
 *
 * The picker was returning whatever the camera produced — device logs
 * showed avatars of 311KB and 223KB being fetched for a view that
 * renders them at 168x168, alongside `HTTP_504` timeouts from the storage
 * gateway while eleven of them downloaded at once. Roughly 10-20x more bytes
 * than the display needs, multiplying every download, decrypt and cache write
 * that follows.
 *
 * `AVATAR_MAX_DIMENSION` is 512 rather than the 168 actually rendered: avatars
 * are also shown full-screen in the viewer, and 512 covers a 3x display there
 * while still being a fraction of an unbounded camera image.
 *
 * Saving as JPEG is deliberate and separate from the resize — it normalises
 * PNG screenshots, which carry no benefit at avatar sizes and are frequently
 * several times larger than the equivalent JPEG.
 *
 * Failures throw. Returning the original on error would silently restore the
 * exact behaviour this exists to prevent, and every call site already reports
 * a picker failure to the user.
 */

import { ImageManipulator, SaveFormat } from "expo-image-manipulator";

/** Longest edge of a stored avatar, in pixels. */
const AVATAR_MAX_DIMENSION = 512;

/** JPEG quality for the stored avatar (0-1). */
const AVATAR_COMPRESS = 0.85;

interface PickedImage {
  uri: string;
  width: number;
  height: number;
}

/**
 * Resize (never upscale) and recompress a picked image, returning the URI of
 * the result. Pass the asset straight from the image picker — it carries the
 * dimensions needed to decide which edge to cap.
 */
export async function downscaleAvatar(asset: PickedImage): Promise<string> {
  const { uri, width, height } = asset;
  let context = ImageManipulator.manipulate(uri);

  // Cap the LONGER edge so the aspect ratio survives, and only when the image
  // actually exceeds the cap — `resize` would otherwise upscale a small avatar
  // into a bigger file for no gain. Dimensions can be absent for a degenerate
  // asset; that image still gets the JPEG recompression below.
  const longest = Math.max(width || 0, height || 0);
  if (longest > AVATAR_MAX_DIMENSION) {
    context =
      width >= height
        ? context.resize({ width: AVATAR_MAX_DIMENSION })
        : context.resize({ height: AVATAR_MAX_DIMENSION });
  }

  const rendered = await context.renderAsync();
  const result = await rendered.saveAsync({
    compress: AVATAR_COMPRESS,
    format: SaveFormat.JPEG,
  });
  return result.uri;
}
