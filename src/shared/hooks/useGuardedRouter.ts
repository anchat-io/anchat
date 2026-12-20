/**
 * useGuardedRouter — drop-in replacement for expo-router's useRouter that
 * dedupes rapid duplicate pushes.
 *
 * The app navigates exclusively with router.push (stack semantics: every call
 * pushes). A fast double-tap on any row/button therefore stacked the same
 * screen twice (chat rows, settings rows, call rows, banners —
 * 52 push sites across 37 files). Guarding every onPress individually (the old
 * ChatHeader useTapGuard approach) leaves the next call site unprotected, so
 * the guard lives at the navigation layer instead: one place, every site,
 * including duplicate pushes that originate from DIFFERENT elements.
 *
 * A duplicate (same destination as the last accepted push) is dropped when
 * EITHER:
 *  - it arrives within the time window (covers the rare deferred-dispatch
 *    case where the target key below could not be captured), OR
 *  - the currently focused route IS the route that push created
 *    (lastTargetRouteKey): a heavy first mount can block the JS thread far
 *    past any time window and deliver queued taps late — wall-clock is a bad
 *    proxy for "still settling"; being demonstrably on (or mid-mount into)
 *    the pushed screen is the truth. Conversely, anywhere else — back on the
 *    origin via gesture/hardware back, jumped to another tab by Android's
 *    firstRoute back behavior, a fresh navigation container after the
 *    activity was recreated — the same destination is legitimate again and
 *    passes.
 *
 * A push to a SIBLING destination — same screen family, different item, like
 * /chat/A then /chat/B — is dropped inside the same window too.
 * Tapping
 * two or three chat rows in quick succession opened two or three screens on top
 * of each other: different destinations, so the duplicate rule above passed
 * every one of them, and the reader landed in a stack they never asked for.
 * Nobody means "open three chats"; the second tap is impatience with the first.
 *
 * SIBLINGS ONLY, and that is what keeps it safe. A list produces taps on items
 * of one kind, so the stray-tap case is always same-family — while everything
 * legitimate is not: switching tabs (/friends → /calls), drilling down
 * (/wallet → /wallet/token), or opening a profile from a chat. The tab bar
 * pushes through this same router, so a blanket rule on "different destination"
 * would have made rapid tab switching feel broken.
 *
 * It is the SAME window as the duplicate rule, and one window is the point: a
 * burst of taps is spread over hundreds of milliseconds, and a shorter one
 * caught the second tap and let the third through — three taps opened two
 * screens. The window runs from the last ACCEPTED push (a dropped one does not
 * re-arm it), so it covers the whole burst rather than restarting on each tap.
 *
 * It fails OPEN: the failure directions are not symmetric. A missed drop stacks
 * a screen the user can back out of; a stuck guard leaves them unable to
 * navigate at all. Any accepted push re-arms the slot, and the guarded exits
 * clear it outright, so backing out and opening something else is immediate. The guarded back/replace/dismiss* clear the window so a
 * back-and-immediate-reopen never waits out the time window; unguarded exits
 * (gesture/hardware back) are covered by the target check, which stops
 * matching the moment the pushed screen loses focus.
 *
 * The slot is module-level on purpose: per-instance refs cannot dedupe
 * across elements or across screen remounts.
 */
import { useMemo } from "react";
// eslint-disable-next-line no-restricted-imports -- the one allowed useRouter import: this IS the guard layer
import { useRouter, useNavigationContainerRef, type ImperativeRouter } from "expo-router";
import { logger } from "@/infrastructure/logger";
import { areSiblingDestinations } from "./siblingDestinations";

// Only load-bearing when the target key could not be captured (deferred
// dispatch): both taps of a congestion burst unblock together with a small
// spread, well inside this window.
// Also how long ANY push blocks the next one — see the header. Wide enough to
// swallow a burst of taps on a list; backing out clears it outright, so it is
// never felt.
const PUSH_WINDOW_MS = 800;

let lastPushKey = "";
let lastPushPath = "";
let lastPushAt = 0;
let lastTargetRouteKey: string | undefined;

// String and object forms of the same logical route produce different keys
// (as do different param orders) — that is fail-open: a missed dedupe, never
// a wrong drop. Call sites that push the same route already use identical
// param order (verified for the call/rejoin sites); a double-tap always hits
// one call site, so the bug class this guards is covered regardless.
function hrefKey(href: Parameters<ImperativeRouter["push"]>[0]): string {
  return typeof href === "string" ? href : JSON.stringify(href);
}

// The pathname of a live navigation route, reconstructed from its route pattern
// (e.g. "group/[id]") + params — so "group/[id]" with { id: "X" } → "/group/X".
function routePathname(route: { name: string; params?: object }): string {
  const params = (route.params ?? {}) as Record<string, unknown>;
  const segments = route.name.split("/").map(seg => {
    const dynamic = seg.match(/^\[(?:\.\.\.)?([^\]]+)\]$/);
    if (dynamic) return String(params[dynamic[1]] ?? "");
    return seg;
  });
  return "/" + segments.filter(Boolean).join("/");
}

// The pathname of a string href, with any query string dropped: the query never
// changes WHICH screen it is, only its inputs — "/profile/X?fromConversation=Y"
// and "/profile/X" are the same destination for dedup purposes.
function hrefPathname(href: string): string {
  const noQuery = href.split("?")[0];
  return noQuery.startsWith("/") ? noQuery : "/" + noQuery;
}

