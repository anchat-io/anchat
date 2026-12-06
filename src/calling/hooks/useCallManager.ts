import { useCallback, useSyncExternalStore } from "react";
import {
  peekCallManager,
  peekCallManagerInitFailure,
  subscribeCallManager,
  type CallManager,
} from "../managers/CallManager";

/**
 * The CallManager seated now FOR `userId`, or null: none is seated yet (the
 * account is not serving), its teardown reset the manager, or the seated one is
 * another account's. The account check is here, once, because the singleton
 * outlives an account switch and a screen of B must never act through the
 * manager of A (a call would be placed as A) while A's teardown is still
 * running. Follows every seat and reset, so a screen never keeps the instance
 * it saw at mount. `null` is a real state, not a failure: building a
 * manager reports its own errors where it is built.
 */
export function useCallManager(userId: string): CallManager | null {
  const read = useCallback((): CallManager | null => {
    const seated = peekCallManager();
    return seated !== null && seated.getUserId() === userId ? seated : null;
  }, [userId]);
  return useSyncExternalStore(subscribeCallManager, read, read);
}

/**
 * Why the manager for `userId` is not coming, when initializing it failed;
 * null otherwise. `useCallManager` answers null for both "not yet" and "not
 * ever"; this is the second fact.
 */
export function useCallManagerInitFailure(userId: string): Error | null {
  const read = useCallback(() => peekCallManagerInitFailure(userId), [userId]);
  return useSyncExternalStore(subscribeCallManager, read, read);
}
