/**
 * Empty the directory of decrypted media at launch, when the app goes to the
 * background (Android), and on every return from the background (plainMedia.ts).
 *
 * A plaintext copy of a picture, memo or document exists only while it is shown:
 * its holder releases it when it unmounts. This is the net under that rule for
 * what a holder never got to release — a process killed while a photo was open, a
 * delete the file system refused — and for the copies handed to another app (the
 * share sheet, an Android viewer), whose reader the app is never told is done.
 *
 * INTO THE BACKGROUND (Android). Android gives `plain/` no protection class: a
 * picture left open when the phone is put away is readable from a copy of the
 * app's data while it is locked. So on `→ background` every copy goes, the ones
 * mounted views hold included (nothing is on screen), but a call's
 * picture-in-picture picture and the hand-offs another app may be reading
 * (`sweepPlainMediaForBackground`); the views open theirs again on the return
 * (`plainMediaReturned`). iOS gives every file there `NSFileProtectionComplete`,
 * unreadable once the phone is locked, so it keeps them: the background is where
 * an iPhone rings and plays, and a copy made again at every return is work for
 * nothing the lock does not already hold.
 *
 * "Return from the background" is `background → active`, not every `active`: an
 * `inactive → active` blip (the control centre, a system alert) leaves the app
 * where it was, and a hand-off still being read must not lose its file to it.
 * Files a mounted consumer holds are spared by the foreground sweep itself.
 *
 * Mounted above auth, like the purge retry: the sweep belongs to no session.
 */

import { useEffect } from "react";
import { AppState, Platform, type AppStateStatus } from "react-native";

import { logger } from "@/infrastructure/logger";
import {
  plainMediaReturned,
  sweepPlainMedia,
  sweepPlainMediaForBackground,
} from "@/shared/plainMedia";

function sweep(when: "launch" | "foreground"): Promise<void> {
  return sweepPlainMedia().then(
    () => undefined,
    err => logger.warn("media.plain_sweep_failed", { when, error: String(err) }),
  );
}

function sweepIntoBackground(): void {
  sweepPlainMediaForBackground().then(
    result => logger.info("media.plain_background_sweep", { ...result }),
    err => logger.warn("media.plain_sweep_failed", { when: "background", error: String(err) }),
  );
}

export function usePlainMediaSweep(): void {
  useEffect(() => {
    void sweep("launch");
    let previous: AppStateStatus = AppState.currentState;
    const sub = AppState.addEventListener("change", next => {
      if (next === "background" && previous !== "background" && Platform.OS === "android") {
        sweepIntoBackground();
      }
      if (previous === "background" && next === "active") {
        // The views reopen after the sweep has read the directory: a copy made
        // meanwhile is not one it lists as nobody's.
        void sweep("foreground").then(plainMediaReturned);
      }
      previous = next;
    });
    return () => sub.remove();
  }, []);
}
