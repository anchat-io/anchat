/**
 * useLinkHandler Hook
 * Handles link detection with a Tor Browser hand-off on BOTH platforms.
 * - Web URLs: offers Tor Browser (hides the user's IP from the site) or the
 *   default browser (does not).
 * - App URLs (app schemes such as mailto:): Opens directly in respective apps
 *
 * WHY A HAND-OFF AND NOT AN IN-APP BROWSER:
 * The strongest privacy we can offer today is to not carry the traffic at all.
 * Tor hides the user's IP from the destination AND from our own gateway,
 * because the request never touches us. The in-app options — a sanitized
 * "safe reader" over the gateway proxy, and later a properly proxied WebView —
 * would complement this, not replace it.
 *
 * This replaces an iOS-only hand-off to a third-party anonymity browser that is
 * a fork of the Tor browser below, with far less maturity and no Android build.
 * Android previously had no private option at all.
 */

import { beginAppExcursion } from "@/infrastructure/lifecycle/appExcursion";
import { useCallback, useRef } from "react";
import { Linking, Platform } from "react-native";
import { showAlert } from "@/shared/alert";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { extractUrls, isValidUrl, normalizeUrl } from "@/shared/proxyClient";
import {
  classifyLink,
  destinationLine,
  refusalMessage,
  type LinkDestination,
} from "../linkDestination";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { extractGroupSlugFromUrl } from "@/services/DeepLinkService";
import { logger } from "@/infrastructure/logger";
import { formatUserError, humanizeError } from "@/shared/errorMessages";

// ---------------------------------------------------------------------------
// Tor Browser targets
// ---------------------------------------------------------------------------
//
// iOS: the Tor Project does not ship its own iOS browser (Apple requires WebKit),
// and points users at Onion Browser, which registers one custom scheme per
// underlying protocol. Its URL+Helpers.withFixedScheme maps them verbatim:
//   onionhttp  -> http
//   onionhttps -> https
// so an https link stays https — no silent downgrade.
//
// Do NOT use `onionbrowser://` here. Onion Browser 3.x DOES declare it, so
// `canOpenURL` answers true and everything looks fine — but its SceneDelegate
// reserves that scheme for Orbot control callbacks (`token-callback`, `main`)
// and it is not a browse entrypoint. Probing with it while navigating with a
// different one is what produced "Unable to open URL: onionbrowsers://…" on
// device: the probe passed, the navigation failed.
//
// `LSApplicationQueriesSchemes` in app.config.js MUST list both, or canOpenURL
// returns false even when the app is installed.
//
// Android: Tor Browser is a Fenix (Firefox) build, so the applicationId is the
// Tor Project's while the activity lives in Mozilla's namespace. We need an
// EXPLICIT component because an implicit ACTION_VIEW would just open whatever
// the user set as their default browser — the failure that looks like success.
const TOR_IOS_SCHEME_HTTP = "onionhttp";
const TOR_IOS_SCHEME_HTTPS = "onionhttps";
const TOR_ANDROID_PACKAGE = "org.torproject.torbrowser";
const TOR_ANDROID_ACTIVITY = "org.mozilla.fenix.IntentReceiverActivity";

const TOR_STORE_URL = Platform.select({
  ios: "https://apps.apple.com/app/onion-browser/id519296448",
  android: `https://play.google.com/store/apps/details?id=${TOR_ANDROID_PACKAGE}`,
  default: "https://www.torproject.org/download/",
}) as string;

/** Import lazily: expo-intent-launcher is Android-only and has no iOS backing. */
async function intentLauncher() {
  return await import("expo-intent-launcher");
}

/**
 * Is a Tor browser installed?
 *
 * iOS asks the OS whether anything claims the scheme. Android probes the
 * package directly (`getApplicationIcon` throws PackageNotFoundException when
 * it is absent) rather than inferring it from a failed launch — that keeps
 * "not installed" and "installed but would not start" distinguishable, so we
 * never tell someone to install an app they already have.
 */
async function isTorBrowserInstalled(): Promise<boolean> {
  try {
    if (Platform.OS === "ios") {
      return await Linking.canOpenURL(`${TOR_IOS_SCHEME_HTTP}://`);
    }
    if (Platform.OS === "android") {
      const IntentLauncher = await intentLauncher();
      await IntentLauncher.getApplicationIconAsync(TOR_ANDROID_PACKAGE);
      return true;
    }
    return false;
  } catch {
    // Genuinely "not installed" on both paths — the probes throw for no other
    // reason. Anything that goes wrong while LAUNCHING is surfaced instead.
    return false;
  }
}

