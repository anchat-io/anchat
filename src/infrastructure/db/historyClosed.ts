/**
 * What an account's history vault closing means for the rest of the app (`wireHistoryVault`'s
 * `mediaLocked`, wired by the composition root).
 *
 * The media key is dropped: "locked" for a device lock, "reopening" while the app is behind
 * (what needs it waits for the return, `plainMedia.ts`). And the decrypted
 * text the screens keep goes as `closeDropsDecryptedText` decides (`decryptedText.ts`), at once,
 * before the OS can suspend or freeze the app. So do the sealed uploads of the voice memos no
 * send has taken, with their keys, at every close: a lock and the app behind alike.
 */

import type { HistoryLockReason } from "@/data/crypto/v2/historyVault";
import { closeDropsDecryptedText, dropDecryptedText } from "@/presentation/hooks/decryptedText";
import { holdMediaKeyLocked } from "@/shared/plainMedia";
import { dropUntakenPresealedUploads } from "@/shared/presealedMemos";

export function historyClosed(mediaAccount: string, reason: HistoryLockReason): void {
  holdMediaKeyLocked(mediaAccount, reason === "background" ? "reopening" : "locked");
  if (closeDropsDecryptedText(reason)) dropDecryptedText(reason);
  // The vault closed (a lock, or the app behind): the sealed uploads of memos no send has
  // taken go with their keys (`presealedMemos.ts`); a memo still in the composer is sealed
  // again by its send.
  // MUTATION: a device lock only — the app behind keeps a memo's upload key in memory.
  void dropUntakenPresealedUploads();
}
