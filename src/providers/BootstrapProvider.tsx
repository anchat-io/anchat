/**
 * BootstrapProvider
 * Initializes the SDK client and orchestrator before rendering the app
 * Handles splash screen and loading states
 *
 * Connection Management:
 * - Uses ConnectionLayer for all gateway management
 * - No polling - failover is triggered reactively on network errors
 * - Nothing is drawn for a failover: the app renders from the local database
 *   (no render-path code waits on the gateway)
 */

import React, { ReactNode } from "react";
import { useDeviceServing } from "./useDeviceServing";
import { View, Text } from "react-native";
import { Spinner } from "@/ui/motion";
import { useAppInitialization } from "@/shared/hooks/useAppInitialization";
import { humanizeError, formatUserError } from "@/shared/errorMessages";
import {
  useDeepLinks,
  usePushNotifications,
  useDismissKeyboardOnBackground,
} from "@/shared/hooks/useAppLifecycle";
import { useNotificationSetup } from "@/shared/hooks/useNotificationSetup";
import { useOramaPushRegistration } from "@/shared/hooks/useOramaPushRegistration";
import { useSyncOnReconnect } from "@/shared/hooks/useSyncOnReconnect";
import { useAuthUser } from "@/shared/hooks";
import { useTierLapseReset } from "@/features/subscription";
import { useTheme } from "@/ui/theme";

interface BootstrapProviderProps {
  children: ReactNode;
}

/**
 * Inner component that handles push notification navigation
 * Only rendered after dbReady is true, so navigation is safe
 */
function InitializedApp({ children }: { children: ReactNode }) {
  // Initialize push notification setup
  useNotificationSetup();

  // This device's own side of push: starts what it listens with, re-registers its topics on a
  // new provider token, and leaves push when it stops being a device (nothing is
  // registered under the account; the topics are `PushTopicKeeper`'s).
  useOramaPushRegistration();

  // Trigger SyncEngine.triggerSync() whenever the device comes back online,
  // so any mutations queued during the offline window flush quickly.
  useSyncOnReconnect();

  // This hook handles navigation
  usePushNotifications();
  // Leaving the app closes the keyboard; the draft text stays.
  useDismissKeyboardOnBackground();

  // Wire deep link routing (anchat://g/{slug}, https://<link host>/{slug})
  const { userId } = useAuthUser();
  useDeepLinks(userId || undefined);

  // Turn every paid setting off when the subscription lapses.
  // Mounted HERE and nowhere else — see the hook's header for why it cannot
  // live inside useSubscription. Only for a live account: during onboarding
  // there are no paid settings and the account is unfinished.
  const serving = useDeviceServing(userId || undefined);
  useTierLapseReset(serving ? userId : null);

  // Connection status is surfaced inline in the per-screen GlassHeader
  // location panel — when offline, the panel swaps to "No connection" in
  // red. No global overlay/banner here.
  return <>{children}</>;
}

export function BootstrapProvider({ children }: BootstrapProviderProps) {
  const { dbReady, error } = useAppInitialization();
  const { theme } = useTheme();

  // While initializing, show loading screen
  if (!dbReady) {
    return (
      <View
        style={{
          flex: 1,
          justifyContent: "center",
          alignItems: "center",
          backgroundColor: theme.colors.background,
        }}
      >
        <Spinner size={36} tone="brand" />
      </View>
    );
  }

  // If there's an initialization error, show error message
  if (error) {
    return (
      <View
        style={{
          flex: 1,
          justifyContent: "center",
          alignItems: "center",
          backgroundColor: theme.colors.background,
          paddingHorizontal: 20,
        }}
      >
        <View
          style={{
            padding: 20,
            backgroundColor: "#ff4444",
            borderRadius: 8,
            alignItems: "center",
          }}
        >
          <View style={{ marginBottom: 12 }}>
            <Spinner size={20} tone="onPrimary" />
          </View>
          <Text
            style={{
              color: "white",
              textAlign: "center",
              fontWeight: "bold",
              marginBottom: 8,
            }}
          >
            Initialization Error
          </Text>
          <Text style={{ color: "white", textAlign: "center", fontSize: 12 }}>
            {formatUserError(
              humanizeError(error, {
                message: "Couldn't start the app. Please close and reopen.",
                code: "APP-001",
              }),
            )}
          </Text>
        </View>
      </View>
    );
  }

  // Once initialized, render children with push notification handling
  return <InitializedApp>{children}</InitializedApp>;
}
