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
