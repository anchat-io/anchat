import { useCallback, useContext } from "react";
import { BiometricAuthContext } from "@/providers/BiometricAuthContext";
import { runAppHandOff, type ExcursionKind } from "@/infrastructure/lifecycle/appExcursion";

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
export function useLockSuppressed(): <T>(
  handOff: () => Promise<T>,
  kind?: ExcursionKind,
  opts?: { launch?: boolean },
) => Promise<T> {
  const suppress = useContext(BiometricAuthContext)?.setBackgroundLockSuppressed;
  return useCallback(
    async <T>(
      handOff: () => Promise<T>,
      kind: ExcursionKind = "picker",
      opts: { launch?: boolean } = {},
    ): Promise<T> => {
      suppress?.(true);
      try {
        // The app's own excursion: the history vault stays open until the user is back
        // (`appExcursion.ts`), so the return draws what it drew, never skeletons. A launch
        // (`opts.launch`: a link opened in another app) answers before the app leaves.
        return await runAppHandOff(kind, handOff, opts);
      } finally {
        if (suppress) setTimeout(() => suppress(false), 1000);
      }
    },
    [suppress],
  );
}
