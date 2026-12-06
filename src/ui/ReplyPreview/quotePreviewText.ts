/**
 * The second line of a reply's quote. Pure, so a spec reads it.
 */

import type { Message } from "@/db/types";
import type { ReplyQuote } from "@/presentation/hooks/quotedMessages";

/**
 * The quote's second line. The text a held message OPENED to — never its stored
 * ciphertext, which the old fallback to `encrypted_content` would have drawn —
 * and a line of its own for each thing this device knows short of the text.
 */
export function quotePreviewText(quote: ReplyQuote): string {
  if (quote.kind === "stub") return "Original message";
  if (quote.kind === "deleted") return "Message deleted";
  if (quote.kind === "unopened") return "Message can't be shown here";
  // Not "can't be shown": the history is locked, and the unlock reads it again.
  if (quote.kind === "locked") return "Unlock to read";
  return messagePreviewText(quote.message);
}

function messagePreviewText(originalMessage: Message): string {
  const content = (originalMessage as { decrypted_content?: string }).decrypted_content || "";
  // Truncate if too long
  const displayContent = content.length > 60 ? content.substring(0, 60) + "..." : content;
  switch (originalMessage.content_type) {
    case "IMAGE":
      return displayContent || "📷 Image";
    case "VIDEO":
      return displayContent || "🎬 Video";
    case "AUDIO":
      return "🎤 Voice memo";
    case "FILE":
      return displayContent || "📎 File";
    default:
      return displayContent || "Message";
  }
}
