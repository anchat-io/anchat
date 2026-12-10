/**
 * What an account's history vault closing means for the rest of the app (`wireHistoryVault`'s
 * `mediaLocked`, wired by the composition root).
 *
 * The media key is dropped: "locked" for a device lock, "reopening" while the app is behind with
 * no background time held (what needs it waits for the return, `plainMedia.ts`). And the decrypted
 * text the screens keep goes as `closeDropsDecryptedText` decides (`decryptedText.ts`), at once,
 * before the OS can suspend or freeze the app.
 */

import type { HistoryLockReason } from "@/data/crypto/v2/historyVault";
import { closeDropsDecryptedText, dropDecryptedText } from "@/presentation/hooks/decryptedText";
import { holdMediaKeyLocked } from "@/shared/plainMedia";

export function historyClosed(mediaAccount: string, reason: HistoryLockReason): void {
  holdMediaKeyLocked(mediaAccount, reason === "background" ? "reopening" : "locked");
  if (closeDropsDecryptedText(reason)) dropDecryptedText(reason);
}
