/**
 * The group slug of a link tapped INSIDE the app (a link in a message), so it
 * opens the group screen instead of leaving the app.
 *
 * One parser for both doors: this reads a tapped link with the same recogniser
 * the system's door (`+native-intent`) uses, so a link behaves the same whether
 * it is tapped in a chat or opened from outside.
 *
 *   anchat://g/{slug}, anchat-dev://g/{slug}   (custom scheme)
 *   https://<link host>/{slug}                 (ENV.LINK_HOST)
 */

import { ENV } from "@/config/env";
import { recogniseOpenedLink } from "@/features/links/openedLink";

/** The slug of a group link, lower-cased and valid, or null for any other link. */
export function extractGroupSlugFromUrl(url: string): string | null {
  const recognised = recogniseOpenedLink(url, ENV.LINK_HOST);
  return recognised.kind === "group" ? recognised.slug : null;
}
