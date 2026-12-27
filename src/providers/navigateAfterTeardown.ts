/**
 * The one way to /login (or another route) after an account's teardown (F2b).
 *
 * While a logout, a Forget, a Vanish or a duress wipe runs, the session gate
 * (`AuthProvider`) draws its teardown cover ALONE: the app's tree, the
 * expo-router `<Stack>` with it, is unmounted, and React Navigation drops the
 * Stack's state from the root route. A `router.replace` issued in that window
 * cannot reach the Stack; it diverges at expo-router's own root stack, whose
 * REPLACE gives the root route a new key, and the root layout and everything
 * under it (providers, sessions, the account's stack) is built a second time.
 *
 * It is also redundant there: when the cover drops, the tree mounts again, a
 * fresh Stack lands on `index`, and `BaselineScreen` redirects a signed-out
 * session to /login on its own. So while a teardown is up (`authStore`'s
 * logging-out flag, the fact the gate's teardown surfaces are read from), the
 * target is recorded and nothing navigates; the gate, once it shows the app
 * again, applies a recorded target other than /login once
 * (`applyTeardownTarget`). Outside a teardown the Stack is mounted and the
 * replace goes at once.
 *
 * Every site that leaves for /login goes through here; `tests/specs/
 * gate-freeze.test.ts` refuses a direct `router.replace("/login")`.
 */

// The guard layer (useGuardedRouter) dedupes rapid router.PUSH taps
// and works only inside the navigator; a replace after a teardown is neither a
// push nor tap-driven, and the gate that applies a recorded one sits above the
// navigator, so the raw imperative router is the seam here.
// eslint-disable-next-line no-restricted-imports
import { router, type Href } from "expo-router";
import { authStore } from "@/state/stores/authStore";
import { logger } from "@/infrastructure/logger";

/** Where the fresh Stack lands on its own after a teardown (`BaselineScreen`). */
const LANDING: Href = "/login";

/** The target recorded under the running teardown, or null. */
let recorded: Href | null = null;

/** Replace to `href`; under a teardown cover, record it for the gate instead. */
export function navigateAfterTeardown(href: Href): void {
  if (authStore.getIsLoggingOut()) {
    // MUTATION: replace at once — the root stack's REPLACE remounts the whole tree.
    recorded = href;
    logger.info("authGate.navigation_held", { landing: href === LANDING });
    return;
  }
  router.replace(href);
}

/**
 * Record `href` for the gate to apply once it shows the app, whatever cover is up: for a wait
 * whose tree was never shown (the phone-store screen), where a replace has no Stack to reach.
 */
export function holdGateLanding(href: Href): void {
  recorded = href;
  logger.info("authGate.navigation_held", { landing: href === LANDING });
}

/**
 * Called by the gate when it shows the app again: the recorded target, once. /login
 * is where the fresh Stack lands by itself; any other target (the account picker)
 * is replaced to now, from the Stack the gate has just mounted.
 */
export function applyTeardownTarget(): void {
  const target = recorded;
  recorded = null;
  // MUTATION: replace to /login as well — a second REPLACE over the landing's own.
  if (target === null || target === LANDING) return;
  router.replace(target);
}
