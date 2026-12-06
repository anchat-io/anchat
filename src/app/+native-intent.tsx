/**
 * Expo Router's hook for URLs the OS opens the app with, before they become routes.
 *
 * The iOS Share Extension (expo-share-intent) finishes by opening
 * `<scheme>://dataUrl=<key>?nonce=<uuid>#media`: an address with no route, and not
 * a navigation at all. The payload is read from the App Group by
 * `ShareIntentHost` (through `useShareIntent`'s own URL listener, which this hook
 * does not affect), never from this URL; the URL only has to bring the app forward.
 *
 *   - Cold start (`initial`): the app has to start somewhere, so it starts at the
 *     home route, as any launch does.
 *   - Warm (the app was running): NOT routed (`null`: Expo Router dispatches
 *     nothing). The app stays on the screen it was on and the picker opens over it.
 *     Routing it to "/" pushed the root index over whatever was open (React
 *     Navigation 7 pushes on NAVIGATE, it does not go back), and that index
 *     replaced itself with a second chat list: an open chat stayed mounted beneath
 *     it, and when the person chose that same chat the picker pushed a second copy
 *     on top while the one beneath took the share (iPhone XR:
 *     the photo was in no strip the person could see). Android never had this: its
 *     share arrives as an intent, with no URL.
 *
 * Every other URL passes through untouched.
 */

/** The marker the extension's URL carries (expo-share-intent: `${scheme}://dataUrl=${key}`). */
const SHARE_URL_MARKER = "dataUrl=";

export function redirectSystemPath({
  path,
  initial,
}: {
  path: string;
  initial: boolean;
}): string | null {
  if (!path.includes(SHARE_URL_MARKER)) return path;
  return initial ? "/" : null;
}
