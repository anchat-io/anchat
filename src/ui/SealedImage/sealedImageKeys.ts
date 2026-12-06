/**
 * What `SealedImage` hands expo-image to name a picture. Pure, so a
 * spec holds it (the test suite renders no JSX).
 *
 * Every mount decrypts to a NEW plaintext name (`plainMedia.plainNameFor`: a
 * release still deleting the last copy must never delete the one a later open
 * wrote), so keyed by the file it is handed, expo-image's memory cache never hit:
 * a bubble that scrolled away and back, or a chat after a jump, decoded every
 * picture again and drew it with its fade — the images flickered. The memory
 * cache and the recycled view are keyed by the SEALED path, which names the
 * picture and not this mount's copy of it.
 */
export function sealedImageKeys(
  sealedUri: string,
  plainUri: string,
): { source: { uri: string; cacheKey: string }; recyclingKey: string } {
  return { source: { uri: plainUri, cacheKey: sealedUri }, recyclingKey: sealedUri };
}
