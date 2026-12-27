/**
 * The wait between two reads of something that may pass later (the phone not unlocked since it
 * started, a stall): doubling from `RETRY_FIRST_MS` up to `RETRY_MAX_MS`, and ended at once by
 * the app coming to the foreground (or by another wake the caller names). One helper for the session's restore (`authStore`) and the
 * phone store's verdict (`phoneStoreVerdict.ts`), so both wait alike.
 */
import { AppState } from "react-native";

/** How long the first wait lasts, and where the backoff starts over after a foreground. */
export const RETRY_FIRST_MS = 500;
/** The longest wait. */
export const RETRY_MAX_MS = 30_000;

/** Something else that ends a wait at once: called with what to run, answers its removal. */
export type NapWake = (wake: () => void) => () => void;

/**
 * Waits `ms`, or less: the app coming to the foreground ends the wait at once (the person just
 * unlocked the phone and opened the app; a read that failed before the first unlock passes now),
 * and so does any of `alsoEndOn` (the phone's unlock, heard while the app is not in front).
 * Answers whether one of them ended it.
 */
export function foregroundNap(ms: number, alsoEndOn: readonly NapWake[] = []): Promise<boolean> {
  return new Promise(resolve => {
    let ended = false;
    const offs: Array<() => void> = [];
    const end = (woken: boolean) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      subscription.remove();
      for (const off of offs) off();
      resolve(woken);
    };
    const timer = setTimeout(() => end(false), ms);
    // MUTATION: the foreground not listened to — up to 30 s of loading after the unlock.
    const subscription = AppState.addEventListener("change", next => {
      if (next === "active") end(true);
    });
    for (const wake of alsoEndOn) {
      const off = wake(() => end(true));
      // A wake that fired while it was being listened to has ended the nap already.
      if (ended) off();
      else offs.push(off);
    }
  });
}

/** The wait after `wait`: from the start again when the foreground ended it, else doubled. */
export function nextRetryWait(wait: number, foreground: boolean): number {
  return foreground ? RETRY_FIRST_MS : Math.min(wait * 2, RETRY_MAX_MS);
}
