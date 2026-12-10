/**
 * SessionRecoveryController — the single authority that recovers a
 * persisted-authenticated session whose wallet is not yet unlocked
 * (cold-boot-before-first-unlock, transient SecItem error, VoIP wake on a
 * locked device), WITHOUT ever tearing the session down on a transient lock and
 * WITHOUT ever touching an account other than the one authStore currently names.
 *
 * Root cause it fixes: recovery used to collapse three distinct
 * conditions into "threw → clearSession()":
 *   ABSENT          credential genuinely missing       → re-onboard (clearSession)
 *   LOCKED          exists but keychain not readable    → wait + retry, NEVER clear
 *   present         the value                           → unlock → live
 *
 * Invariants:
 *  I1  latch the target rootId ONCE from authStore at recover() entry; never
 *      re-read authStore mid-run and never use SeedStorage.getActiveWallet for
 *      the decision (it swallows errors to null and can be stale).
 *  I3  clearSession() only on a CONFIRMED absence; FORBIDDEN on KeychainLockedError
 *      or any transient unlock failure.
 *  I5  exposes a single observable state for the UI (SessionRecoveryBanner).
 *  I6  single in-flight promise → duplicate unlock signals coalesce, never
 *      double-unlock / double-clear / act on a stale rootId.
 *  I8  the unlock signal (AppState→active / biometric pass / the phone's unlock,
 *      heard as a history vault opening) only PROMPTS a retry; the attempt's own
 *      keychain read decides locked vs live.
 *
 * The SDK `unlock(pwd)` + live `isUnlocked` arrive via React hooks, so
 * WalletAutoUnlockAgent feeds them in through setWalletRefs(); this controller
 * owns the classification, retry, and the recovery-time clearSession.
 */

import { AppState, type AppStateStatus, type NativeEventSubscription } from "react-native";
import { authStore } from "@/state/stores/authStore";
import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { readInternalPassword } from "@/features/auth/services/WalletAuthService";
import { walletStorage } from "@/infrastructure/sdk/PrefixedWalletStorage";
import { getConnectionLayer } from "@/infrastructure/sync/connection/ConnectionLayer";
// Imported from the file (not the @/infrastructure/auth index) and called
// lazily inside runRecover so there is no module-init cycle.
import { getJwtSessionManager } from "@/infrastructure/auth/JwtSessionManager";
import { isDeviceLockWait } from "@/shared/keychain/keychainLock";
import { onHistoryVaultUnlocked } from "@/data/crypto/v2/historyUnlockSignal";
import { HistoryKeyError } from "@/data/crypto/v2/historyVault";
import { logger } from "@/infrastructure/logger";

export type RecoveryState = "idle" | "locked" | "recovering" | "live" | "needs_onboarding";

type UnlockFn = (password: string) => Promise<void>;

// A wallet unlock that never resolves/rejects would otherwise wedge the
// walletStorage mutex AND leave the controller stuck in "recovering" (inFlight
// never clears) — and the banner painted. Bound it: on timeout we throw, the
// mutex moves on, and recover() lands in "locked" so a Retry / next unlock
// signal can re-attempt.
const UNLOCK_TIMEOUT_MS = 10000;

class SessionRecoveryController {
  private state: RecoveryState = "idle";
  private listeners = new Set<(s: RecoveryState) => void>();
  private inFlight: Promise<void> | null = null;

  // One authoritative force-recovery per lock episode. JwtSessionManager
  // re-emits `wallet_needs_unlock` on EVERY refresh attempt while the wallet is
  // locked; force-recovering on each would hot-loop with no backoff when unlock()
  // resolves but the SDK stays/re-locks. Consumed when a
  // force run STARTS; re-armed only by a genuine progress/opportunity signal —
  // a successful refresh (`refresh_succeeded`), app foreground (AppState→active),
  // or biometric pass (notifyUnlockSignal). A pathological episode therefore
  // forces exactly once, then parks until the user/runtime gives a fresh edge.
  private forceAttemptConsumed = false;

  // Live SDK refs fed by WalletAutoUnlockAgent (the hooks are React-only).
  private unlockFn: UnlockFn | null = null;
  private lockFn: (() => void) | null = null;
  private getIsUnlocked: () => boolean = () => false;

  // The phone was unlocked while an attempt was in flight (onDeviceUnlocked).
  private retryAfterInFlight = false;

  private appStateSub: NativeEventSubscription | null = null;
  private started = false;

