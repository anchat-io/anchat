/**
 * A link the system opened the app with: what it is, and when it may be opened.
 * Pure: no React Native, no navigation — the decisions are held by specs.
 *
 * An opened link is never a navigation by itself. The app may be signed out,
 * locked, still making its account, or not yet a device of one; a route opened
 * then lands on a screen with no account under it. So the link is RECOGNISED
 * against a closed list (a public group, a friend code), parked in memory
 * (`state/stores/openedLink`), and opened by one host only when the app is the
 * person's to show it in: the same rule a share into the app follows
 * (`features/share/shareIntake`).
 *
 * Nothing here keeps or says the raw address: a group link is kept as its slug, a
 * friend code as the query of its known parameters, and neither is ever logged.
 */

import { FRIEND_QR_PARAMS } from "@/core/use-cases/friends/friendQrParams";
import { validateSlug } from "@/shared/slug";
import { HELD_LINK_MS, type OpenedLink } from "@/state/stores/openedLink";

export { HELD_LINK_MS, type OpenedLink };

/** The schemes the app is registered for (app.config.js: production, development). */
const OWN_SCHEMES = ["anchat", "anchat-dev"] as const;

/** The marker of the iOS share extension's URL (expo-share-intent: `${scheme}://dataUrl=${key}`). */
export const SHARE_URL_MARKER = "dataUrl=";

export type Recognised =
  | OpenedLink
  /** The share extension bringing the app forward: no route, the share host reads it. */
  | { kind: "share" }
  /** Anything else: never routed. */
  | { kind: "unknown" };

function ownScheme(scheme: string): boolean {
  return (OWN_SCHEMES as readonly string[]).includes(scheme.toLowerCase());
}

/** A slug as the group screen reads it, or null when it is not one. */
function slugOf(raw: string): string | null {
  let slug: string;
  try {
    slug = decodeURIComponent(raw).trim().toLowerCase();
  } catch {
    return null;
  }
  return validateSlug(slug) === null ? slug : null;
}

/** The friend code's known parameters, in the order the code writes them; null if none. */
function friendQueryOf(rawQuery: string): string | null {
  const given = new URLSearchParams(rawQuery);
  const kept = new URLSearchParams();
  for (const name of FRIEND_QR_PARAMS) {
    const value = given.get(name);
    if (value !== null) kept.set(name, value);
  }
  const query = kept.toString();
  return query === "" ? null : query;
}

/**
 * What an opened address is. The closed list:
 *   - `anchat(-dev)://g/<slug>` and `https://<link host>/<slug>`: a public group;
 *   - `anchat(-dev)://friend?…`: a friend code, its known parameters only;
 *   - the share extension's marker.
 * Every other address, of the app's own scheme or not, is `unknown`.
 *
 * @param linkHost the deployment's group-link host (`ENV.LINK_HOST`), null when it has none.
 */
export function recogniseOpenedLink(url: string, linkHost: string | null): Recognised {
  if (url.includes(SHARE_URL_MARKER)) return { kind: "share" };
  const match = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(\?[^#]*)?/i.exec(url.trim());
  if (!match) return { kind: "unknown" };
  const scheme = match[1]!.toLowerCase();
  const host = match[2]!.toLowerCase();
  const path = match[3] ?? "";
  const query = (match[4] ?? "").replace(/^\?/, "");

  if (ownScheme(scheme)) {
    if (host === "g") {
      const slug = slugOf(path.replace(/^\/+|\/+$/g, ""));
      return slug ? { kind: "group", slug } : { kind: "unknown" };
    }
    if (host === "friend" && path.replace(/\/+/g, "") === "") {
      const friendQuery = friendQueryOf(query);
      return friendQuery ? { kind: "friend", query: friendQuery } : { kind: "unknown" };
    }
    return { kind: "unknown" };
  }

  // MUTATION: any https host taken — a page of any site opens a group screen.
  if ((scheme === "https" || scheme === "http") && linkHost !== null && host === linkHost) {
    const slug = slugOf(path.replace(/^\/+|\/+$/g, ""));
    return slug ? { kind: "group", slug } : { kind: "unknown" };
  }
  return { kind: "unknown" };
}

/** The in-app route a recognised link opens. */
export function routeOf(link: OpenedLink): string {
  return link.kind === "group" ? `/g/${encodeURIComponent(link.slug)}` : `/friend?${link.query}`;
}

/** The app lock's standing (shared/presenceGate.ts). */
export type LinkLockStanding = "no_lock" | "unlocked" | "locked" | "resolving";

export type LinkHoldReason = "resolving" | "locked" | "not_serving" | "not_placed";

export type LinkVerdict =
  /** Nothing is parked. */
  | { step: "idle" }
  /** Parked; the app is not yet the person's to open it in. */
  | { step: "hold"; why: LinkHoldReason }
  /** Signed out, a teardown not running, not yet told: say an account is needed. */
  | { step: "tell_sign_in" }
  /** Open it. */
  | { step: "open"; link: OpenedLink }
  /** Waited too long: dropped, silently. */
  | { step: "expired" };

export interface LinkFacts {
  held: { link: OpenedLink; heldAt: number; told: boolean } | null;
  lock: LinkLockStanding;
  /** An account is live and this device serves it (`useDeviceServing`). */
  serving: boolean;
  /** The session is signed out (`unauthenticated`), not loading, not mid-onboarding. */
  signedOut: boolean;
  /** A logout, forget, vanish, removal or duress teardown is running. */
  tearingDown: boolean;
  /** The focused screen is one of the account's: not the root index, not the login screen. */
  onAccountScreen: boolean;
  now: number;
}

/**
 * The one decision. The order is the order of the facts, as the share intake's:
 * expired before anything; a teardown says nothing; not knowing the lock is not
 * "unlocked"; a locked app is not "signed out"; signed out is told once; an
 * account that does not yet serve (onboarding, admission, the stack opening)
 * waits in silence.
 */
export function decideOpenedLink(facts: LinkFacts): LinkVerdict {
  const { held } = facts;
  if (!held) return { step: "idle" };
  // MUTATION: no expiry — a link opens hours later, under another account.
  if (facts.now - held.heldAt > HELD_LINK_MS) return { step: "expired" };
  // MUTATION: told during a teardown — the notice appears after a duress wipe.
  if (facts.tearingDown) return { step: "hold", why: "not_serving" };
  if (facts.lock === "resolving") return { step: "hold", why: "resolving" };
  // MUTATION: opened while locked — the group's lookup leaves under the lock.
  if (facts.lock === "locked") return { step: "hold", why: "locked" };
  if (facts.signedOut) {
    return held.told ? { step: "hold", why: "not_serving" } : { step: "tell_sign_in" };
  }
  // MUTATION: opened without `serving` — the preview opens during onboarding.
  if (!facts.serving) return { step: "hold", why: "not_serving" };
  if (!facts.onAccountScreen) return { step: "hold", why: "not_placed" };
  return { step: "open", link: held.link };
}
