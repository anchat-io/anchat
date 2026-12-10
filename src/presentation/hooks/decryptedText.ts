/**
 * The decrypted text the screens keep in memory, and when it is dropped.
 *
 * What the chat and the chat list show was opened from the history (`historyVault.ts`). When the
 * vault closes, that text goes too: the caches (`clearMessageCaches`, the chat list's previews)
 * and what a mounted chat or list holds in its state. A row then draws as it does before it is
 * opened (the chat's waiting skeleton, an empty preview line) until the vault opens again and the
 * screens read again; only a vault that is really locked makes the list say so.
 *
 * `closeDropsDecryptedText` is the ONE place that decides which closes drop it.
 */

import type { HistoryLockReason } from "@/data/crypto/v2/historyVault";
import type { DecryptedMessage } from "./useMessages.types";
import type { ConversationSummary } from "./useSummaries";

/**
 * Whether a close of the history vault drops the decrypted text held in memory: at a device lock
 * (the screen off, a screensaver, the keyguard, a read that answered locked) and when the app is
 * behind with no background time left (`background`).
 */
export function closeDropsDecryptedText(reason: HistoryLockReason): boolean {
  switch (reason) {
    case "device":
      return true;
    case "background":
      return true;
  }
}

const droppers = new Set<() => void>();

/**
 * Drop with the others (a cache, a mounted screen's state). Returns the unsubscribe. A cache
 * registers when its module loads; a screen while it is mounted.
 */
export function onDecryptedTextDropped(drop: () => void): () => void {
  droppers.add(drop);
  return () => {
    droppers.delete(drop);
  };
}

/** Drop every decrypted text held in memory, now. */
export function dropDecryptedText(): void {
  for (const drop of [...droppers]) drop();
}

/**
 * A mounted chat's rows with their decrypted text dropped: drawn as waiting (`decrypt_locked`, the
 * skeleton), read again when the vault opens. A server notice with no ciphertext (encryption
 * version 0) carries no history and stays.
 */
export function messagesWithoutText<T extends DecryptedMessage>(rows: readonly T[]): T[] {
  return rows.map(row =>
    row.content_type === "SYSTEM" && row.encryption_version === 0
      ? row
      : {
          ...row,
          decrypted_content: "",
          linkPreview: undefined,
          decrypt_locked: true,
        },
  );
}

/**
 * The chat list's rows with their previews dropped: an empty preview line while the vault opens
 * again (`previewOpening`), never "locked" — the list reads again at the opening, and a vault that
 * turns out locked says so then. A row already shown locked stays locked.
 */
export function summariesWithoutText<T extends ConversationSummary>(rows: readonly T[]): T[] {
  return rows.map(row =>
    row.previewLocked
      ? row
      : {
          ...row,
          lastMessageDecrypted: null,
          decryptionFailed: false,
          previewOpening: row.lastMessage !== null,
        },
  );
}
