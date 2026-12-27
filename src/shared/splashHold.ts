/**
 * The splash screen's hold and its release, for every launch with a screen.
 *
 * Imported for its effect by the root layout (`src/app/_layout.tsx`), at the top of the module:
 * the router evaluates the layout before its first render, so the hold is asked for before the
 * first commit, on every launch path, whatever the app's tree then mounts (the phone store's gate
 * may draw its own screen before anything of the account mounts). Not imported by the bundle's
 * entry: a headless task has no splash to hold. The release is asked for by what is ready to be
 * seen (`useAppInitialization`, `PhoneStoreGate`), and by the deadline below whatever happens.
 */
import * as SplashScreen from "expo-splash-screen";

import { logger } from "@/infrastructure/logger";

/**
 * The splash screen must come down. There is no path where leaving it up is
 * the right answer.
 *
 * On Android `MainActivity` is themed `Theme.App.SplashScreen`, whose
 * `windowSplashScreenBackground` is `#000000`. A splash that is held and never
 * released is therefore a full-screen black window ABOVE the app: nothing is
 * rendered, nothing is touchable, and only a force-kill clears it — which is
 * exactly the black screen people reported.
 *
 * The previous code could reach that state. `preventAutoHideAsync()` is a
 * promise, and `hideSplashScreen` refused to hide while its result was still
 * unknown:
 *
 *     if (splashScreenHidden || !splashScreenReady) return;   // gave up
 *
 * Hide is called from exactly two places, both inside a one-shot memoised
 * `runInitialization()`. So a hide that arrived before that promise settled did
 * not defer — it returned, and nothing ever called again. The hold then landed
 * a moment later and stayed forever.
 *
 * Three changes, and each one alone would have been enough:
 *
 * 1. **Hiding is never conditional on having held.** The old guard failed in the
 *    unsafe direction: unsure whether we own the splash, so leave it up. It is
 *    the wrong way round. Hiding one that was never held throws, and that throw
 *    is already caught and meaningless.
 * 2. **The hold is awaited, not raced.** Ordering is the actual requirement:
 *    hiding before the hold is applied natively lets the hold reassert itself
 *    afterwards. Bounded, so a hold that never settles cannot block the hide it
 *    is supposed to order.
 * 3. **A deadline that owes nothing to the happy path.** Armed at module load,
 *    so it survives an initialisation that throws somewhere unanticipated,
 *    never runs, or never returns. `BootstrapProvider` renders a spinner
 *    underneath, so an early hide reveals a loading screen — strictly better
 *    than a black one.
 *
 * The two log lines say which path ran, so a stranded user's log answers
 * whether this was the cause rather than leaving it a theory.
 */
export const SPLASH_DEADLINE_MS = 10_000;

/**
 * The hold itself, kept as the promise rather than flattened into a flag. Its
 * rejection is deliberately swallowed: failing to HOLD the splash says nothing
 * about whether it needs HIDING, and conflating the two is what stranded it.
 */
const splashHeld: Promise<void> = SplashScreen.preventAutoHideAsync().then(
  () => undefined,
  () => undefined,
);

let splashScreenHidden = false;

/** Takes the splash down, once; every later call does nothing. Never throws. */
export const hideSplashScreen = async (reason: string): Promise<void> => {
  if (splashScreenHidden) return;
  splashScreenHidden = true;

  try {
    // Prefer correct ordering, never depend on it.
    await Promise.race([splashHeld, new Promise<void>(resolve => setTimeout(resolve, 2000))]);
    await SplashScreen.hideAsync();
    logger.info("splash.hidden", { reason });
  } catch (error) {
    // Expected when the splash was never registered or is already gone —
    // "No native splash screen registered", "already been hidden". Logged
    // rather than silenced: if the screen is still black after this line, the
    // splash is not what is holding it, and that is worth knowing.
    logger.warn("splash.hide_failed", {
      reason,
      err: error instanceof Error ? error.message : String(error),
    });
  }
};

// Nothing may leave the splash on screen — not a thrown initialiser, not one
// that never resolves, not a path added later that forgets to call.
setTimeout(() => {
  if (splashScreenHidden) return;
  logger.warn("splash.deadline_fired", { afterMs: SPLASH_DEADLINE_MS });
  void hideSplashScreen("deadline");
}, SPLASH_DEADLINE_MS);
