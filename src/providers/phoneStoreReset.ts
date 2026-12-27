/**
 * The reset the phone-store screen runs when the person asks for it (`PhoneStoreRefusedScreen`):
 * the store that cannot be opened is deleted and made again, and the app goes on signed out, on
 * the step where the 12 words are typed.
 *
 * In order:
 *   1. the reset itself (`PhoneStore.resetUnopenable`): it deletes only for a restore code, the
 *      key item first, the database file last; any other answer deletes nothing and throws, and the
 *      screen says so;
 *   2. the sweeps of what belongs to accounts no longer on this phone, in this same run: the
 *      accounts are listed beside their keys (`deviceRoots.ts`), so the store made new does not
 *      make them unknown, and what no listed account owns goes. They count as the launch's
 *      (`accountSweepsOnce`): the session gate that mounts next does not run them again;
 *   3. the landing recorded for the session gate: the login screen, on the typed 12 words;
 *   4. the store's verdict again (`recheckPhoneStore`): open, and the app's tree mounts
 *      (`PhoneStoreGate`), whose restore starts at the open, reads the new store (nobody signed
 *      in) and lands on the 12 words; refused again, and the screen stays with the new code. Waited for at most
 *      `RESTORE_AGAIN_BOUND_MS`: an open still waiting past it (one that may pass later) leaves
 *      the screen as it was, its button there again, while the verdict goes on and the tree mounts
 *      when it opens.
 *
 * Touches nothing else: no other secure-store item, no account's database or files directly, and
 * nothing on the server. A store that opened after all (`opened`) is only checked again.
 */
import type { PhoneStoreReset } from "@/infrastructure/phoneStore/phoneStoreEngine";
import { logger } from "@/infrastructure/logger";
import { LOGIN_WORDS_HREF } from "@/features/auth/loginRoutes";

/** The longest the screen waits for the verdict after a reset: the gate's slow bound (15 s). */
export const RESTORE_AGAIN_BOUND_MS = 15_000;

export interface PhoneStoreResetDeps {
  reset: () => Promise<PhoneStoreReset>;
  /** The sweeps of accounts no longer on this phone; they stop, erasing nothing, when they cannot tell. */
  accountSweeps: () => Promise<void>;
  /** Records where the session gate goes once it shows the app (`holdGateLanding`). */
  recordLanding: (href: typeof LOGIN_WORDS_HREF) => void;
  /** The store's verdict, again (`recheckPhoneStore`). */
  recheck: () => Promise<unknown>;
  /** How long the verdict is waited for (`RESTORE_AGAIN_BOUND_MS` in the app). */
  boundMs?: number;
}

/** Runs the reset; throws only when the reset itself did not happen (the screen says so). */
export async function resetPhoneStore(deps: PhoneStoreResetDeps): Promise<PhoneStoreReset> {
  const boundMs = deps.boundMs ?? RESTORE_AGAIN_BOUND_MS;
  const outcome = await deps.reset();
  if (outcome === "reset") {
    try {
      await deps.accountSweeps();
    } catch (err) {
      // Best effort, as at launch: the next launch sweeps again.
      logger.warn("phone_store.reset_sweeps_stopped", {
        error: err instanceof Error ? err.name : "unknown",
      });
    }
    // MUTATION: no landing — the login opens on its welcome, not on the 12 words.
    deps.recordLanding(LOGIN_WORDS_HREF);
  }
  // MUTATION: waited for without a bound — an open that keeps waiting leaves the screen's
  // spinner up with no way off.
  await new Promise<void>(resolve => {
    const timer = setTimeout(() => {
      logger.warn("phone_store.reset_restore_slow", { boundMs });
      resolve();
    }, boundMs);
    deps.recheck().then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      err => {
        clearTimeout(timer);
        logger.warn("phone_store.reset_restore_failed", {
          error: err instanceof Error ? err.name : "unknown",
        });
        resolve();
      },
    );
  });
  return outcome;
}
