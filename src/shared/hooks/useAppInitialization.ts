// App initialization hook
import { createContext, useContext, useEffect, useState, ReactNode } from "react";
import * as SystemUI from "expo-system-ui";
import { getConnectionLayer } from "@/infrastructure/sync/connection";
import { SDK_CONFIG } from "@/infrastructure/sdk/config";
import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";
import { hideSplashScreen } from "@/shared/splashHold";

const APP_SCHEMA_VERSION = "2.0";
const SCHEMA_VERSION_KEY = "@anchat_schema_version";

async function checkAndMigrateVersion(): Promise<boolean> {
  try {
    const currentVersion = await phoneStorage.getItem(SCHEMA_VERSION_KEY);
    if (currentVersion !== APP_SCHEMA_VERSION) {
      await phoneStorage.setItem(SCHEMA_VERSION_KEY, APP_SCHEMA_VERSION);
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
