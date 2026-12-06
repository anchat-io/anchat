/**
 * App-lock types.
 *
 * The app lock is an ACCESS gate (like the existing biometric lock) — it does
 * NOT encrypt the seed (the seed stays OS-Keychain protected). Exactly one of
 * {off | biometric | pin} is active per account (keyed by rootId).
 */

export type AppLockMethod = "off" | "biometric" | "pin";

export type PinLength = 4 | 6;

export type RequireUnlock = "immediately" | "1min" | "5min";

/**
 * What a destructive trigger does when it fires. Chosen INDEPENDENTLY per
 * trigger (failed-attempts vs duress).
 *  - forgetDevice: wipe ONLY this account's local data + seed on THIS device.
 *    App stays installed, other accounts stay, account is re-importable.
 *    Reversible.
 *  - vanish: the existing account.vanish — permanent, cross-device. Irreversible.
 */
export type DestructAction = "forgetDevice" | "vanish";

/** How the account was originally set up — drives the Forgot-PIN hint. */
export type AuthOrigin = "mnemonic" | "privateKey";

export type FailThreshold = 5 | 10 | 15;

interface DestructConfig {
  /** After N consecutive wrong PINs → action. Default OFF. */
  onFails: { enabled: boolean; after: FailThreshold; action: DestructAction };
  /** A 2nd PIN entered under coercion → action. Default OFF. The salted hash of
   *  the duress PIN lives in pinLock (SecureStore); only enabled+action here. */
  duress: { enabled: boolean; action: DestructAction };
}

/**
 * The single source of truth per account. `method` drives the gate, the
 * lock-screen, and Settings. Biometric and PIN can NEVER coexist.
 */
export interface AppLockSettings {
  method: AppLockMethod;
  requireUnlock: RequireUnlock;
  destruct: DestructConfig;
}

/**
 * Result of a PIN entry. pinLock SIGNALS the outcome (with the action for the
 * destructive cases); it NEVER runs the side-effect — the auth context executes
 * it. This keeps crypto/state separate from navigation/wipe.
 */
export type PinVerifyResult =
  | { kind: "ok" }
  /**
   * The entered PIN matched the DURESS pin → run this action. Counted like a
   * wrong PIN (`attempts`, `remaining`, `retryAt`): when the action cannot run yet (a
   * Vanish with no connection) the screen must read exactly as a wrong PIN.
   */
  | {
      kind: "duress";
      action: DestructAction;
      attempts: number;
      remaining: number | null;
      retryAt: number | null;
      /**
       * The failed-attempts action, when THIS attempt reached its threshold —
       * as a wrong PIN at the same count would have run it. Run when the
       * duress action itself erased nothing, so a duress PIN never does less
       * than a wrong one.
       */
      thresholdAction: DestructAction | null;
    }
  /** Wrong PIN AND the failed-attempts threshold was reached → run this action. */
  | {
      kind: "destruct";
      action: DestructAction;
      attempts: number;
      remaining: number | null;
      retryAt: number | null;
    }
  /** Wrong PIN. `remaining` is attempts left before the fails-destruct fires
   *  (null when that trigger is disabled). `retryAt` is the instant (epoch ms)
   *  of the lockout THIS attempt started, or null when it started none; it is a
   *  different fact from `lockedOut` (a lockout already running when the PIN
   *  was entered) and from `remaining`, so the screen can show both. */
  | { kind: "fail"; attempts: number; remaining: number | null; retryAt: number | null }
  /** Currently inside an escalating lockout window; retry after `retryAt` (ms). */
  | { kind: "lockedOut"; retryAt: number };

/**
 * What the lock screen's PIN entry gets back. `unreadable` is the PIN CHECK
 * itself failing (a store that would not read): not a wrong PIN, nothing unlocks,
 * and the screen says so instead of "Wrong PIN". A PIN that did not
 * match has already been counted by then; one that was never compared has not.
 */
export type PinUnlockResult = PinVerifyResult | { kind: "unreadable" };

/** What the lock screen learns when it reads the lockout that is running now. */
export type PinLockoutRead =
  { kind: "open" } | { kind: "locked"; retryAt: number } | { kind: "unreadable" };
