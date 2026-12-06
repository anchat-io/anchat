/**
 * getFileIcon — maps a mime type to an SF Symbol / IconSymbol name for document
 * attachments. Shared by DocumentBubble (sent message) and MultiAttachmentPreview
 * (input preview) so the file icon is consistent across both surfaces.
 */
export function getFileIcon(mimeType: string | null | undefined) {
  const m = (mimeType ?? "").toLowerCase();
  if (m.includes("pdf")) return "doc.fill";
  if (m.includes("word") || m.includes("document")) return "doc.text.fill";
  if (m.includes("excel") || m.includes("spreadsheet")) return "tablecells.fill";
  if (m.includes("powerpoint") || m.includes("presentation")) return "rectangle.stack.fill";
  if (m.includes("text")) return "doc.plaintext.fill";
  if (m.includes("zip") || m.includes("archive")) return "archivebox.fill";
  if (m.includes("image")) return "photo.fill";
  if (m.includes("audio")) return "waveform";
  if (m.includes("video")) return "video.fill";
  return "doc.fill";
}
