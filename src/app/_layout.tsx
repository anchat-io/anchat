// Import polyfills FIRST before any other imports
import "@/shared/polyfills";
// The splash is held from here, before the first commit, on every launch with a screen: the
// release is asked for by what is ready to be seen (`splashHold.ts`).
import "@/shared/splashHold";

import {
  DarkTheme,
  Stack,
  ThemeProvider as NavigationThemeProvider,
  type ErrorBoundaryProps,
} from "expo-router";
import { useEffect, useState, lazy, Suspense } from "react";
import { View, Appearance, Text, StyleSheet } from "react-native";
import { AccountProviders, AppShell } from "../providers/AppProviders";
import { PhoneStoreGate } from "../providers/PhoneStoreGate";
import { BiometricAuthGate } from "../providers/BiometricAuthGate";
import { HistoryHeldBackBar } from "@/features/auth/historyUnlock/HistoryHeldBackBar";
import { OwnDeviceMaintenance } from "@/providers/OwnDeviceMaintenance";
import { InactiveDeviceBanner } from "@/providers/InactiveDeviceBanner";
import { AppRefusalBanner } from "@/providers/AppRefusalBanner";
import { DeviceRemovedGate } from "../providers/DeviceRemovedGate";
import { DeviceAdmissionGate } from "../providers/DeviceAdmissionGate";
import { OutboxFailureNotices } from "@/presentation/hooks/useOutboxFailureHandler";
import { OpenedLinkHost } from "@/features/links/OpenedLinkHost";
import { useAndroidOpenedLinks } from "@/features/links/useAndroidOpenedLinks";
import { ShareIntentHost } from "@/features/share/ShareIntentHost";
import { NewDeviceAlert } from "@/features/settings/components/NewDeviceAlert";
import { JoinRequestAlert } from "@/features/settings/components/JoinRequestAlert";
import { AccountRecoveryAlert } from "@/features/settings/components/AccountRecoveryAlert";
import { StepUpHost } from "@/features/auth/stepUp/StepUpHost";
import { PermissionSetupGate } from "@/features/permissions/PermissionSetupGate";
import { TrialWelcomeHost } from "@/features/subscription/components/TrialWelcomeHost";
import Constants from "expo-constants";
import { buildChannelRefusal, isBuildChannelError } from "@/infrastructure/buildChannel";
import { darkTheme } from "@/ui/theme/darkTheme";
import { usePlainMediaSweep } from "@/features/settings/hooks/usePlainMediaSweep";
import { DuressHoldCover } from "@/features/auth/appLock/DuressHoldCover";
import { logger } from "@/infrastructure/logger";
import { CallScreenshotGuardBoundary } from "@/features/screenshotBlock/components/CallScreenshotGuardBoundary";

// GlobalCallOverlay requires react-native-webrtc which needs a development build
// Lazy load to prevent crash in Expo Go
const GlobalCallOverlay = lazy(() =>
  import("@/calling/components/GlobalCallOverlay").then(mod => ({
    default: mod.GlobalCallOverlay,
  })),
);

// Screenshot Block during a call: it reads the call store, which the overlay's chunk
// brings; loaded the same way.
const CallScreenshotGuard = lazy(() =>
  import("@/features/screenshotBlock/components/CallScreenshotGuard").then(mod => ({
    default: mod.CallScreenshotGuard,
  })),
);

// Check if running in Expo Go (no native modules available)
const isExpoGo = Constants.appOwnership === "expo";

// The navigation container's theme paints the native background of every
// screen DURING push/replace transitions — before the JS content's first
// frame. Without this, expo-router falls back to the react-navigation light
// theme and the incoming screen slides in as a white sheet over the dark app.
const navigationTheme = {
  ...DarkTheme,
  colors: { ...DarkTheme.colors, background: "#000000" },
};

/**
 * The root layout's error boundary (expo-router wraps the layout itself in it).
 * It shows ONE kind of error: a build fed another channel's bundle
 * (`buildChannelRefusal`), with the command that fixes it. Every other error is
 * thrown on, as it would be without this boundary. Drawn without the app's
 * providers (none is mounted when the layout throws), from the theme's tokens.
 */
