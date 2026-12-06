/**
 * useRefreshOnFocus Hook
 * Triggers a refresh function when a screen gains focus
 * Uses stale check to avoid redundant refreshes within threshold
 *
 * @param refreshFn - Function to call on focus
 * @param staleThresholdMs - Time in milliseconds before data is considered stale (default: 7000ms = 7s)
 *
 * @example
 * ```typescript
 * const { handleRefresh } = useChatListFlow({ userId });
 * useRefreshOnFocus(handleRefresh, 7000);
 * ```
 */

import { useFocusEffect } from "expo-router";
import { useCallback, useRef } from "react";
import { InteractionManager } from "react-native";
import { isClientReady } from "@/infrastructure/sdk/client";

export function useRefreshOnFocus(
  refreshFn: () => Promise<void> | void,
  staleThresholdMs: number = 7000,
): void {
  const lastRefreshTimeRef = useRef<number>(0);
  const isRefreshingRef = useRef<boolean>(false);
  // Hold the callback in a ref and keep it out of the effect's deps.
  //
  // `refreshFn` is almost always written inline at the call site — an arrow, or
  // `fn || (() => {})` — so its identity changes on EVERY render. With it in the
  // dep array the focus effect re-registered on every render, and the effect body
  // re-ran each time; the staleness check swallowed most of those, but every
  // threshold it fired another refresh. On the wallet that meant a ~1s network
  // refresh looping while the screen simply sat there, which is what made going
  // back to it feel slow on Android.
  //
  // Fixing it here rather than at each call site means no caller can reintroduce
  // it by passing an inline function, which is the natural way to use this hook.
  const refreshFnRef = useRef(refreshFn);
  refreshFnRef.current = refreshFn;

  useFocusEffect(
    useCallback(() => {
      // Safety: Don't refresh if SDK isn't ready
      if (!isClientReady()) return;

      const now = Date.now();
      const timeSinceLastRefresh = now - lastRefreshTimeRef.current;

      // Only refresh if:
      // 1. Data is stale (past threshold)
      // 2. Not already refreshing (debounce)
      if (timeSinceLastRefresh > staleThresholdMs && !isRefreshingRef.current) {
        isRefreshingRef.current = true;
        lastRefreshTimeRef.current = now;

        // OPTIMIZATION: Run after animations complete to avoid jank during tab switch
        InteractionManager.runAfterInteractions(() => {
          Promise.resolve(refreshFnRef.current())
            .catch(error => {
              console.error("[useRefreshOnFocus] Refresh error:", error);
            })
            .finally(() => {
              isRefreshingRef.current = false;
            });
        });
      }
      // refreshFn deliberately omitted — read through the ref above.
    }, [staleThresholdMs]),
  );
}

/**
 * useCombinedRefreshOnFocus Hook
 * OPTIMIZATION: Combines multiple refresh functions into a single focus effect
 * to avoid multiple useEffect registrations per screen.
 *
 * @param refreshFns - Array of refresh functions with their stale thresholds
 *
 * @example
 * ```typescript
 * useCombinedRefreshOnFocus([
 *   { fn: handleSilentRefresh, staleMs: 7000 },
 *   { fn: refreshMessageRequests, staleMs: 5000 },
 *   { fn: refreshBlockedUsers, staleMs: 5000 },
 * ]);
 * ```
 */
export function useCombinedRefreshOnFocus(
  refreshFns: Array<{ fn: () => Promise<void> | void; staleMs: number }>,
): void {
  // Track last refresh time for each function
  const lastRefreshTimesRef = useRef<number[]>(refreshFns.map(() => 0));
  const isRefreshingRef = useRef<boolean>(false);

  useFocusEffect(
    useCallback(() => {
      // Safety: Don't refresh if SDK isn't ready
      if (!isClientReady()) return;
      if (isRefreshingRef.current) return;

      const now = Date.now();
      const functionsToRun: Array<{ fn: () => Promise<void> | void; index: number }> = [];

      // Check which functions need to run based on their stale threshold
      refreshFns.forEach((item, index) => {
        const timeSinceLastRefresh = now - lastRefreshTimesRef.current[index];
        if (timeSinceLastRefresh > item.staleMs) {
          functionsToRun.push({ fn: item.fn, index });
          lastRefreshTimesRef.current[index] = now;
        }
      });

      if (functionsToRun.length === 0) return;

      isRefreshingRef.current = true;

      // OPTIMIZATION: Run after animations complete to avoid jank during tab switch
      InteractionManager.runAfterInteractions(() => {
        // Run all stale refresh functions in parallel
        Promise.all(functionsToRun.map(({ fn }) => Promise.resolve(fn())))
          .catch(error => {
            console.error("[useCombinedRefreshOnFocus] Refresh error:", error);
          })
          .finally(() => {
            isRefreshingRef.current = false;
          });
      });
    }, [refreshFns]),
  );
}
