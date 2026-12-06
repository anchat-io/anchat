/**
 * Copying a secret (the 12 recovery words) to the clipboard, and taking it back. The clipboard outlives the screen and is readable by other
 * apps and the keyboard's history, so a copied phrase is wiped 60 s later and
 * when the screen goes away, but only while the clipboard still holds exactly
 * that text: something the person copied since is theirs and is left alone.
 *
 * One helper for both places that copy the phrase (Settings reveal, signup
 * words), so the rule is stated once.
 */

import { logger } from "@/infrastructure/logger";

export const SECRET_CLIPBOARD_CLEAR_MS = 60_000;

export interface ClipboardLike {
  getStringAsync(): Promise<string>;
  setStringAsync(text: string): Promise<unknown>;
}

export interface SecretClipboard {
  /** Put `text` on the clipboard and schedule its removal. */
  copy(text: string): Promise<void>;
  /** Remove the copied text now if the clipboard still holds it. Resolves once decided. */
  clearNow(): Promise<void>;
  /** Drop the pending removal without touching the clipboard (nothing was copied). */
  dispose(): void;
}

export function createSecretClipboard(
  clipboard: ClipboardLike,
  clearAfterMs: number = SECRET_CLIPBOARD_CLEAR_MS,
): SecretClipboard {
  let held: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const stopTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const clearNow = async (): Promise<void> => {
    stopTimer();
    const text = held;
    held = null;
    if (text === null) return;
    const current = await clipboard.getStringAsync();
    if (current === text) {
      await clipboard.setStringAsync("");
    }
  };

  return {
    async copy(text: string): Promise<void> {
      // A second copy replaces the first: the first text is no longer ours to wipe.
      stopTimer();
      await clipboard.setStringAsync(text);
      held = text;
      timer = setTimeout(() => {
        clearNow().catch(err =>
          logger.warn("secretClipboard.clear_failed", { error: String(err) }),
        );
      }, clearAfterMs);
    },
    clearNow,
    dispose: stopTimer,
  };
}