export function ErrorBoundary({ error }: ErrorBoundaryProps) {
  if (!isBuildChannelError(error)) throw error;
  return (
    <View style={channelErrorStyles.screen}>
      <Text style={channelErrorStyles.title}>Wrong Metro for this build</Text>
      <Text style={channelErrorStyles.body}>{error.message}</Text>
    </View>
  );
}

const channelErrorStyles = StyleSheet.create({
  screen: {
    flex: 1,
    justifyContent: "center",
    padding: darkTheme.spacing.lg,
    gap: darkTheme.spacing.md,
    backgroundColor: darkTheme.colors.background,
  },
  title: { fontSize: 20, fontWeight: "700", color: darkTheme.colors.text },
  body: { fontSize: 15, lineHeight: 22, color: darkTheme.colors.textSecondary },
});

/** The root layouts mounted in this process (more than one is two React roots). */
let liveRoots = 0;

export default function RootLayout() {
  // A build fed another channel's bundle refuses to run, before anything of the
  // account starts: the ErrorBoundary above shows why and which Metro to start.
  const channelRefusal = buildChannelRefusal();
  if (channelRefusal) throw channelRefusal;
  // The retries of an unfinished wipe and of a duress Vanish read the phone store's ledgers: they
  // run under its gate, at the top of the account's providers (`LaunchUpkeep`).
  // Decrypted media exists only while it is shown; this empties what a holder
  // never released, at launch and on every return from the background. Files only: it runs
  // here, above the phone store's gate, so it sweeps while the store cannot be opened too.
  usePlainMediaSweep();
  // Android: a link another app opened AnChat with, taken from its native slot and
  // parked, above the lock and the account (it opens only when both allow).
  useAndroidOpenedLinks();

  // Each mount of the root says so, and its end: a second mount_id inside one run is the whole
  // tree (providers, sessions, the account's stack) built again (seen on a phone at a
  // sign-in and at a logout). The reading of the code, to be proved by these lines: the gate
  // (AuthProvider) unmounts the Stack while it draws its cover, React Navigation drops the
  // Stack's state from the root route, and a router.replace in that window diverges at
  // expo-router's own root stack, whose REPLACE gives the root route a new key.
  const [mountId] = useState(() => Math.random().toString(36).slice(2, 10));
  useEffect(() => {
    liveRoots += 1;
    // Above 1: two React roots in one process (two activities on Android), the state
    // every link and share trampoline exists to prevent.
    if (liveRoots > 1)
      logger.warn("app.root_mounted", { mount_id: mountId, live_roots: liveRoots });
    else logger.info("app.root_mounted", { mount_id: mountId, live_roots: liveRoots });
    return () => {
      liveRoots -= 1;
      logger.info("app.root_unmounted", { mount_id: mountId, live_roots: liveRoots });
    };
  }, [mountId]);

  // Force the app to always use dark mode, regardless of system settings
  useEffect(() => {
    Appearance.setColorScheme("dark");
  }, []);

  // Suppress verbose debug logs from react-native-webrtc
  // These are triggered by getStats() calls for VAD and quality monitoring
  useEffect(() => {
    const originalLog = console.log;
    const originalDebug = console.debug;

    const shouldSuppress = (args: any[]): boolean => {
      const firstArg = args[0];
      if (typeof firstArg !== "string") return false;
      // Suppress react-native-webrtc getStats debug logs
      if (firstArg.includes("rn-webrtc:pc:DEBUG")) return true;
      // Suppress the expo-notifications auto-registration 403. expo-notifications
      // keeps trying to sync the device push token with EXPO's own push server
      // (/--/api/v2/push/updateDeviceToken), which 403s because we do NOT use Expo
      // push — our push goes through OramaPushDeviceRegistration (ntfy / direct
      // APNs). Harmless but spams the log on every registration attempt.
      // setAutoServerRegistrationEnabledAsync(false) would stop it at the source
      // but throws at runtime (upstream expo-notifications passes null to a
      // non-nullable native String), so we suppress the log instead.
      if (firstArg.includes("[expo-notifications]") && firstArg.includes("device push token")) {
        return true;
      }
      return false;
    };

    console.log = (...args: any[]) => {
      if (shouldSuppress(args)) return;
      originalLog(...args);
    };
    console.debug = (...args: any[]) => {
      if (shouldSuppress(args)) return;
      originalDebug(...args);
    };

    return () => {
      console.log = originalLog;
      console.debug = originalDebug;
    };
  }, []);

  // Suppress WalletConnect cleanup errors. The Orama SDK (0.3) logs nothing
  // unless created with `debug: true`, so none of its lines reach here.
  useEffect(() => {
    const originalError = console.error;

    console.error = (...args: any[]) => {
      const fullMessage = args
        .map(arg => {
          if (arg instanceof Error) return arg.message;
          if (typeof arg === "object") return JSON.stringify(arg);
          return String(arg);
        })
        .join(" ");

      // Suppress navigation warnings (development-only, not shown in production)
      // Note: We keep "GO_BACK" warnings enabled to debug back button issues
      if (
        fullMessage.includes("setDefaultChain") ||
        fullMessage.includes("session topic doesn't exist") ||
        fullMessage.includes("No matching key") ||
        fullMessage.includes("Cannot read property 'setDefaultChain'")
      ) {
        return;
      }

      // Log all other errors normally
      originalError(...args);
    };

    return () => {
      console.error = originalError;
    };
  }, []);

  return (
    <View style={{ flex: 1, backgroundColor: "#000000" }}>
      <AppShell>
        {/* The account's providers mount while the phone store opens, and what reads it at
            launch starts once it opened; a store that cannot be opened is said here, by its
            code, and the account's tree is taken down. */}
        <PhoneStoreGate>
          <AccountProviders>
            <BiometricAuthGate>
              {/* Renews this device only while a person is here. */}
              <OwnDeviceMaintenance />
              <NavigationThemeProvider value={navigationTheme}>
                {/* No screen uses the navigator's header: each draws its own. Hidden here,
                    for every route, so it is never drawn for the first frame of a route the
                    list below does not name and then removed by the screen's own options
                    (the Requests page jumped up as it opened). */}
                <Stack
                  screenOptions={{
                    headerShown: false,
                    contentStyle: { backgroundColor: "#000000" },
                  }}
                >
                  <Stack.Screen name="index" options={{ headerShown: false }} />
                  <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
                  <Stack.Screen name="login" options={{ headerShown: false }} />
                  <Stack.Screen
                    name="call/[id]"
                    options={{
                      headerShown: false,
                      // "card" (normal stack push), NOT "fullScreenModal": the native
                      // full-screen modal fails to dismiss cleanly when the app
                      // foregrounds from a LOCKED device on call-end, leaving a black
                      // screen that needs a force-kill (iOS-only). Must match
                      // the same option in src/app/call/[id].tsx — a mismatch between
                      // the two declarations makes expo-router loop ("Maximum update
                      // depth exceeded").
                      presentation: "card",
                      // No transition: a slide_from_bottom reveals the app
                      // screen behind/below the call surface for the whole animation —
                      // a real content exposure on an answer from a locked device, where
                      // the app-lock is deliberately suppressed while a call covers the
                      // app. Appearing instantly closes that window. MUST match the
                      // declaration in src/app/call/[id].tsx.
                      animation: "none",
                      gestureEnabled: false,
                    }}
                  />
                  <Stack.Screen
                    name="wallet/chain"
                    options={{
                      headerShown: false,
                      animation: "slide_from_right",
                    }}
                  />
                  <Stack.Screen
                    name="wallet/token"
                    options={{
                      headerShown: false,
                      animation: "slide_from_right",
                    }}
                  />
                  <Stack.Screen
                    name="wallet/nft"
                    options={{
                      headerShown: false,
                      animation: "slide_from_right",
                    }}
                  />
                  <Stack.Screen
                    name="g/[slug]"
                    options={{
                      headerShown: false,
                      animation: "slide_from_right",
                    }}
                  />
                  {/* Declared explicitly (rather than falling through to the slower
                      default transition) so opening a profile / group-info from the
                      chat header avatar is as snappy as every other inner route. */}
                  <Stack.Screen
                    name="profile/[id]"
                    options={{
                      headerShown: false,
                      animation: "slide_from_right",
                    }}
                  />
                  <Stack.Screen
                    name="friend/add"
                    options={{
                      headerShown: false,
                      animation: "slide_from_right",
                    }}
                  />
                  <Stack.Screen
                    name="friend/qr"
                    options={{
                      headerShown: false,
                      animation: "slide_from_right",
                    }}
                  />
                  <Stack.Screen
                    name="friend/search"
                    options={{
                      headerShown: false,
                      animation: "slide_from_right",
                    }}
                  />
                  <Stack.Screen
                    name="friend/index"
                    options={{
                      headerShown: false,
                      animation: "slide_from_right",
                    }}
                  />
                  <Stack.Screen
                    name="group/[id]"
                    options={{
                      headerShown: false,
                      animation: "slide_from_right",
                    }}
                  />
                  <Stack.Screen name="+not-found" />
                </Stack>
              </NavigationThemeProvider>
              {/* Global call overlay for incoming calls and active call mini-player */}
              {/* Only load in development builds (not Expo Go) since it requires native modules */}
              {/* Uses Portal + FullWindowOverlay internally - no wrapper needed here */}
              {!isExpoGo && (
                <>
                  <Suspense fallback={null}>
                    <GlobalCallOverlay />
                  </Suspense>
                  {/* Its own: a guard that fails takes no incoming call with it. */}
                  <CallScreenshotGuardBoundary>
                    <Suspense fallback={null}>
                      <CallScreenshotGuard />
                    </Suspense>
                  </CallScreenshotGuardBoundary>
                </>
              )}
              {/* Rolls back optimistic local state for outbox ops the server
                  permanently rejects (e.g. TIER_GATE'd DM create). */}
              <OutboxFailureNotices />
              {/* Photos, videos and files shared INTO the app from another app's share
                  sheet: held until the app lock is passed and an account
                  serves, then a "Share to…" picker; nothing is sent without a tap. */}
              <ShareIntentHost />
              {/* A group link or a friend code the system opened the app with: held until
                  the app lock is passed and an account serves, then opened. */}
              <OpenedLinkHost />
              {/* A device joined this account with its recovery phrase:
                  over every screen until the owner answers. */}
              <NewDeviceAlert />
              {/* A new device asks to join this account, and a recovery of it is
                  waiting or its words were tried: over every screen of a
                  device of the account until answered. */}
              <JoinRequestAlert />
              <AccountRecoveryAlert />
              {/* This device was removed from its account: one screen over
                  everything, under the app lock. */}
              <DeviceRemovedGate />
              {/* This device is not yet a device of its account — the recovery
                  words of a new account, a join waiting for approval, or a
                  recovery: one screen over everything, under the app lock. */}
              <DeviceAdmissionGate />
              {/* Listed and lapsed, not final: a banner, never a cover —
                  the next present session is what can bring this phone back. */}
              <InactiveDeviceBanner />
              {/* The namespace refused this build or this device: an update required is a whole screen, a device not verified a banner; after the other banner,
                  so it is the one on top. */}
              <AppRefusalBanner />
              {/* Step-up authentication: the App Lock PIN pad
                  and the unprotected-phone warning, asked right before an action
                  that matters. Renders on its own native surface so it lands over
                  the send sheets' modals; stands down whenever the lock is up. */}
              <StepUpHost />
              {/* "Set up your phone": once per install, the permissions
                  asked in context and App Lock offered (it replaces the first-run
                  lock warning). Stands down for every cover, the
                  admission screens, a call and the App Lock screen itself. */}
              <PermissionSetupGate />
              <TrialWelcomeHost />
              {/* Android: the history held back by a Keystore that stays locked on an unlocked
                  phone — the phone's own PIN sheet, and a bar. Inside the lock gate: never over
                  App Lock. */}
              <HistoryHeldBackBar />
            </BiometricAuthGate>
            {/* A duress destruct that raised its blank and could not finish keeps
                it — over everything, the lock included. */}
            <DuressHoldCover />
          </AccountProviders>
        </PhoneStoreGate>
      </AppShell>
    </View>
  );
}
