/**
 * OpenedLinkHost: opens the link the system opened the app with, when the app is
 * the person's to open it in.
 *
 * `+native-intent` parks a recognised link (a public group, a friend code) and
 * routes nothing. This host reads the same facts the share host reads (the App
 * Lock's standing, whether an account serves) plus the session and the focused
 * screen, and asks `decideOpenedLink`:
 *
 *   - open: the link is taken and its screen pushed over where the person is, so
 *     Back returns there;
 *   - hold: nothing drawn, nothing sent (nothing of the app speaks over a lock,
 *     during onboarding or while the device is not yet a device of its account);
 *   - expired: dropped, silently.
 *
 * The signed-out notice is the login screen's (`OpenedLinkNotice`). It draws
 * nothing itself. Frozen or unmounted with the tree under the lock gate; the
 * parked link outlives it.
 */

import { usePathname, useSegments } from "expo-router";
import { useEffect, useSyncExternalStore } from "react";
import { logger } from "@/infrastructure/logger";
import { useBiometricAuth } from "@/providers/BiometricAuthContext";
import { useDeviceServing } from "@/providers/useDeviceServing";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { lockStandingOf } from "@/shared/presenceGate";
import { authStore } from "@/state/stores/authStore";
import { openedLink } from "@/state/stores/openedLink";
import { decideOpenedLink, routeOf } from "./openedLink";

/** The session's status and whether a teardown runs, as one snapshot. */
function useSessionFacts(): { status: string; userId: string | null; tearingDown: boolean } {
  const state = useSyncExternalStore(authStore.subscribe, authStore.getState, authStore.getState);
  const tearingDown = useSyncExternalStore(
    authStore.subscribeLoggingOut,
    authStore.getIsLoggingOut,
    authStore.getIsLoggingOut,
  );
  return { status: state.status, userId: state.userId, tearingDown };
}

/** The focused screen is one of the account's: not the root index, not the login screen. */
export function isAccountScreen(segments: readonly string[]): boolean {
  const first = segments[0];
  return first !== undefined && first !== "login";
}

/** The screen part of a route, without its query: `/g/x`, `/friend`. */
function screenOf(route: string): string {
  return route.split("?")[0]!;
}

export function OpenedLinkHost() {
  // The guarded router, as every screen's: its drop log names the screen only,
  // never a slug or a code (`routeShapeForLog`).
  const router = useGuardedRouter();
  const pathname = usePathname();
  const segments = useSegments();
  const held = useSyncExternalStore(openedLink.subscribe, openedLink.get, openedLink.get);
  const { status, userId, tearingDown } = useSessionFacts();
  const serving = useDeviceServing(userId ?? undefined);
  const { isAuthenticated: unlocked, isResolving, canGate } = useBiometricAuth();
  const lock = lockStandingOf({ resolving: isResolving, holdsLock: canGate, unlocked });

  const verdict = decideOpenedLink({
    held,
    lock,
    serving,
    signedOut: status === "unauthenticated",
    tearingDown,
    onAccountScreen: isAccountScreen(segments),
    now: Date.now(),
  });

  useEffect(() => {
    if (verdict.step === "expired") {
      openedLink.drop();
      logger.info("link.dropped", { reason: "expired" });
      return;
    }
    if (verdict.step !== "open") return;
    const link = openedLink.take();
    if (!link) return;
    // Kind only: never the slug or the code.
    logger.info("link.opened", { kind: link.kind });
    const route = routeOf(link);
    // Already on that screen (the same group, or a friend code's confirm screen):
    // it is replaced, so one copy of the screen shows the newest link.
    if (screenOf(route) === pathname) router.replace(route as never);
    else router.push(route as never);
    // The parked link's time too: a second link parked in the same tick is opened.
  }, [verdict.step, held?.heldAt, router, pathname]);

  // Why a parked link waits, once per change of reason (never what it is).
  const holdWhy = verdict.step === "hold" ? verdict.why : null;
  useEffect(() => {
    if (holdWhy) logger.info("link.held", { why: holdWhy });
  }, [holdWhy, held?.heldAt]);

  return null;
}
