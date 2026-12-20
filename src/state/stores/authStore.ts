// Auth state store (using simple state management - can be replaced with Zustand/Jotai later)
import { openedLink } from "./openedLink";
import type { AuthState } from "@/domain/auth";
import AsyncStorage from "@react-native-async-storage/async-storage";

const AUTH_STATE_KEY = "@anchat:auth_state";

let authState: AuthState = {
  status: "loading", // Start as loading while we restore session
  userId: null,
  rootId: null,
  walletAddress: null,
  chainType: null,
};

const listeners = new Set<(state: AuthState) => void>();

// Transient lifecycle flag — set true at the start of `performLogout`, reset
// after navigation to /login completes. `AuthProvider` gates the entire
// rendered tree on this flag so no component observes the half-torn-down
// state (clearAllCaches has wiped tables, useLocalFirstBootstrap's shutdown
// task is still queued, GlobalCallOverlay holds stale CallManager listeners,
// etc.). Kept OUTSIDE `AuthState` because logout is a UI-layer ceremony, not
// a persisted auth status. Not in AsyncStorage — every fresh launch starts
// with isLoggingOut=false.
let loggingOut = false;
// Optional overlay message for the teardown gate. Plain logout leaves it null
// (LoadingOverlay falls back to its default "Signing you out…"); a Vanish sets
// "Deleting your account…" so a destructive, irreversible teardown is not
// mislabelled as an ordinary sign-out.
let loggingOutMessage: string | null = null;
// When true, the teardown gate renders a BLANK themed screen instead of the
// "Signing you out…" overlay (duress wipe — no self-announcing text).
let loggingOutSilent = false;
const logoutListeners = new Set<(value: boolean) => void>();

export const authStore = {
  getState: (): AuthState => authState,

  setState: (newState: AuthState) => {
    authState = newState;
    listeners.forEach(listener => listener(authState));

    // Only persist FULLY authenticated states to AsyncStorage
    // pending_encryption should NOT be persisted - if app is killed during mnemonic setup,
    // user must restart auth flow (this is the security fix for mnemonic bypass)
    if (newState.status === "authenticated") {
      AsyncStorage.setItem(AUTH_STATE_KEY, JSON.stringify(newState)).catch(error => {
        console.error("[authStore] Failed to persist state:", error);
      });
    } else if (newState.status === "unauthenticated") {
      // Clear storage when logging out
      AsyncStorage.removeItem(AUTH_STATE_KEY).catch(error => {
        console.error("[authStore] Failed to clear state:", error);
      });
    }
    // pending_encryption and loading states are NOT persisted - intentionally
  },

  subscribe: (listener: (state: AuthState) => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },

  // Restore session from AsyncStorage
  restoreSession: async (): Promise<void> => {
    try {
      const stored = await AsyncStorage.getItem(AUTH_STATE_KEY);

      if (stored) {
        const restoredState = JSON.parse(stored) as AuthState;

        // Only restore if FULLY authenticated (not pending_encryption)
        // pending_encryption means user didn't complete mnemonic setup - must restart flow
        if (restoredState.status === "authenticated" && restoredState.userId) {
          authState = restoredState;
          listeners.forEach(listener => listener(authState));
          return;
        }

        // If pending_encryption, treat as unauthenticated - user must complete mnemonic
        if (restoredState.status === "pending_encryption") {
          console.log(
            "[authStore] Found pending_encryption state - user must complete mnemonic setup",
          );
        }
      }

      // No valid session found
      authState = {
        status: "unauthenticated",
        userId: null,
        rootId: null,
        walletAddress: null,
        chainType: null,
      };
      listeners.forEach(listener => listener(authState));
    } catch (error) {
      console.error("[authStore] Failed to restore session:", error);
      authState = {
        status: "unauthenticated",
        userId: null,
        rootId: null,
        walletAddress: null,
        chainType: null,
      };
      listeners.forEach(listener => listener(authState));
    }
  },

  // Logout lifecycle flag — see top-of-file comment for semantics.
  getIsLoggingOut: (): boolean => loggingOut,

  /** Optional overlay message set alongside the gate (null → overlay default). */
  getLoggingOutMessage: (): string | null => loggingOutMessage,

  /** True when the gate should render a BLANK themed screen (no spinner, no
   *  text) instead of the LoadingOverlay. Used by the App-Lock destruct:
   * a duress wipe must not announce itself — after the duress
   *  PIN the screen just goes dark and lands on login, revealing nothing. */
  getIsLoggingOutSilent: (): boolean => loggingOutSilent,

  setLoggingOut: (value: boolean, message?: string, silent?: boolean): void => {
    if (loggingOut === value) return;
    // A link held for a sign-in never outlives the account's teardown, the duress
    // wipe included: dropped before anything of the teardown is drawn.
    // MUTATION: dropped only on a teardown that is not silent — after a duress wipe
    // the login screen tells of the link, or opens it under the next account.
    if (value) openedLink.drop();
    loggingOut = value;
    loggingOutMessage = value ? (message ?? null) : null;
    loggingOutSilent = value ? !!silent : false;
    logoutListeners.forEach(listener => listener(loggingOut));
  },

  subscribeLoggingOut: (listener: (value: boolean) => void) => {
    logoutListeners.add(listener);
    return () => logoutListeners.delete(listener);
  },

  // Remove ONLY the persisted session key, leaving the in-memory authState
  // untouched. Used at the very START of a destructive wipe (appLockDestruct):
  // if the wipe is interrupted (crash / reload) mid-way, a fresh launch must
  // NOT restoreSession() the now-seedless account into an encryption-error loop.
  // We deliberately do NOT flip in-memory state here — that would trigger the
  // logout teardown (infra dispose) while we still need the db handle to wipe.
  clearPersistedSession: async (): Promise<void> => {
    try {
      await AsyncStorage.removeItem(AUTH_STATE_KEY);
    } catch (error) {
      console.error("[authStore] Failed to clear persisted session:", error);
    }
  },

  // Clear session (for logout)
  clearSession: async (): Promise<void> => {
    // Update state immediately
    authState = {
      status: "unauthenticated",
      userId: null,
      rootId: null,
      walletAddress: null,
      chainType: null,
    };
    listeners.forEach(listener => listener(authState));

    // Clear from storage
    try {
      await AsyncStorage.removeItem(AUTH_STATE_KEY);
    } catch (error) {
      console.error("[authStore] Failed to clear session:", error);
    }
  },
};
