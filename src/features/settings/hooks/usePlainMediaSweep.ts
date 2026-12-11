/**
 * Empty the directory of decrypted media at launch and every time the user
 * returns to the app (plainMedia.ts).
 *
 * A plaintext copy of a picture, memo or document exists only while it is shown:
 * its holder releases it when it unmounts. This is the net under that rule for
 * what a holder never got to release — a process killed while a photo was open, a
 * delete the file system refused — and for the copies handed to another app (the
 * share sheet, an Android viewer), whose reader the app is never told is done.
 *
 * THE CLOSE (Android). The copies the mounted views hold go when the history
 * vaults close, not here: the vault's close sweeps them (`plainMediaVaultsClosed`,
 * called from `historyDrain.ts` at the screen off, a lock and the user leaving).
 * A held excursion (a photo picker, the camera) keeps the vault open, and the
 * pictures on screen with it. With no vault wired (the login picker, which opens
 * each account's avatar with that root's key read on the spot) nothing closes,
 * so the user leaving is the close here (`vaultCloseHeard`). The views open
 * theirs again on the return (`plainMediaReturned`).
 *
 * "The return" is the app's standing coming back to front (`onAppStanding`), not
 * every `active`: an `inactive → active` blip (the control centre, a system alert)
 * and the end of a held excursion leave the app where it was, and a hand-off still
 * being read must not lose its file to it. Files a mounted consumer holds are
 * spared by the foreground sweep itself.
 *
 * Mounted above auth, like the purge retry: the sweep belongs to no session.
 */

import { useEffect } from "react";

import { logger } from "@/infrastructure/logger";
import { vaultCloseHeard } from "@/infrastructure/db/historyDrain";
import { onAppStanding } from "@/infrastructure/lifecycle/appExcursion";
import { plainMediaReturned, plainMediaVaultsClosed, sweepPlainMedia } from "@/shared/plainMedia";

function sweep(when: "launch" | "foreground"): Promise<void> {
  return sweepPlainMedia().then(
    () => undefined,
    err => logger.warn("media.plain_sweep_failed", { when, error: String(err) }),
  );
}

export function usePlainMediaSweep(): void {
  useEffect(() => {
    void sweep("launch");
    return onAppStanding(edge => {
      if (edge === "leave") {
        // No vault wired (the login picker: a root's key read on the spot): nothing closes, so
        // the leave itself is the close. With one wired, its close sweeps (`historyDrain.ts`).
        // MUTATION: left out — the picker's avatars stay on disk with the phone put away.
        // MUTATION: unconditional — a signed-in leave sweeps twice.
        if (!vaultCloseHeard()) plainMediaVaultsClosed("background");
        return;
      }
      // The views reopen after the sweep has read the directory: a copy made
      // meanwhile is not one it lists as nobody's.
      void sweep("foreground").then(plainMediaReturned);
    });
  }, []);
}