/**
 * Convert a web URL to the iOS Tor browser scheme.
 * https://example.com → onionbrowsers://example.com
 * http://example.com  → onionbrowser://example.com
 */
function toTorBrowserUrl(url: string): string {
  return url.replace(/^https?:\/\//i, match =>
    match.toLowerCase() === "https://" ? `${TOR_IOS_SCHEME_HTTPS}://` : `${TOR_IOS_SCHEME_HTTP}://`,
  );
}

/**
 * Hand `url` to the Tor browser. Throws when the launch fails — the caller
 * surfaces it. Deliberately does NOT fall back to the default browser: the
 * user asked for the private option, and quietly opening the tracking one
 * instead would leak the IP they were trying to protect.
 */
async function openInTorBrowser(url: string): Promise<void> {
  if (Platform.OS === "android") {
    const IntentLauncher = await intentLauncher();
    await IntentLauncher.startActivityAsync("android.intent.action.VIEW", {
      packageName: TOR_ANDROID_PACKAGE,
      className: TOR_ANDROID_ACTIVITY,
      data: url,
    });
    return;
  }
  beginAppExcursion("browser");
  await Linking.openURL(toTorBrowserUrl(url));
}

// Domains that open in native apps (not browser)
const APP_DOMAINS = [
  "t.me",
  "telegram.me",
  "telegram.org",
  "x.com",
  "twitter.com",
  "instagram.com",
  "facebook.com",
  "fb.com",
  "m.facebook.com",
  "whatsapp.com",
  "wa.me",
  "tiktok.com",
  "youtube.com",
  "youtu.be",
  "m.youtube.com",
  "reddit.com",
  "linkedin.com",
  "discord.com",
  "discord.gg",
  "spotify.com",
  "open.spotify.com",
  "zoom.us",
];

/**
 * Check if a host (ASCII, from `classifyLink`) opens in a native app
 */
function isAppDomain(host: string): boolean {
  const bare = host.replace(/^www\./, "");
  return APP_DOMAINS.some(domain => bare === domain || bare.endsWith("." + domain));
}

interface UseLinkHandlerOptions {
  /** Callback when a link is opened */
  onLinkOpen?: (url: string) => void;
  /** Callback when a link is copied to clipboard */
  onCopied?: () => void;
}

