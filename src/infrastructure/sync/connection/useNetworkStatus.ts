/**
 * useNetworkStatus - Hook for monitoring device network connectivity
 *
 * Uses native APIs via NetInfo:
 * - iOS: NWPathMonitor
 * - Android: ConnectivityManager
 *
 * Provides real-time updates when network status changes.
 */

import { useState, useEffect } from "react";
import NetInfo, { NetInfoState } from "@react-native-community/netinfo";

interface UseNetworkStatusReturn {
  /** Whether device has an active network connection (WiFi/Cellular) */
  isConnected: boolean;
  /** Whether device can actually reach the internet */
  isInternetReachable: boolean;
  /** Connection type: wifi, cellular, none, etc. */
  connectionType: string | null;
  /** Whether the status is still being determined */
  isLoading: boolean;
  /** Whether reachability has been definitively checked (not null) */
  hasCheckedReachability: boolean;
}

// Require consecutive unreachable checks before reporting no internet
// This prevents false positives during app startup or brief hiccups
const CONSECUTIVE_CHECKS_REQUIRED = 2;

/**
 * Hook to monitor device network connectivity using native APIs
 */
export function useNetworkStatus(): UseNetworkStatusReturn {
  const [isConnected, setIsConnected] = useState(true);
  const [isInternetReachable, setIsInternetReachable] = useState(true);
  const [connectionType, setConnectionType] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [hasCheckedReachability, setHasCheckedReachability] = useState(false);

  // Track consecutive unreachable checks
  const consecutiveUnreachableRef = { current: 0 };

  useEffect(() => {
    const handleNetworkState = (state: NetInfoState) => {
      setIsConnected(state.isConnected ?? false);
      setConnectionType(state.type);
      setIsLoading(false);

      // Only update reachability if we have a definitive answer (not null)
      if (state.isInternetReachable !== null) {
        setHasCheckedReachability(true);

        if (state.isInternetReachable) {
          // Internet is reachable - reset counter and update immediately
          consecutiveUnreachableRef.current = 0;
          setIsInternetReachable(true);
        } else {
          // Not reachable - require consecutive checks to prevent false positives
          consecutiveUnreachableRef.current++;
          if (consecutiveUnreachableRef.current >= CONSECUTIVE_CHECKS_REQUIRED) {
            setIsInternetReachable(false);
          }
        }
      }
    };

    // Get initial state
    NetInfo.fetch().then(handleNetworkState);

    // Subscribe to network state changes
    const unsubscribe = NetInfo.addEventListener(handleNetworkState);

    return () => {
      unsubscribe();
    };
  }, []);

  return {
    isConnected,
    isInternetReachable,
    connectionType,
    isLoading,
    hasCheckedReachability,
  };
}

export type { UseNetworkStatusReturn };
