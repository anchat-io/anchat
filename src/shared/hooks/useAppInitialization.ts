// App initialization hook
import { createContext, useContext, useEffect, useState, ReactNode } from "react";
import * as SplashScreen from "expo-splash-screen";
import * as SystemUI from "expo-system-ui";
import { getConnectionLayer } from "@/infrastructure/sync/connection";
import { SDK_CONFIG } from "@/infrastructure/sdk/config";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { logger } from "@/infrastructure/logger";

const APP_SCHEMA_VERSION = "2.0";
const SCHEMA_VERSION_KEY = "@anchat_schema_version";

async function checkAndMigrateVersion(): Promise<boolean> {
  try {
    const currentVersion = await AsyncStorage.getItem(SCHEMA_VERSION_KEY);
    if (currentVersion !== APP_SCHEMA_VERSION) {
      await AsyncStorage.setItem(SCHEMA_VERSION_KEY, APP_SCHEMA_VERSION);
      return true;
    }
    return false;
  } catch (error) {
    console.error("[useAppInitialization] schema version check failed:", error);
    return false;
  }
}

// Set root view background color immediately to prevent white flash
SystemUI.setBackgroundColorAsync("#000000").catch(() => {});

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
const SPLASH_DEADLINE_MS = 10_000;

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

const hideSplashScreen = async (reason: string) => {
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

// Singleton state to prevent duplicate initialization
let initializationPromise: Promise<void> | null = null;
const sharedState = {
  dbReady: false,
  error: null as Error | null,
};
const listeners = new Set<() => void>();

const notifyListeners = () => {
  listeners.forEach(listener => listener());
};

const runInitialization = async () => {
  if (initializationPromise) return initializationPromise;

  initializationPromise = (async () => {
    const initialize = async (retries = 3): Promise<void> => {
      const timings: Record<string, number> = {};

      try {
        // 1. Initialize ConnectionLayer (manages gateway selection)
        const connectionStart = performance.now();
        const connectionLayer = getConnectionLayer();
        await connectionLayer.initialize();
        timings.connectionInit = performance.now() - connectionStart;
        console.log(`[App] ConnectionLayer initialized in ${timings.connectionInit.toFixed(2)}ms`);

        // 2. Check orchestrator version
        const versionStart = performance.now();
        await checkAndMigrateVersion();
        timings.versionCheck = performance.now() - versionStart;

        // 3. Local-first infra is bootstrapped per-user by
        // `useLocalFirstBootstrap` once auth resolves — nothing to do here.

        // Server-side schema is provisioned out-of-band via `pnpm db:migrate:*`
        // (see db/migrations/README.md). The local expo-sqlite cache applies
        // its own migrations inside LocalDatabase.initialize().

        sharedState.dbReady = true;
        notifyListeners();
        void hideSplashScreen("init_ok");
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));

        // Quietly retry on network errors during startup
        if (error.message.includes("Network request failed") && retries > 0) {
          const delay = 2000 + (3 - retries) * 1000;
          console.debug(`[App] Gateway not ready, retrying in ${delay}ms... (${retries} left)`);
          await new Promise(resolve => setTimeout(resolve, delay));
          return initialize(retries - 1);
        }

        console.error("[App] Initialization critical failure:", error);

        if (error.message.includes("Network request failed")) {
          console.error("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
          console.error("GATEWAY CONNECTION FAILED");
          console.error("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
          console.error("");
          console.error("The app requires the Orama Network gateway to be running.");
          console.error("");
          console.error("To start the gateway:");
          console.error("  1. Navigate to the gateway directory");
          console.error("  2. Run: pnpm dev (or npm run dev)");
          console.error("  3. Ensure it's running on http://localhost:6001");
          console.error("");
          console.error("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
        }

        sharedState.error = error;
        sharedState.dbReady = true;
        notifyListeners();
        void hideSplashScreen("init_failed");
      }
    };

    await initialize();
  })();

  return initializationPromise;
};

/**
 * Hook to access app initialization state
 *
 * OPTIMIZATION: Uses singleton pattern to prevent duplicate initialization
 * when the hook is called from multiple components. The initialization only
 * runs once, and all consumers share the same state.
 */
export function useAppInitialization() {
  const [, forceUpdate] = useState({});

  useEffect(() => {
    // Subscribe to state changes
    const listener = () => forceUpdate({});
    listeners.add(listener);

    // Start initialization if not already started
    runInitialization();

    return () => {
      listeners.delete(listener);
    };
  }, []);

  return { dbReady: sharedState.dbReady, error: sharedState.error };
}
