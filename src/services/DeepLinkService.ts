/**
 * DeepLinkService
 *
 * Parses incoming deep links and routes them to the right screen.
 *
 * Supported URL formats:
 *   anchat://g/{slug}              (custom scheme — works without a configured domain)
 *   https://<link host>/{slug}     (universal link / Android App Link; ENV.LINK_HOST)
 *
 * Behaviour:
 *   - If the slug resolves to a public group AND the user is already a member,
 *     navigate straight to the chat.
 *   - Otherwise, navigate to the group preview screen so they can request to join.
 *   - If the slug doesn't resolve, show a friendly error.
 */

import * as Linking from "expo-linking";
import { ENV } from "@/config/env";

interface DeepLinkRouter {
  push: (path: string) => void;
  replace: (path: string) => void;
}

/**
 * Extract a group slug from a parsed deep link URL.
 * Returns null if the URL is not a group invite link.
 */
export function extractGroupSlugFromUrl(url: string): string | null {
  try {
    const parsed = Linking.parse(url);

    // anchat://g/{slug} — accept the dev scheme too: app.config.js registers
    // `anchat-dev` for development builds and `anchat` for production, so deep
    // links are testable on dev builds and correct in prod.
    if (
      (parsed.scheme === "anchat" || parsed.scheme === "anchat-dev") &&
      parsed.hostname === "g" &&
      parsed.path
    ) {
      return parsed.path.replace(/^\/+/, "");
    }

    // https://<link host>/{slug} (the deployment's, ENV.LINK_HOST)
    if (
      ENV.LINK_HOST !== null &&
      (parsed.scheme === "https" || parsed.scheme === "http") &&
      parsed.hostname === ENV.LINK_HOST &&
      parsed.path
    ) {
      return parsed.path.replace(/^\/+/, "");
    }
  } catch (err) {
    console.warn("[DeepLinkService] Failed to parse URL:", url, err);
  }
  return null;
}

/**
 * Handle an incoming deep link URL.
 *
 * @param url - the raw URL string the OS handed to us
 * @param userId - current authenticated user (used to check membership)
 * @param router - navigation interface (typically the expo-router useRouter() result)
 */
export async function handleDeepLink(
  url: string,
  userId: string,
  router: DeepLinkRouter,
): Promise<void> {
  void userId; // membership resolution happens inside the /g/[slug] route
  const slug = extractGroupSlugFromUrl(url);
  if (!slug) {
    // Not a group link — let other handlers (e.g. wallet callbacks) deal with it.
    return;
  }

  // Custom-scheme group links (anchat://g/<slug>, anchat-dev://g/<slug>) are
  // mapped by expo-router straight to the real /g/[slug] route, which resolves
  // the slug + routes to chat/preview itself — skip here to avoid double nav.
  if (/^anchat(-dev)?:\/\//i.test(url)) return;

  // The https form (https://<link host>/<slug>) isn't a file route, so it lands
  // on +not-found, which now self-redirects to /g/[slug] off Linking.useURL()
  // (the primary, fast recovery). This is a defense-in-depth fallback — REPLACE,
  // not push, so +not-found never stays in the back-stack (back from the group
  // must not return to "page not found"). Replacing to the SAME /g/<slug> the
  // screen already shows is a no-op, so this can't cause a double-fetch.
  router.replace(`/g/${encodeURIComponent(slug)}`);
}