/**
 * Which screen a route is, for the log: its first segment, every segment after it
 * a placeholder, no query. A route carries a group's slug, a chat's or a person's
 * id, or a friend code's secret in its query; none of it is the log's to keep.
 */
export function routeShapeForLog(href: string): string {
  const [first, ...rest] = hrefPathname(href).split("/").filter(Boolean);
  if (first === undefined) return "/";
  return "/" + [first, ...rest.map(() => ":")].join("/");
}

/**
 * The focused route as the navigation store holds it. expo-router (57) types its
 * container ref by `ReactNavigation.RootParamList`, which it declares empty (the
 * app's routes are typed by href), so the ref's own route type is `never`; this
 * names the fields read here.
 */
type FocusedRoute = { key: string; name: string; params?: object };

function focusedRoute(
  navRef: ReturnType<typeof useNavigationContainerRef>,
): FocusedRoute | undefined {
  return navRef.isReady() ? (navRef.getCurrentRoute() as FocusedRoute | undefined) : undefined;
}

function clearWindow(): void {
  lastPushKey = "";
  lastPushPath = "";
  lastPushAt = 0;
  lastTargetRouteKey = undefined;
}

export function useGuardedRouter(): ImperativeRouter {
  const router = useRouter();
  // Stable ref to the root navigation container; getCurrentRoute() reads the
  // navigation store imperatively (updated synchronously at dispatch — no
  // subscription, no re-renders).
  const navRef = useNavigationContainerRef();

  return useMemo(
    () => ({
      ...router,
      push: ((href, options) => {
        const key = hrefKey(href);
        const now = Date.now();
        const currentRoute = focusedRoute(navRef);
        const beforeKey = currentRoute?.key;
        // Timing-independent dedup: if the live current route already IS the
        // destination, this push is a duplicate — either a fast double-tap or an
        // impatient re-tap while the (slow) target screen is still transitioning
        // in. react-navigation commits the pushed route the instant push
        // dispatches, well before the animation finishes, so the live route is
        // the truth here — no wall-clock window, and no reliance on a key
        // captured from the prior push (which is undefined whenever the store
        // hadn't yet reflected that push). Pushing a screen identical to the one
        // already focused is never a desired outcome, so dropping it is always
        // correct.
        if (currentRoute && typeof href === "string") {
          if (routePathname(currentRoute) === hrefPathname(href)) {
            // Diagnostic: surface every drop so an unexpectedly-swallowed
            // push (e.g. a group-search that felt laggy) is visible in the log ring
            // buffer with the exact reason + the routes involved.
            logger.info("nav.push_dropped", {
              reason: "already_at_destination",
              href: routeShapeForLog(href),
              current: currentRoute.name,
            });
            return;
          }
        }
        // A sibling of the destination just pushed, arriving while that one is
        // still going in — a second tap on the same list. The touch-reveal
        // covers are untouched by this: they intercept the tap long before it
        // reaches a router, and a push that never happens is one this never
        // sees.
        const path = typeof href === "string" ? hrefPathname(href) : "";
        if (
          path &&
          lastPushPath &&
          now - lastPushAt < PUSH_WINDOW_MS &&
          areSiblingDestinations(lastPushPath, path)
        ) {
          logger.info("nav.push_dropped", {
            reason: "sibling_mid_transition",
            href: routeShapeForLog(path),
            previous: routeShapeForLog(lastPushPath),
            age_ms: now - lastPushAt,
          });
          return;
        }
        if (key === lastPushKey) {
          const withinWindow = now - lastPushAt < PUSH_WINDOW_MS;
          const onPushedScreen =
            lastTargetRouteKey !== undefined && beforeKey === lastTargetRouteKey;
          if (withinWindow || onPushedScreen) {
            logger.info("nav.push_dropped", {
              reason: withinWindow ? "within_window" : "on_pushed_screen",
              href: typeof href === "string" ? routeShapeForLog(href) : "object",
              age_ms: now - lastPushAt,
            });
            return;
          }
        }
        lastPushKey = key;
        lastPushPath = path;
        lastPushAt = now;
        router.push(href, options);
        // react-navigation v7 updates its store synchronously at dispatch, so
        // the pushed screen's key is readable here. If dispatch was deferred
        // (navigator not ready yet) this reads back the pre-push route —
        // store undefined instead and degrade to the time window (fail-open).
        const afterKey = focusedRoute(navRef)?.key;
        lastTargetRouteKey =
          afterKey !== undefined && afterKey !== beforeKey ? afterKey : undefined;
      }) as ImperativeRouter["push"],
      back: (() => {
        clearWindow();
        router.back();
      }) as ImperativeRouter["back"],
      replace: ((href, options) => {
        clearWindow();
        router.replace(href, options);
      }) as ImperativeRouter["replace"],
      dismiss: (count => {
        clearWindow();
        router.dismiss(count);
      }) as ImperativeRouter["dismiss"],
      dismissAll: (() => {
        clearWindow();
        router.dismissAll();
      }) as ImperativeRouter["dismissAll"],
      dismissTo: ((href, options) => {
        clearWindow();
        router.dismissTo(href, options);
      }) as ImperativeRouter["dismissTo"],
    }),
    [router, navRef],
  );
}