export function useLinkHandler(options: UseLinkHandlerOptions = {}) {
  // The callbacks are read through refs: a caller's inline arrow is new on every
  // render, and as a dependency it made every handler new too, so every message bubble (a memo
  // whose props include these handlers) re-rendered on every chat render.
  const onLinkOpenRef = useRef(options.onLinkOpen);
  onLinkOpenRef.current = options.onLinkOpen;
  const onCopiedRef = useRef(options.onCopied);
  onCopiedRef.current = options.onCopied;
  const onLinkOpen = useCallback((url: string) => onLinkOpenRef.current?.(url), []);
  const onCopied = useCallback(() => onCopiedRef.current?.(), []);
  const router = useGuardedRouter();

  /**
   * Copy URL to clipboard with haptic feedback
   */
  const copyUrlToClipboard = useCallback(
    async (url: string) => {
      await Clipboard.setStringAsync(url);
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      onCopied();
    },
    [onCopied],
  );

  /**
   * Open URL in default browser
   */
  const openInDefaultBrowser = useCallback(
    (url: string) => {
      onLinkOpen(url);
      beginAppExcursion("browser");
      Linking.openURL(url);
    },
    [onLinkOpen],
  );

  /**
   * Open URL in the Tor browser. A launch failure is SURFACED, never quietly
   * redirected to the default browser — see openInTorBrowser.
   */
  const openInTor = useCallback(
    async (url: string) => {
      try {
        await openInTorBrowser(url);
        onLinkOpen(url);
      } catch (err) {
        logger.warn("linkHandler.tor_launch_failed", { err: String(err) });
        const fe = humanizeError(err, {
          message: "Couldn't open Tor Browser. Open it once, then try the link again.",
          code: "LINK-001",
          retryable: true,
        });
        showAlert("Tor Browser didn't open", formatUserError(fe), [{ text: "OK" }]);
      }
    },
    [onLinkOpen],
  );

  /**
   * Show alert for external links
   * - Unreadable links and unsupported schemes: refused by name, never opened
   * - App schemes (such as mailto: and tel:) are deliberately supported:
   *   standard alert, handed to the OS as before
   * - Web URLs: the destination host first, then Tor Browser vs default browser
   *   (known app domains get the standard alert)
   */
  const showLinkAlert = useCallback(
    async (dest: LinkDestination) => {
      if (dest.kind === "refused") {
        logger.warn("linkHandler.refused", {
          reason: dest.reason,
          scheme: dest.reason === "scheme" ? dest.scheme : null,
        });
        showAlert("Link not opened", refusalMessage(dest), [{ text: "OK" }]);
        return;
      }

      if (dest.kind === "app") {
        showAlert(
          "Leave AnChat?",
          `This link will open the "${dest.scheme}" app outside AnChat. Your activity may be tracked.`,
          [
            { text: "Cancel", style: "cancel" },
            {
              text: "Open",
              style: "destructive",
              onPress: () => openInDefaultBrowser(dest.url),
            },
          ],
        );
        return;
      }

      const where = destinationLine(dest);
      const { url } = dest;

      // Known app domains open in native apps, not the browser → standard alert
      if (isAppDomain(dest.host)) {
        showAlert(
          "Leave AnChat?",
          `${where}\n\nThis link will open outside AnChat. Your activity may be tracked.`,
          [
            { text: "Cancel", style: "cancel" },
            {
              text: "Open",
              style: "destructive",
              onPress: () => openInDefaultBrowser(url),
            },
          ],
        );
        return;
      }

      // Web URLs (http/https) → Tor Browser choice. Same flow on both platforms;
      // only the underlying hand-off differs (custom scheme vs explicit intent).
      // The copy names the concrete difference — IP exposure — rather than the
      // vague "may be tracked", because that is the whole point of the choice.
      const torInstalled = await isTorBrowserInstalled();
      const message =
        `${where}\n\n` +
        "This link will open outside AnChat.\n\n" +
        "Tor Browser hides your IP address from the site. Your default browser does not.";

      // Written in the order they are READ, top to bottom, and Tor leads. The
      // private route is the one this dialog exists to offer; putting it first
      // is the recommendation, made by position since it cannot be made by
      // colour (see below).
      //
      // iOS floats a `cancel` button to the bottom on its own; the themed
      // Android dialog renders the array verbatim, so listing Cancel last is
      // what makes the two platforms agree — until now Android showed it first.
      //
      // Opening the default browser is no longer marked `destructive`. Red is
      // the app's word for "this destroys something", and following a link does
      // not; spending it here taught people to read past a warning colour that
      // costs nothing, which is exactly how a real one stops being noticed.
      // The message above already names what is at stake, in words.
      //
      // Tor cannot be tinted to stand out instead: on iOS this is a native
      // UIAlertController, whose buttons accept only default/cancel/destructive
      // and expose no per-button colour to React Native. Position is the only
      // emphasis available here, so position is what it gets.
      showAlert("Leave AnChat?", message, [
        torInstalled
          ? { text: "Open in Tor Browser", onPress: () => void openInTor(url) }
          : {
              text: "Get Tor Browser",
              onPress: () => {
                beginAppExcursion("browser");
                void Linking.openURL(TOR_STORE_URL);
              },
            },
        {
          text: "Open Default Browser",
          onPress: () => openInDefaultBrowser(url),
        },
        { text: "Cancel", style: "cancel" },
      ]);
    },
    [openInDefaultBrowser, openInTor],
  );

  /**
   * Open a URL - shows alert before opening
   */
  const openInSystemBrowser = useCallback(
    (url: string) => {
      void showLinkAlert(classifyLink(url, isValidUrl));
    },
    [showLinkAlert],
  );

  /**
   * Handle a link press - shows alert before opening
   */
  const handleLinkPress = useCallback(
    (url: string) => {
      // Public group links (https://<link host>/<slug>, anchat(-dev)://g/<slug>)
      // are OWN content — route them INSIDE the app via the /g/<slug> resolver
      // (member → chat, non-member → preview), never bounce out to an external
      // browser or show the "Leave AnChat?" alert. Same slug parser the deep-link
      // entrypoints use, so an in-app tap behaves identically to opening the link
      // from outside. push (not replace) so Back returns to the chat.
      const groupSlug = extractGroupSlugFromUrl(url);
      if (groupSlug) {
        router.push(`/g/${encodeURIComponent(groupSlug)}`);
        return;
      }

      // Read the destination: a web host, a supported app scheme, or a refusal.
      void showLinkAlert(classifyLink(url, isValidUrl));
    },
    [showLinkAlert, router],
  );

  /**
   * Handle long press on a link - copies to clipboard with haptic feedback
   */
  const handleLinkLongPress = useCallback(
    async (url: string) => {
      await copyUrlToClipboard(url);
    },
    [copyUrlToClipboard],
  );

  return {
    openInSystemBrowser,
    handleLinkPress,
    handleLinkLongPress,
    extractUrls,
    isValidUrl,
    normalizeUrl,
  };
}
