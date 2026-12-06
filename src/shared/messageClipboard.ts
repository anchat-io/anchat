/**
 * Copying a message's text to the system clipboard.
 *
 * The clipboard outlives the chat: other apps read it, the keyboard keeps a
 * history of it, iOS hands it to the user's other devices. So a copied message
 * goes on it as a SENSITIVE clip, through our own native method
 * (`setSensitiveString`, modules/anchat-private-keyboard), never through
 * expo-clipboard's `setStringAsync`, which cannot mark a clip:
 *
 * - Android: the clip's description carries EXTRA_IS_SENSITIVE (honoured from
 *   Android 13: no clipboard preview, keyboards asked not to keep it). Android
 *   has no expiry for a clip; the bound passed is ignored there.
 * - iPhone: the clip is `.localOnly` (never on Universal Clipboard) and expires
 *   after `MESSAGE_CLIPBOARD_EXPIRES_MS`, which iOS applies even while the app
 *   is suspended.
 *
 * A copied message STAYS on the clipboard: people copy
 * an address or a number to paste later in another app, and a clear after 60 s
 * took it away before they got there. Nothing here clears it, schedules a clear
 * or reads the clipboard back. The recovery words are a secret and keep their
 * 60 s clear (`secretClipboard.ts`); a message is not one.
 *
 * A build whose native module predates the method throws
 * `SensitiveClipboardMissingError` at the copy: it never falls back to a plain copy.
 *
 * ONLY TEXT THIS DEVICE OPENED. A message with no text (a file, a message that
 * did not open, one still opening) copies NOTHING and says so
 * (`no-text`): it used to copy the row's `encrypted_content`, putting the
 * ciphertext on the clipboard in place of a text that was not there.
 */

/**
 * The iPhone's expiry for a copied message. The native method requires a
 * positive expiry (UIPasteboard `expirationDate`), and a message is meant to stay
 * long enough to be pasted later the same day: 12 hours, so a text copied in the
 * morning is still there in the evening and does not sit on the pasteboard for
 * days. Android ignores it (a clip there has no expiry).
 */
export const MESSAGE_CLIPBOARD_EXPIRES_MS = 12 * 60 * 60 * 1000;

/** What a copy did: the text is on the clipboard, or there was no text to copy. */
export type MessageCopyOutcome = "copied" | "no-text";

export interface MessageClipboard {
  copy(text: string | null | undefined): Promise<MessageCopyOutcome>;
}

export interface MessageClipboardDeps {
  /** The native sensitive write (`setSensitiveString` of anchat-private-keyboard). */
  setSensitiveString(text: string, expiresInMs: number): Promise<void>;
}

export function createMessageClipboard(deps: MessageClipboardDeps): MessageClipboard {
  return {
    async copy(text) {
      if (typeof text !== "string" || text.length === 0) return "no-text";
      await deps.setSensitiveString(text, MESSAGE_CLIPBOARD_EXPIRES_MS);
      return "copied";
    },
  };
}
