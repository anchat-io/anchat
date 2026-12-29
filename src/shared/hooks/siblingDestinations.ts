/**
 * Whether two destinations are items of the SAME kind — the shape a list
 * produces.
 *
 * A plain module, not part of useGuardedRouter, so it can be tested without
 * pulling expo-router into Node. Getting it wrong does not stack a screen: it
 * makes rapid tab switching feel broken, which no green build would catch.
 */

/**
 * Both destinations need a parameter segment and the same depth: "/chat/A" and
 * "/chat/B" are siblings, while "/wallet" and "/wallet/token" are a screen and
 * its child, and "/friends" and "/calls" are two tabs.
 *
 * Identical destinations are NOT siblings — those are the duplicate rule's
 * business, which has its own reasons and its own log line.
 */
export function areSiblingDestinations(a: string, b: string): boolean {
  const as = a.split("/").filter(Boolean);
  const bs = b.split("/").filter(Boolean);
  if (as.length < 2 || bs.length < 2) return false;
  if (as.length !== bs.length) return false;
  return as[0] === bs[0] && a !== b;
}

/**
 * Whether a push to a sibling is the stray second tap on a list, which the guard drops.
 *
 * The sibling rule is for a second tap on the list underneath while the first pushed
 * screen is still going in. A push made BY the screen the last push opened is never that:
 * the person is already on the new screen and chose something on it — a chooser and its
 * own choice ("/friend/add" then "/friend/qr") share a family but are a sequence, not a
 * stray tap. When the pushing screen or the opened one is not known (the hook used outside
 * a screen, or the push not committed yet) the rule stands as before: nothing dropped for
 * a real list double-tap passes, since a list row's push belongs to the list's screen,
 * never to the screen it opened.
 */
export function isStrayListTap(tap: {
  siblings: boolean;
  withinWindow: boolean;
  pusherKey: string | undefined;
  lastTargetKey: string | undefined;
}): boolean {
  if (!tap.siblings || !tap.withinWindow) return false;
  const fromOpenedScreen = tap.pusherKey !== undefined && tap.pusherKey === tap.lastTargetKey;
  return !fromOpenedScreen;
}