  // Suppresses recovery while an explicit account switch (handleAccountTap) is
  // in flight. During a switch the switch path itself owns lock→setPrefix→unlock
  // for the INCOMING account; without this, the lockWallet() at the start of the
  // switch drops isUnlocked → the agent fires recover(), which latches the still-
  // current (OLD) authStore.rootId (the status flip to the new account happens
  // later, in handleAuthenticate) and could re-point the prefix back to the old
  // account after the switch — a real multi-account race. It also stops the
  // banner flickering "recovering" on every switch.
  private switchInProgress = false;

  getState(): RecoveryState {
    return this.state;
  }

  subscribe(fn: (s: RecoveryState) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private setState(next: RecoveryState): void {
    if (this.state === next) return;
    this.state = next;
    logger.info("session.recovery.state", { state: next });
    for (const fn of this.listeners) {
      try {
        fn(next);
      } catch {
        /* a listener must never break the controller */
      }
    }
  }

  /**
   * WalletAutoUnlockAgent calls this every render so the controller always
   * holds the live SDK `unlock` + a getter for the current `isUnlocked`.
   */
  setWalletRefs(unlock: UnlockFn, getIsUnlocked: () => boolean, lock: () => void): void {
    this.unlockFn = unlock;
    this.getIsUnlocked = getIsUnlocked;
    this.lockFn = lock;
  }

  /**
   * Lock the SDK wallet from outside React.
   *
   * The wallet used to be unmounted by the logout gate, and that unmount was
   * what destroyed the decrypted key material. Now that WalletProvider outlives
   * the session gate, teardown has to lock it explicitly — including the
   * app-lock destruct paths, which run from a plain module with no hooks in
   * scope. Returns false when no wallet is mounted, so a caller can tell "there
   * was nothing to lock" from "the lock ran".
   */
  lockWallet(): boolean {
    if (!this.lockFn) return false;
    this.lockFn();
    return true;
  }

  /**
   * Register the deterministic unlock-signal source (AppState→active). Idempotent
   * — safe to call on every agent mount. The biometric-pass edge is delivered
   * imperatively via notifyUnlockSignal().
   */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.appStateSub = AppState.addEventListener("change", (s: AppStateStatus) => {
      if (s !== "active") return;
      // Foregrounding is a genuine unlock opportunity → re-arm the one-shot force
      // budget so a pathological episode that exhausted it can re-attempt.
      this.forceAttemptConsumed = false;
      // Foregrounding only PROMPTS a retry; recover()'s own read is the
      // verdict. A VoIP wake before the first device-unlock-since-boot will
      // still read-throw and re-park 'locked'.
      if (this.state === "locked") void this.recover();
    });
    // A successful refresh proves the session recovered → re-arm the force budget
    // so a LATER lock episode (including a foreground auto-lock that never crosses
    // an AppState edge) gets a fresh authoritative attempt.
    // Singleton lifetime = app lifetime, so this subscription is never removed
    // (mirrors appStateSub); start() is guarded idempotent.
    getJwtSessionManager().on("refresh_succeeded", this.rearmForceBudget);
    // The phone's unlock. A call that cold-starts the app over
    // the keyguard parks the session `locked` (the wallet's password is under the history
    // key); the person unlocking the phone while the call screen is up is no AppState edge
    // (the activity shown over the keyguard stays resumed), so without this the session
    // stayed locked after the call until Retry. Heard on the vault REGISTRY's signal, not
    // on a vault: it needs no stack to exist when this starts, and survives account switches
    // and stacks rebuilt (a forgotten vault fires nothing). An edge: once per vault opening.
    // Never removed (singleton lifetime, as appStateSub).
    onHistoryVaultUnlocked(() => this.onDeviceUnlocked());
  }

  /**
   * The phone was unlocked: a genuine unlock opportunity (re-arms the force budget, as
   * the other signals do) and a PROMPT to retry. An attempt already in flight
   * started before this unlock and read a locked keychain: it is asked again once it
   * settles, if it settles `locked` — once, so an unlock is never lost to the race and
   * never loops.
   */
  private onDeviceUnlocked(): void {
    this.forceAttemptConsumed = false;
    if (this.inFlight) {
      this.retryAfterInFlight = true;
      return;
    }
    if (this.state === "locked") void this.recover();
  }

  /** Re-arm the one-shot force-recovery budget (a genuine progress/edge signal). */
  private rearmForceBudget = (): void => {
    this.forceAttemptConsumed = false;
  };

  /** External unlock signal (biometric pass = device is now unlocked). */
  notifyUnlockSignal(): void {
    // Biometric pass is a genuine unlock opportunity → re-arm the force budget.
    this.forceAttemptConsumed = false;
    if (this.state === "locked") void this.recover();
  }

