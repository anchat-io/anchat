/**
 * The session's restore at launch, as the auth gate waits for it (`AuthProvider`).
 *
 * The gate leaves its loading screen only once the session is KNOWN: signed in (and the account's
 * encryption set up, or its recovery asked for), or signed out. Two waits never end it:
 *
 *   - `store_unopenable`: the phone store cannot be opened as it stands. Not met in the app: the
 *     restore starts only once the store opened (`onPhoneStoreOpen`, `AuthProvider`), and the
 *     store's gate draws a refusal itself and runs the reset asked for there (`PhoneStoreGate`,
 *     `phoneStoreReset.ts`). Kept as a defence: nothing is set up over a session that is not known.
 *   - an error of the restore itself: said by name, and the stored session is LEFT as it is. A
 *     session that is not a valid one is cleared where it is read (`authStore`), never here: a
 *     listener or a step that throws is not a reason to sign the person out.
 */
import type { AuthState } from "@/domain/auth";

export interface RestoreAtLaunchDeps {
  restoreSession: () => Promise<unknown>;
  getState: () => AuthState;
  /** The signed-in account's encryption: true when ready, false when deferred or recovery asked. */
  initializeEncryption: (userId: string) => Promise<boolean>;
  onSignedIn: (userId: string) => void;
  /** The gate's two flags: encryption ready, restore over. */
  settle: () => void;
  say: (message: string, error: unknown) => void;
  /**
   * The iPhone reinstall rule (`reinstallLeftovers.ts`): after the session is read and before
   * the gate settles, so no sign-in is under way. Never throws.
   */
  eraseReinstallLeftovers: () => Promise<unknown>;
  /**
   * The signed-in account's registry entry, healed with its ids when missing
   * (`healSignedInEntry`). Not waited for: the gate does not hold on it. Never throws.
   */
  healEntry: (state: AuthState) => Promise<void>;
}

/** Runs the restore; the gate settles (`settle`), or it waits and its loading screen stays. */
export async function restoreAtLaunch(deps: RestoreAtLaunchDeps): Promise<void> {
  try {
    await deps.restoreSession();
    const state = deps.getState();
    // MUTATION: settled — the gate leaves loading with nobody known, onto the login screen.
    if (state.status === "store_unopenable") return;
    // MUTATION: after the sign-in — the rule erases the account that is signing in.
    await deps.eraseReinstallLeftovers();
    if (state.status === "authenticated" && state.userId) {
      deps.onSignedIn(state.userId);
      // MUTATION: not healed — a session whose entry was lost stays unlisted for good.
      void deps.healEntry(state);
      await deps.initializeEncryption(state.userId);
    }
    deps.settle();
  } catch (error) {
    // MUTATION: the stored session cleared here — a good session removed because a step threw.
    deps.say("auth.restore_failed", error);
  }
}
