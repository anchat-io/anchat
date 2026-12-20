/**
 * Expo Router's hook for URLs the OS opens the app with, before they become
 * routes: the one door every outside address passes, cold (`initial`) and warm.
 *
 * No outside address is a navigation. Each is recognised against a closed list
 * (`recogniseOpenedLink`):
 *
 *   - A public group link or a friend code is PARKED in memory
 *     (`state/stores/openedLink`) and opened by `OpenedLinkHost` once the app is
 *     the person's to open it in: App Lock passed, an account live and serving.
 *     Routed here directly, it landed on its screen with no account under it (a
 *     phone with no account yet saw "Couldn't load this group" for ever), and
 *     under the lock.
 *   - The iOS share extension's URL (`<scheme>://dataUrl=<key>?nonce=<uuid>#media`)
 *     only brings the app forward: `ShareIntentHost` reads the payload from the
 *     App Group through `useShareIntent`, which reads this same launch address
 *     after this hook has run, so the native registry keeps it (it is never
 *     cleared for a share).
 *   - Anything else is ignored: no screen of the app is reachable from outside
 *     except through the list. iOS opens any host of the registered scheme, so
 *     without this a web page could open any screen with chosen parameters.
 *
 * Cold, the app has to start somewhere, so it starts at the home route, as any
 * launch does (and the home route sends a signed-out person to the login
 * screen). Warm, nothing is dispatched (`null`): the app stays on the screen it
 * was on. Routing "/" warm pushed the root index over whatever was open (React
 * Navigation 7 pushes on NAVIGATE, it does not go back), and that index replaced
 * itself with a second chat list over an open chat.
 *
 * Synchronous: iOS's cold start uses the return value without awaiting it.
 */

import { Platform } from "react-native";
import * as Linking from "expo-linking";

import { ENV } from "@/config/env";
import { recogniseOpenedLink } from "@/features/links/openedLink";
import { isOpenableLink, receiveOpenedLink } from "@/features/links/openedLinkIntake";
import { logger } from "@/infrastructure/logger";

/**
 * iOS: the launch is delivered once per process. Expo Router asks for the launch
 * address again whenever its root builds a new linking config (a sign-in, a logout,
 * a duress wipe remount the tree), and on iOS that address is the LAST one opened,
 * not the launch's. So the first `initial` call of the process is the launch, and
 * every later one is a re-ask that receives nothing, whatever it carries. After each
 * call the native registry is cleared (`Linking.clearInitialURL`), so it holds no
 * link after hand-over and a re-ask finds nothing.
 *
 * Android: links never reach here. `LinkReceiveActivity` takes them and
 * `useAndroidOpenedLinks` receives them; a link in MainActivity's own intent can only
 * come from an app that started it by name, and is ignored.
 */
let launchSpent = false;

export function redirectSystemPath({
  path,
  initial,
}: {
  path: string;
  initial: boolean;
}): string | null {
  if (Platform.OS === "android") {
    // MUTATION: received on Android — a restored activity brings a link back.
    // Said only for a link (the development client's own address is none).
    if (isOpenableLink(path)) logger.info("link.ignored", { why: "activity_intent" });
  } else if (!initial) {
    receiveOpenedLink(path, "warm");
  } else if (!launchSpent) {
    launchSpent = true;
    receiveOpenedLink(path, "launch");
  } else if (isOpenableLink(path)) {
    // MUTATION: a re-ask received — a link opened or dropped comes back after a logout.
    logger.info("link.ignored", { why: "re_ask" });
  }
  // The native registry holds no link after hand-over. Never cleared for the share
  // extension's address: the share hook reads it from there after this, and a cold
  // share would be lost.
  // MUTATION: cleared for a share — a share into a closed app opens nothing.
  if (Platform.OS !== "android" && recogniseOpenedLink(path, ENV.LINK_HOST).kind !== "share") {
    Linking.clearInitialURL();
  }
  // MUTATION: the path returned for a group link — its screen opens with no account.
  return initial ? "/" : null;
}