  /**
   * Account-switch guard. handleAccountTap calls begin() before its
   * lockWallet()/setPrefix()/unlock() sequence and end() in a finally, so the
   * controller stands down for the duration — the switch owns the unlock and
   * recover() must not race it with the stale (pre-flip) rootId.
   */
  beginAccountSwitch(): void {
    this.switchInProgress = true;
  }
  endAccountSwitch(): void {
    this.switchInProgress = false;
  }

  /**
   * Idempotent, single-in-flight recovery attempt.
   *
   * `force: true` is the AUTHORITATIVE path driven by JwtSessionManager when it
   * proves (via a failed tier-2 SIWE) that the SDK wallet is locked. It skips
   * the hook-derived `isUnlocked` early-return because that signal can be
   * STALE-TRUE while the SDK is actually locked (the divergence that left the
   * session dead-looping: JwtSession knew it was locked, the hook didn't, so the
   * controller never recovered). The unlock is idempotent if the SDK truly is
   * unlocked, so forcing is safe.
   *
   * Bounded to ONE force run per lock episode via `forceAttemptConsumed`:
   * the manager re-emits on every refresh attempt while locked, so an
   * un-bounded force would hot-loop when unlock() resolves but the SDK stays
   * locked. The budget re-arms only on a genuine progress/opportunity signal.
   */
  recover(opts?: { force?: boolean }): Promise<void> {
    // The explicit switch path owns lock→unlock for the incoming account.
    if (this.switchInProgress) return Promise.resolve();
    // A deliberate logout/teardown owns the wallet the same way: performLogout
    // raises the isLoggingOut gate FIRST, then locks the wallet as one of its
    // steps while authStore.status is still "authenticated" (cleared last). The
    // resulting isUnlocked→false would otherwise drive a recover() that
    // re-unlocks the wallet mid-teardown and fights rpc.stop / clearSession,
    // deadlocking the logout on a stuck overlay. Stand down for the
    // duration — the mirror of switchInProgress. Bounded: performLogout clears
    // the gate in its finally (success and error paths).
    if (authStore.getIsLoggingOut()) return Promise.resolve();
    const force = opts?.force === true;

    // One authoritative force per lock episode. A consumed budget means the
    // prior force already ran and the wallet did NOT become usable (the manager
    // re-emitted) — forcing again would hot-loop. Stand down and wait for a
    // re-arm signal. Do NOT touch state here: the prior recover owns it, and its
    // optimistic "live" must not be downgraded to a false "locked".
    if (force && this.forceAttemptConsumed) {
      logger.info("session.recovery.force_suppressed", { state: this.state });
      return Promise.resolve();
    }

    // Coalesce into any in-flight run. A force may ride an in-flight NON-force
    // run that then early-returns "live" on the stale hook (no real recovery) —
    // but the budget is consumed ONLY when a force run actually starts (below),
    // so a coalesced force leaves it un-consumed and the manager's next emit
    // re-forces with no in-flight to ride: one-cycle self-correction, never a
    // hot loop, never a stuck state.
    if (this.inFlight) return this.inFlight;

    if (force) {
      // Consume the budget only when the force run actually STARTS (never when
      // suppressed or coalesced) and emit the one divergence diagnostic — the
      // authoritative "SDK locked, hook said otherwise" record.
      this.forceAttemptConsumed = true;
      logger.info("session.recovery.bridge", {
        trigger: "jwt_wallet_locked",
        hookIsUnlocked: this.getIsUnlocked(),
        state: this.state,
      });
    }

    this.inFlight = this.runRecover(force).finally(() => {
      this.inFlight = null;
      // An unlock heard while this run was reading (onDeviceUnlocked): one more run, only
      // if this one ended `locked`.
      if (this.retryAfterInFlight) {
        this.retryAfterInFlight = false;
        if (this.state === "locked") void this.recover();
      }
    });
    return this.inFlight;
  }

