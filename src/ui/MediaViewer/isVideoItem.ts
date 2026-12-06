/**
 * Whether a viewer item is a video, from its mime type: the gallery
 * files a video as a video and names its copy `Video_…mp4` only when it is told
 * so. The viewer's save used to pass `false` for every item, so a video saved
 * from a collage was named and filed as an image.
 */
export function isVideoItem(item: { mimeType?: string | null }): boolean {
  return typeof item.mimeType === "string" && item.mimeType.startsWith("video/");
}
