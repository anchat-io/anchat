// Auth state store (using simple state management - can be replaced with Zustand/Jotai later)
import { openedLink } from "./openedLink";
import type { AuthState } from "@/domain/auth";
import { logger } from "@/infrastructure/logger";
import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";
import { NEVER_PASSES } from "@/infrastructure/phoneStore/phoneStoreEngine";
import { foregroundNap, nextRetryWait, RETRY_FIRST_MS } from "@/shared/foregroundNap";

const AUTH_STATE_KEY = "@anchat:auth_state";

let authState: AuthState = {
  status: "loading", // Start as loading while we restore session
  userId: null,
  rootId: null,
  walletAddress: null,
  chainType: null,
};

const listeners = new Set<(state: AuthState) => void>();

const signedOut = (): AuthState => ({
  status: "unauthenticated",
  userId: null,
  rootId: null,
  walletAddress: null,
  chainType: null,
});

/** What the phone store holds of the session, as the state to publish. Throws when it cannot be read. */
async function readStoredSession(): Promise<AuthState> {
  const stored = await phoneStorage.getItem(AUTH_STATE_KEY);
  if (!stored) return signedOut();
  let restoredState: AuthState | null = null;
  try {
    restoredState = JSON.parse(stored) as AuthState;
  } catch {
    // Read, and not a session: no retry makes it one.
    console.error("[authStore] The stored session is not readable as one");
  }
  // Only restore if FULLY authenticated (not pending_encryption)
  // pending_encryption means user didn't complete mnemonic setup - must restart flow
  if (restoredState?.status === "authenticated" && restoredState.userId) return restoredState;
  if (restoredState?.status === "pending_encryption") {
    console.log("[authStore] Found pending_encryption state - user must complete mnemonic setup");
  }
  // Read, and not a valid session: the one place a stored session is cleared at launch.
  await phoneStorage.removeItem(AUTH_STATE_KEY).catch(() => undefined);
  return signedOut();
}

/**
 * Tells every listener; one that throws is said and does not stop the others, nor become the
 * restore's failure (the stored session is never cleared because a listener failed).
 */
function publish(): void {
  for (const listener of [...listeners]) {
    try {
      listener(authState);
    } catch (error) {
      logger.warn("auth.listener_failed", {
        error: error instanceof Error ? error.name : "unknown",
      });
    }
  }
}

/**
 * One read of the stored session. `read`: it was read and published. `retry`: the read FAILED
 * and may pass later; nothing is published, since an unknown session is never a signed-out one (a
 * published sign-out stops this device's pushes and lets the launch sweep erase the account's
 * notification files). `unopenable`: it never will pass; `store_unopenable` is published, which
 * signs nothing out, erases nothing and unregisters nothing. No screen reads it: the app's restore
 * starts only once the store opened (`onPhoneStoreOpen`), and the store's gate draws a refusal
 * itself (`PhoneStoreGate`); it stays for any caller of the restore that meets one anyway.
 */
async function restoreOnce(): Promise<"read" | "retry" | "unopenable"> {
  let next: AuthState;
  try {
    next = await readStoredSession();
  } catch (error) {
    const raw = (error as { code?: unknown } | null)?.code;
    const code = typeof raw === "string" ? raw : error instanceof Error ? error.name : "unknown";
    logger.warn("auth.session_unread", { code });
    // MUTATION: retried for ever — a store that can never open is a loading screen with no end.
    if (!NEVER_PASSES.has(code)) return "retry";
    next = { ...signedOut(), status: "store_unopenable" };
    authState = next;
    publish();
    return "unopenable";
  }
  authState = next;
  publish();
  return "read";
}

/** The restore in flight: one for the JS context, however many ask. */
let restoring: Promise<void> | null = null;

// Transient lifecycle flag — set true at the start of `performLogout`, reset
// after navigation to /login completes. `AuthProvider` gates the entire
// rendered tree on this flag so no component observes the half-torn-down
// state (clearAllCaches has wiped tables, useLocalFirstBootstrap's shutdown
// task is still queued, GlobalCallOverlay holds stale CallManager listeners,
// etc.). Kept OUTSIDE `AuthState` because logout is a UI-layer ceremony, not
// a persisted auth status. Not in the phone store — every fresh launch starts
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

    // Only persist FULLY authenticated states to the phone store
    // pending_encryption should NOT be persisted - if app is killed during mnemonic setup,
    // user must restart auth flow (this is the security fix for mnemonic bypass)
    if (newState.status === "authenticated") {
      phoneStorage.setItem(AUTH_STATE_KEY, JSON.stringify(newState)).catch(error => {
        console.error("[authStore] Failed to persist state:", error);
      });
    } else if (newState.status === "unauthenticated") {
      // Clear storage when logging out
      phoneStorage.removeItem(AUTH_STATE_KEY).catch(error => {
        console.error("[authStore] Failed to clear state:", error);
      });
    }
    // pending_encryption and loading states are NOT persisted - intentionally
  },

  subscribe: (listener: (state: AuthState) => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },

  /**
   * Restores the session from the phone store and publishes it, once it is known.
   *
   * A read that fails leaves the status as it is (`loading` at launch) and reads again with a
   * backoff (woken by the foreground), until it reads: nothing that stops pushes or erases files
   * runs on a session that is not known. A failure no retry can pass publishes `store_unopenable`
   * and stops. Answers whether the session was read. `once`: a single read (a headless task, which
   * has a budget of its own).
   */
  restoreSession: async (options: { once?: boolean } = {}): Promise<boolean> => {
    if (options.once) return (await restoreOnce()) === "read";
    restoring ??= (async () => {
      // MUTATION: a failed read published as signed out — pushes stop and the launch sweep erases
      //   the account's notification files, for an account that is intact.
      let wait = RETRY_FIRST_MS;
      for (let outcome = await restoreOnce(); outcome === "retry"; outcome = await restoreOnce()) {
        // Woken by the foreground: read at once, and the backoff starts over.
        wait = nextRetryWait(wait, await foregroundNap(wait));
      }
    })().finally(() => {
      restoring = null;
    });
    await restoring;
    return authState.status !== "store_unopenable";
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
      await phoneStorage.removeItem(AUTH_STATE_KEY);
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
      await phoneStorage.removeItem(AUTH_STATE_KEY);
    } catch (error) {
      console.error("[authStore] Failed to clear session:", error);
    }
  },
};
