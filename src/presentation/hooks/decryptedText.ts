/**
 * The decrypted text the screens keep in memory, and when it is dropped.
 *
 * What the chat, the chat list, the pinned banner, reply quotes and a conversation search show
 * was opened from the history (`historyVault.ts`). When the vault closes, that text goes too: the
 * caches and what a mounted screen holds in its state. A row then draws as it does before it is
 * opened (the chat's waiting skeleton, an empty preview line) until the vault opens again and the
 * screens read again; only a vault that is really locked makes the list say so.
 *
 * The drop is final: a read already in flight when it happens keeps nothing (`textDroppedSince`
 * with the generation the read began at), so no text comes back after it.
 *
 * `closeDropsDecryptedText` is the ONE place that decides which closes drop it.
 */

import type { HistoryLockReason } from "@/data/crypto/v2/historyVault";
import type { DecryptedMessage } from "./useMessages.types";
import type { ConversationSummary } from "./useSummaries";
import type { PinnedMessageView } from "./usePinnedMessages";

/**
 * Whether a close of the history vault drops the decrypted text held in memory: at a device lock
 * (the screen off, a screensaver, the keyguard, a read that answered locked) and when the app is
 * behind with no background time left, or about to be read again (`background`).
 */
export function closeDropsDecryptedText(reason: HistoryLockReason): boolean {
  switch (reason) {
    case "device":
      return true;
    case "background":
      return true;
  }
}

const droppers = new Set<(reason: HistoryLockReason) => void>();
let generation = 0;

/**
 * Drop with the others (a cache, a mounted screen's state), told why the vault closed. Returns the
 * unsubscribe. A cache registers when its module loads; a screen while it is mounted.
 */
export function onDecryptedTextDropped(drop: (reason: HistoryLockReason) => void): () => void {
  droppers.add(drop);
  return () => {
    droppers.delete(drop);
  };
}

/** Drop every decrypted text held in memory, now; reads in flight keep nothing. */
export function dropDecryptedText(reason: HistoryLockReason): void {
  generation += 1;
  for (const drop of [...droppers]) drop(reason);
}

/** The drops so far: a read takes it when it begins, and asks `textDroppedSince` before it keeps. */
export function decryptedTextGeneration(): number {
  return generation;
}

/** Whether a drop happened since `began` (a read's `decryptedTextGeneration`): it keeps nothing. */
export function textDroppedSince(began: number): boolean {
  return generation !== began;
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
 * turns out locked says so then. At a device lock a row already shown locked stays locked; when the
 * vault is about to be read again (`background`) it shows the empty line too.
 */
export function summariesWithoutText<T extends ConversationSummary>(
  rows: readonly T[],
  reason: HistoryLockReason,
): T[] {
  return rows.map(row =>
    row.previewLocked && reason === "device"
      ? row
      : {
          ...row,
          lastMessageDecrypted: null,
          decryptionFailed: false,
          previewLocked: false,
          previewOpening: row.lastMessage !== null,
        },
  );
}

/** The pinned banner's views with their previews dropped: read again when the vault opens. */
export function pinsWithoutText(views: readonly PinnedMessageView[]): PinnedMessageView[] {
  return views.map(view => ({ ...view, preview: "" }));
}