  private async runRecover(force: boolean): Promise<void> {
    // Latch the target ONCE; the rest of this method uses only `rootId`.
    const auth = authStore.getState();
    if (auth.status !== "authenticated" || !auth.rootId) {
      this.setState("idle");
      return;
    }
    const rootId = auth.rootId;

    // Already unlocked (e.g. fresh signup / sign-in unlocked in-place) → done.
    // The force path (driven by JwtSessionManager when it PROVES the wallet is
    // locked via a failed tier-2 SIWE) must NOT trust this hook-derived signal:
    // it can be STALE-TRUE while the SDK wallet is actually locked — the exact
    // divergence that dead-looped the session (JwtSession knew, the hook didn't,
    // so the controller short-circuited to "live" here and never recovered). In
    // force mode we skip straight to the authoritative keychain read + unlock
    // below; the unlock is idempotent if the SDK genuinely is already unlocked.
    if (!force && this.getIsUnlocked()) {
      this.setState("live");
      return;
    }

    // Refs not wired yet (agent hasn't rendered) → park; the agent drives a
    // retry once it mounts. Never clearSession here.
    if (!this.unlockFn) {
      this.setState("locked");
      return;
    }

    this.setState("recovering");

    // hasSeed: LOCKED → wait; ABSENT(false) → re-onboard; present → continue.
    let seedExists: boolean;
    try {
      seedExists = await SeedStorage.hasSeed(rootId);
    } catch (err) {
      if (isDeviceLockWait(err)) {
        this.setState("locked");
        return;
      }
      logger.error("session.recovery.hasSeed_error", { error: String(err) });
      this.setState("locked");
      return;
    }
    if (!seedExists) {
      // CONFIRMED ABSENT — partially-onboarded / no seed for this rootId.
      logger.warn("session.recovery.needs_onboarding", { reason: "no_seed" });
      this.setState("needs_onboarding");
      await authStore.clearSession();
      return;
    }

    // prefix + read-password + unlock, serialized so no background read spans
    // two account namespaces. The body resolves to:
    //   "ok"      → unlocked
    //   "absent"  → password gone (encrypted store unrecoverable) → re-onboard
    // and throws on a locked keychain (typed) or an unlock failure.
    let outcome: "ok" | "absent";
    try {
      outcome = await walletStorage.runExclusive(async () => {
        walletStorage.setPrefix(rootId);
        // Keep the SDK session storage pointed at this account too, so a refresh
        // during/after recovery reads THIS account's jwt/refreshToken slot.
        getConnectionLayer().setSessionAccount(rootId);
        // Throws KeychainLockedError while locked, and in the moment the key store lags the
        // phone's unlock: parked `locked`, and the history key becoming readable (the vault
        // registry's signal, asked again until the key store catches up) runs this again.
        const pwd = await readInternalPassword();
        if (pwd === null) return "absent" as const;
        // Bound the unlock so a hung SDK call cannot wedge the mutex / stick the
        // controller in "recovering". The leaked unlock promise (if it ever
        // settles) is harmless; the timeout reject lands us in "locked".
        await Promise.race([
          this.unlockFn!(pwd),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("wallet unlock timed out")), UNLOCK_TIMEOUT_MS),
          ),
        ]);
        return "ok" as const;
      });
    } catch (err) {
      if (isDeviceLockWait(err)) {
        this.setState("locked");
        return;
      }
      // WALLET_LOCKED / SDK init hiccup / any other unlock error → LOCKED + retry
      // on the next unlock signal. NEVER clearSession: a transient unlock
      // failure is not a definitive absence.
      // The wallet's history key itself gone, wrong or not handed over: a real key failure,
      // said as one (still `locked`, never a clear). Anything else stays a warning.
      if (isHistoryKeyFailure(err)) {
        logger.error("session.recovery.unlock_failed", err, { cause: "history_key" });
      } else {
        logger.warn("session.recovery.unlock_failed", { error: String(err) });
      }
      this.setState("locked");
      return;
    }

    if (outcome === "absent") {
      logger.warn("session.recovery.needs_onboarding", { reason: "no_password" });
      this.setState("needs_onboarding");
      await authStore.clearSession();
      return;
    }

    // Unlock succeeded. Nothing more to tell the session manager: it holds the
    // wallet itself, and an unlock is a wallet state change it is told about —
    // if a refresh was owed to the wallet (tier 2 found it locked and asked for
    // this recovery), that state change runs it. This used to hand the manager a
    // corrected copy of `isUnlocked` and ask it to retry, because the copy came
    // from a React hook that could be STALE-TRUE; with no copy there is
    // nothing to correct.
    this.setState("live");
  }
}

/**
 * The history key failed for a reason that is not the lock: a `HistoryKeyError`, or the wallet
 * password's own "no key" (`atrest.history_key_lost`, WalletAuthService).
 */
function isHistoryKeyFailure(err: unknown): boolean {
  if (err instanceof HistoryKeyError) return true;
  const message = err instanceof Error ? err.message : String(err);
  return /atrest\.history_key_(lost|wrong|unavailable)/.test(message);
}

export const sessionRecoveryController = new SessionRecoveryController();
