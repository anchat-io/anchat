/**
 * Erase this device after a fact it verified about its account — silently,
 * once, and only for the account the fact is about. Two facts end here, each
 * with its own eraser built from this one:
 *   - `vanish`: the account was vanished from another device (: a vanish is erasure, on every device, with no
 *     message);
 *   - `removal`: the account removed this device (
 *     option A: a removed device erases itself at once).
 *
 * The erase takes the seed with it, so three things must hold before it runs,
 * each checked here at the moment it starts rather than trusted from a render:
 *
 *   - the account signed in NOW is the one whose record says vanished — read
 *     fresh, so an account switched in between is never erased for another's
 *     vanish;
 *   - no other teardown owns the screen — a Settings vanish erasing this same
 *     account keeps its own progress text, and two wipes must not race;
 *   - one attempt at a time.
 *
 * A failure is logged, never shown, and `run` may be called again — the
 * caller retries when the app comes back to the foreground, where the usual
 * cause (the Keychain refusing while the device is locked) has passed.
 */

/**
 * "busy": another teardown owns the screen — try again once it is done.
 * "not-this-account": nobody signed in, or the signed-in account has no
 * such fact recorded — nothing to erase, and nothing to retry.
 */
type EraseOutcome = "erased" | "busy" | "not-this-account" | "failed";

export interface SilentEraseDeps {
  /** Which fact this eraser acts on: it names the log lines, nothing else. */
  fact: "vanish" | "removal";
  /** The account signed in now, or null. */
  account: () => { rootId: string; userId: string } | null;
  /** A teardown (logout, forget, Settings vanish) owns the screen. */
  tearingDown: () => boolean;
  /** Is THIS user's fact recorded — read fresh, not from a render. */
  recorded: (userId: string) => Promise<boolean>;
  erase: (rootId: string, userId: string) => Promise<void>;
  logger: {
    warn: (msg: string, fields?: Record<string, unknown>) => void;
    error: (msg: string, fields?: Record<string, unknown>) => void;
  };
}

export function makeSilentEraser(deps: SilentEraseDeps): {
  run: () => Promise<EraseOutcome>;
} {
  let inFlight: Promise<EraseOutcome> | null = null;

  const attempt = async (): Promise<EraseOutcome> => {
    const account = deps.account();
    if (!account) return "not-this-account";
    if (deps.tearingDown()) return "busy";
    try {
      if (!(await deps.recorded(account.userId))) {
        // The account changed under the cover, or its record is not there:
        // nothing of THIS account's is erased on another's fact.
        deps.logger.warn(`${deps.fact}.silent_erase_not_this_account`, {});
        return "not-this-account";
      }
    } catch (err) {
      deps.logger.error(`${deps.fact}.silent_erase_check_failed`, {
        error: err instanceof Error ? err.message : String(err),
      });
      return "failed";
    }
    // Asked again AFTER the read, right before the erase: a teardown or an
    // account switch started while it was reading must win, not race.
    const now = deps.account();
    if (!now || now.userId !== account.userId || now.rootId !== account.rootId) {
      return "not-this-account";
    }
    if (deps.tearingDown()) return "busy";
    try {
      await deps.erase(account.rootId, account.userId);
      return "erased";
    } catch (err) {
      deps.logger.error(`${deps.fact}.silent_erase_failed`, {
        error: err instanceof Error ? err.message : String(err),
      });
      return "failed";
    }
  };

  const run = (): Promise<EraseOutcome> => {
    if (!inFlight) {
      inFlight = attempt().finally(() => {
        inFlight = null;
      });
    }
    return inFlight;
  };

  return { run };
}
