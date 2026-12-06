/**
 * "Locked" in the render path.
 *
 * What the phone keeps of its history opens only while the device is unlocked
 * (`historyVault.ts`). A render that runs before the vault has opened — the screen
 * drawn in the moment between the unlock and the vault's read of its key — gets
 * `HistoryLockedError` from every open. That is a fact of its own: not "unable to
 * decrypt" (nothing is wrong with the row), not a key on its way. Each render hook
 * that opens history names it (`isHistoryLocked`), draws the row as waiting, logs at
 * debug, and reads its whole window again when the vault opens
 * (`HISTORY_UNLOCKED_TOPIC` on the infra emitter: the drift safety net's full read).
 */

import { HistoryLockedError } from "@/data/crypto/v2/historyVault";

/**
 * Emitted on the infra emitter after the account's history vault opened (the
 * composition root forwards `HistoryVault.onUnlocked`). Payload-less: every
 * listener does a full read.
 */
export const HISTORY_UNLOCKED_TOPIC = "history_unlocked";

/**
 * Emitted on the infra emitter after the account's history vault closed (the device
 * locked; the composition root forwards `HistoryVault.onLocked`). Payload-less for its
 * listeners: what they listed can no longer be opened.
 */
export const HISTORY_LOCKED_TOPIC = "history_locked";

/** Whether an open failed only because the history is locked. */
export function isHistoryLocked(err: unknown): err is HistoryLockedError {
  return err instanceof HistoryLockedError;
}
