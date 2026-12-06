import { useCallback, useContext } from "react";
import { BiometricAuthContext } from "@/providers/BiometricAuthContext";

/**
 * Run something that hands the screen to another app the user just asked for —
 * a picker, the camera, a document viewer, the share sheet — WITHOUT tripping
 * the background lock on the way back.
 *
 * On Android such a hand-off sends the app to the background, and
 * BiometricAuthContext reads `active → background` as a lock event: returning
 * demanded the PIN after every pick, and after every document opened
 * in its viewer (seen on a phone). The lock fires only on the way OUT,
 * so it is suppressed for the hand-off and released a moment after it settles,
 * which also absorbs the trailing `inactive/active` blip some devices emit.
 *
 * Reads the context directly (not `useBiometricAuth`, which throws), so it is a
 * no-op outside the provider — the onboarding avatar picker, before any gate.
 */
export function useLockSuppressed(): <T>(handOff: () => Promise<T>) => Promise<T> {
  const suppress = useContext(BiometricAuthContext)?.setBackgroundLockSuppressed;
  return useCallback(
    async <T>(handOff: () => Promise<T>): Promise<T> => {
      suppress?.(true);
      try {
        return await handOff();
      } finally {
        if (suppress) setTimeout(() => suppress(false), 1000);
      }
    },
    [suppress],
  );
}
