/**
 * callDebugGlobals — the call console helper of a development build.
 *
 * `debugCallSignaling()`, run from the debugger console, logs the call
 * signaling's PubSub subscriptions. It is installed on the global object only
 * when `__DEV__`, which the bundler makes `false` in a release bundle: a
 * release build has no such global. GlobalCallOverlay installs it.
 */

/** The one part of the call manager the helper reaches. */
interface CallManagerLike {
  signaling?: { debugSubscriptions?: () => void };
}

/**
 * Puts `debugCallSignaling` on the global object, in a development build only.
 * Returns whether it did.
 */
export function installCallDebugGlobals(getManager: () => unknown): boolean {
  if (!__DEV__) return false;
  (globalThis as Record<string, unknown>).debugCallSignaling = () => {
    try {
      const manager = getManager() as CallManagerLike | null | undefined;
      if (manager) {
        manager.signaling?.debugSubscriptions?.();
      } else {
        // A console helper answers on the console.
        // eslint-disable-next-line no-console
        console.log("[GlobalCallOverlay] CallManager not initialized");
      }
    } catch (e) {
      console.error("[GlobalCallOverlay] debugCallSignaling error:", e);
    }
  };
  return true;
}
