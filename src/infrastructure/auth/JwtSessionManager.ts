/**
 * JwtSessionManager — owns the JWT lifecycle (refresh schedule + execution).
 *
 * State machine — NO polling. Every transition is event-driven:
 *
 *   idle           auth.status !== "authenticated" — no timer, no work
 *   scheduled      one-shot timer pending at exp - 60s
 *   firing         refresh in flight (no timer)
 *   wallet_locked  a refresh could not sign because the wallet could not (not
 *                  attached, locked, or no active account — `walletFact`
 *                  names which) — wait for the wallet's next state change
 *                  (no timer). Held with or without a JWT: a cold start has
 *                  none, and that is exactly when it is needed.
 *   wallet_not_ready  a valid JWT, a wallet that cannot sign, and NO refresh
 *                  owed: nothing is scheduled until the wallet can sign
 *                  (evaluate arms the timer then). The reason names the fact.
 *   expired_wait   JWT past exp (or missing/malformed) — wait for external
 *                  refresh (reactive 401 path / requestRefresh, or an
 *                  authStore / appstate re-evaluate)
 *
 * Trigger sources (all event-driven, no recurring setTimeout):
 *
 *   T1  authStore.subscribe                       status changes
 *   T2  wallet.onStateChange (attachWallet)       wallet locked / unlocked /
 *                                                 account selected
 *   T3  ConnectionLayer.on("auth:expired")        JWT cleared
 *   T4  Timer fires (single one-shot per cycle)   exp - 60s reached
 *   T5  requestRefresh()                          reactive 401 path
 *
 * Refresh pipeline (preserves the 2-tier flow):
 *
 *   Tier 1: client.auth.refresh() via refresh_token, with the device key's
 *           proof (refreshWithDeviceKey). ~150ms, no wallet
 *           access needed. SDK mutates currentJwt internally.
 *   Tier 2: silent SIWE re-sign via siweReauth. Requires the wallet attached,
 *           unlocked and with an active account, read from the wallet at the
 *           moment of use (walletHandle.ts), never from a copy.
 *
 * Tier-1 transient errors do NOT fall through to tier-2 (since
 * gateway 0.122.48): rolling gateway restarts surface as HTTP 503 +
 * Retry-After (they used to be mis-reported as 401), and network-level
 * failures mean the gateway never ruled on the identity at all. SIWE
 * cannot succeed against the same unreachable gateway — and on a
 * VoIP-woken locked device it parks the machine in wallet_locked, starving
 * refresh exactly when an incoming call needs it. Instead we schedule a
 * bounded tier-1 retry (honoring retry_after when the envelope carries
 * one), wallet-independent — tier-1 only needs the stored refresh_token.
 * SIWE is reserved for genuine auth verdicts (401/403, missing refresh
 * token).
 *
 * On tier-2 wallet-not-ready: defer (transition to wallet_locked, remember
 * that the refresh is waiting, and run it again on the wallet's next state
 * change that makes it ready). On hard tier-2 failure: clearSession
 * → authStore flips → T1 transitions to idle.
 *
 * Diagnostics: getDiagnostics() exposes counters for tier-1
 * silent refresh_token expiry, without depending on console-log scraping.
 * Survives the singleton lifetime — never disposed in production.
 *
 * Step 1 compat: registers as the sole jwtRefreshBus agent so the 7
 * existing dynamic-import call sites continue to work. Step 2 swaps
 * those direct to getJwtSessionManager() and deletes the bus.
 *
 * The wallet reaches the manager once, as the SDK's own instance
 * (JwtRefreshAdapter.attachWallet), not as hook values copied on every render.
 */

import { AppState, type AppStateStatus } from "react-native";
import { EventEmitter } from "@/shared/EventEmitter";
import { authStore } from "@/state/stores/authStore";
import { parseJwtExp, decodeJwtPayload, getJwtAccountId } from "@/auth/jwt";
import { isDefinitiveSignInFailure, isDeviceRevokedRefusal } from "@/auth/signInFailure";
import { logger } from "@/infrastructure/logger";
import { getConnectionLayer } from "@/infrastructure/sync/connection";
import { setSessionRenewer } from "@/infrastructure/sync/connection/ConnectionLayer";
import { siweReauth } from "@/features/auth/services/WalletAuthService";
import { refreshWithDeviceKey } from "@/infrastructure/auth/deviceSessionKey";
import {
  attestSession,
  noteRefreshAttestation,
  refreshAssertionFor,
} from "@/infrastructure/auth/deviceAttestation";
import { planTier1Failure } from "@/infrastructure/auth/refreshClassification";
import {
  isWalletLockedError,
  makeWalletLockedError,
  NoRefreshTokenStored,
  RefreshAbandoned,
} from "@/infrastructure/auth/refreshErrors";
import { actOnGatewayRevocation } from "@/infrastructure/auth/removedDeviceErase";
import { signWithinBudget } from "@/infrastructure/auth/tier2Sign";
import {
  refreshAbandonedReason,
  refreshBegan,
  sessionSlotMismatch,
  unaskedRunStandDown,
} from "@/infrastructure/auth/refreshStandDown";
import {
  describeWalletFact,
  readWallet,
  walletFactOf,
  type OwedFact,
  type WalletFact,
  type WalletHandle,
} from "@/infrastructure/auth/walletHandle";
import {
  SCHEDULE_FLOOR_MS,
  SCHEDULE_LEAD_MS,
  TIER1_MAX_TRANSIENT_RETRIES,
  type Diagnostics,
  type SessionState,
} from "@/infrastructure/auth/jwtSessionTypes";

class JwtSessionManager extends EventEmitter {
  private state: SessionState = "idle";
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<void> | null = null;
  /** The SDK wallet, attached once by JwtRefreshAdapter; read live (walletHandle.ts). */
  private wallet: WalletHandle | null = null;
  private walletUnsub: (() => unknown) | null = null;
  private lastWalletFact: WalletFact = "not_attached";
  /**
   * The wallet fact a refresh ended on: set when tier 2 could not sign because
   * the wallet could not, so the refresh is OWED. Cleared when it runs again on
   * the wallet's next state change that makes it ready, when any refresh
   * succeeds, and on sign-out. This is what "wallet_locked — wait for unlock"
   * always claimed and never kept: with no JWT (every cold start) evaluate()
   * turned wallet_locked into expired_wait one tick later, and the wallet
   * becoming ready afterwards had nothing to re-fire.
   */
  private refreshBlockedOnWallet: OwedFact | null = null;
  private authStoreUnsub: (() => void) | null = null;
  private appStateSub: { remove: () => void } | null = null;
  private lastAppState: AppStateStatus = AppState.currentState;
  /** Consecutive tier-1 transient failures. Reset on any successful refresh. */
  private tier1RetryAttempts = 0;
  /**
   * Absolute deadline (epoch ms) of the pending tier-1 transient retry.
   * Set by runRefresh's tier-1 transient branch; while non-null, EVERY
   * evaluate() re-arms the retry timer toward this deadline (level-
   * triggered) instead of letting the expired_wait / wallet_locked
   * branches cancel it — an intervening trigger (wallet unlock, foreground
   * transition, authStore write) must not silently kill the retry in the
   * VoIP-wake scenario this exists for. Cleared when the attempt it
   * scheduled actually starts (top of runRefresh), on sign-out, and on
   * exhaustion (never set again). evaluate stays the single scheduling
   * authority; the retry bypasses the JWT-exp and walletReady gates because
   * tier-1 needs only the stored refresh_token.
   */
  private tier1RetryAt: number | null = null;
  private diagnostics: Diagnostics = {
    state: "idle",
    tier1Failures: 0,
    lastTier1At: null,
    lastTier1Error: null,
    tier2Failures: 0,
    lastTier2At: null,
    lastTier2Error: null,
    lastRefreshAt: null,
    lastRefreshSuccess: null,
    lastTransitionReason: "init",
    deferrals: 0,
    lastDeferralAt: null,
    walletFact: "not_attached",
    refreshBlockedOnWallet: null,
    lastTier1Skipped: null,
  };

  constructor() {
    super();
    this.authStoreUnsub = authStore.subscribe(() => this.evaluate("authStore"));
    const conn = getConnectionLayer();
    conn.on("auth:expired", () => this.evaluate("connectionLayer:expired"));

    // AppState awareness — iOS suspends the JS thread when the app is
    // backgrounded, so any pending setTimeout (our proactive refresh)
    // freezes mid-flight. On resume we re-evaluate against the
    // post-suspension JWT exp: if expired we go to expired_wait (reactive
    // path takes over on next RPC); if fresh we re-schedule with the
    // correct remaining delay; if close to exp we fire soon. Without this
    // hook, after a long background the proactive cycle never resumes
    // until some external trigger kicks it.
    this.appStateSub = AppState.addEventListener("change", (next: AppStateStatus) => {
      const prev = this.lastAppState;
      this.lastAppState = next;
      if (next === "active" && prev !== "active") {
        this.evaluate("appstate:foreground");
      }
    });

    // The SDK's own 401 renewal joins this manager's single-flight: one owner
    // spends the rotating refresh token (ConnectionLayer routedSessionRefresher).
    setSessionRenewer(this.renewForSdk);

    // Cold-boot evaluation in case authStore is already authenticated
    // (persisted session) by the time the manager is constructed.
    this.evaluate("init");
  }

  /** What the SDK's 401 renewal runs: this manager's refresh, joined. */
  private readonly renewForSdk = (): Promise<void> => this.requestRefresh();

  /**
   * Hand the manager the SDK wallet (JwtRefreshAdapter, once per wallet
   * instance). Returns the detach. From here the manager READS the wallet at
   * the moment of use and is TOLD when its state changes, so nothing depends on
   * when a React render happened to run (walletHandle.ts).
   */
  attachWallet(wallet: WalletHandle): () => void {
    this.detachWallet();
    this.wallet = wallet;
    this.walletUnsub = wallet.onStateChange(() => this.onWalletChanged("changed"));
    this.onWalletChanged("attached");
    return () => {
      if (this.wallet === wallet) this.detachWallet();
    };
  }

  private detachWallet(): void {
    this.walletUnsub?.();
    this.walletUnsub = null;
    this.wallet = null;
    this.lastWalletFact = "not_attached";
  }

  /**
   * The wallet attached, locked, unlocked or got an account. Re-evaluates, and
   * if a refresh is OWED to the wallet (tier 2 ended for want of it) and the
   * wallet is now ready, runs it. Event-driven and level-triggered on a fact
   * the manager recorded: no timer, no polling, and it cannot loop — a refresh
   * that is blocked again waits for the NEXT wallet change, not for time.
   */
  private onWalletChanged(source: "attached" | "changed"): void {
    const fact = walletFactOf(this.wallet);
    // Said when it CHANGES, so a log names the moment the wallet became locked
    // (or ready) relative to the refreshes around it.
    if (fact !== this.lastWalletFact) {
      logger.info("jwt.wallet_fact", { from: this.lastWalletFact, to: fact, source });
      this.lastWalletFact = fact;
    }
    // Taken BEFORE evaluate(): a refresh about to run is not "waiting on the
    // wallet" any more, and evaluate() would label it so for an instant.
    const auth = authStore.getState();
    let owed: OwedFact | null = null;
    if (fact === "ready" && auth.status === "authenticated" && this.refreshBlockedOnWallet) {
      // An owed run is one nobody asked for, so it stands down where an explicit
      // request (a teardown's own refresh, a 401) does not: while a logout, a
      // Forget, a duress wipe or a vanish owns the screen (it must not mint a
      // session mid-wipe, as SessionRecoveryController.recover stands down), and while the SDK storage points at another account than the
      // one signed in (an account switch under way). It stays OWED: the end of
      // the switch is a wallet change, and the end of a wipe is a sign-out.
      const standDown = unaskedRunStandDown(auth);
      if (standDown) {
        logger.warn("jwt.owed_refresh_stood_down", {
          reason: standDown,
          owed: this.refreshBlockedOnWallet,
        });
      } else {
        owed = this.refreshBlockedOnWallet;
        this.clearWalletBlock();
      }
    }
    this.evaluate(`wallet:${source}:${fact}`);
    if (owed === null) return;
    logger.info("jwt.refresh_owed_to_wallet_runs", { was: owed, now: fact });
    this.requestRefresh().catch(() => {
      /* errors handled in runRefresh */
    });
  }

  /** Tier 2 could not sign because the wallet could not: the refresh is owed. */
  private blockOnWallet(fact: OwedFact): void {
    this.refreshBlockedOnWallet = fact;
    this.diagnostics.refreshBlockedOnWallet = fact;
    this.diagnostics.lastRefreshSuccess = false;
    logger.warn("jwt.tier2_blocked_on_wallet", { fact, why: describeWalletFact(fact) });
    // A wrong account is a ready wallet in the middle of a switch: it is owed
    // a run, but nothing about the wallet is locked.
    this.transitionTo(fact === "wrong_account" ? "expired_wait" : "wallet_locked", `tier2_${fact}`);
  }

  private clearWalletBlock(): void {
    this.refreshBlockedOnWallet = null;
    this.diagnostics.refreshBlockedOnWallet = null;
  }

  /** Snapshot of internal counters. Read by diagnostics UI / dev menus. */
  getDiagnostics(): Readonly<Diagnostics> {
    // The wallet fact is read now, not remembered: a gauge that reports the
    // last event reports a wallet that may no longer be that way.
    return { ...this.diagnostics, state: this.state, walletFact: walletFactOf(this.wallet) };
  }

  /** Current state machine position. */
  getState(): SessionState {
    return this.state;
  }

  /**
   * Run a refresh now. Coalesces concurrent callers — a burst of N
   * 401-driven calls collapses to one tier-1+tier-2 attempt. Used by:
   *  - Reactive 401 paths (WsRpcClient, authRpc, storage, and the SDK's own
   *    401 renewal for a user session — `routedSessionRefresher`)
   *  - The internal one-shot timer at exp - 60s
   *  - Cold-boot recovery (useOramaPushRegistration, etc.)
   */
  async requestRefresh(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.runRefresh().finally(() => {
      this.inFlight = null;
      // Post-flight re-evaluation MUST run after inFlight clears, otherwise
      // any inFlight guard in evaluate() blocks the transition out of
      // `firing`. evaluate() decides next state (scheduled / wallet_locked /
      // idle / expired_wait) based on the post-refresh auth + JWT + wallet
      // state.
      this.evaluate("post_refresh");
    });
    return this.inFlight;
  }

  // ---------------------------------------------------------------------
  // Internal
  // ---------------------------------------------------------------------

  private cancelTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private transitionTo(next: SessionState, reason: string): void {
    if (this.state === next) return;
    const prev = this.state;
    this.state = next;
    this.diagnostics.state = next;
    this.diagnostics.lastTransitionReason = reason;
    console.log(`[JwtSession] state: ${prev} → ${next} reason=${reason}`);
    this.emit("state_changed", { prev, next, reason });
  }

  /**
   * Pure decision function — given current authStore, JWT, the wallet
   * → pick target state and (if scheduled) arm the one-shot timer.
   * Called from every trigger source.
   */
  private evaluate(reason: string): void {
    // Note: no inFlight guard here. External triggers during a refresh
    // (authStore change, wallet lock/unlock) are benign — transitionTo +
    // cancelTimer are idempotent, and the post-refresh evaluate from
    // requestRefresh's .finally() drives the firing→next transition
    // regardless.
    const auth = authStore.getState();
    if (auth.status !== "authenticated") {
      this.tier1RetryAt = null;
      this.tier1RetryAttempts = 0;
      this.clearWalletBlock();
      this.cancelTimer();
      this.transitionTo("idle", `${reason}:unauthenticated`);
      return;
    }
    // Tier-1 transient retry: while a retry deadline is
    // pending, re-arm toward it BEFORE the JWT-exp and walletReady checks —
    // the retry must run even when the JWT has already expired (the
    // VoIP-wake scenario fires refresh exactly then) and even when the
    // wallet is locked: tier-1 needs neither. Level-triggered: this branch
    // wins on every evaluate until runRefresh consumes the deadline, so no
    // intervening trigger can cancel the retry.
    if (this.tier1RetryAt !== null) {
      const delay = Math.max(0, this.tier1RetryAt - Date.now());
      this.cancelTimer();
      this.transitionTo(
        "scheduled",
        `${reason}:tier1_transient_retry_in_${Math.round(delay / 1000)}s`,
      );
      this.timer = setTimeout(() => {
        this.timer = null;
        this.requestRefresh().catch(() => {
          /* errors handled in runRefresh */
        });
      }, delay);
      return;
    }
    // Two reasons to wait with no timer: a refresh is owed to the wallet
    // (wallet_locked), or nothing is owed and an outside trigger will ask
    // (expired_wait). The label holds only while it is true: an owed refresh on
    // a wallet that can already sign is not waiting on the wallet.
    const waiting: SessionState =
      this.refreshBlockedOnWallet !== null && walletFactOf(this.wallet) !== "ready"
        ? "wallet_locked"
        : "expired_wait";
    const jwt = getConnectionLayer().getJwt();
    if (!jwt) {
      // Cold-boot path: ConnectionLayer initialized but Auth.setJwt hasn't
      // run yet (or just cleared). The reactive 401 path (a 401 / WS-reconnect
      // calling requestRefresh) or an authStore / appstate re-evaluate recovers.
      this.cancelTimer();
      this.transitionTo(waiting, `${reason}:no_jwt`);
      return;
    }
    const expMs = parseJwtExp(jwt);
    if (!expMs) {
      this.cancelTimer();
      this.transitionTo(waiting, `${reason}:malformed_jwt`);
      return;
    }
    const remainingMs = expMs - Date.now();
    if (remainingMs <= 0) {
      // Already past exp. Do NOT proactively refresh from here — the
      // reactive 401 path is the right path. Avoids the "expired + locked
      // wallet → forced logout" cascade that bit us pre-v9.
      this.cancelTimer();
      this.transitionTo(waiting, `${reason}:already_expired`);
      return;
    }
    // Wallet-readiness check: tier-2 SIWE needs the wallet unlocked WITH an
    // active account. If it is not, a timer would fire only to discover that —
    // a wasted refresh and a polling loop on a tight JWT-exp window. Wait for
    // the wallet's state change (onWalletChanged). The fact is read live and
    // named in the reason: locked, no account and not attached are three
    // different things to fix.
    const walletFact = walletFactOf(this.wallet);
    if (walletFact !== "ready") {
      this.cancelTimer();
      // Owed (a refresh already failed for want of the wallet) or not (a valid
      // JWT and a wallet that cannot sign YET): two states, both named by fact.
      this.transitionTo(
        this.refreshBlockedOnWallet !== null ? "wallet_locked" : "wallet_not_ready",
        `${reason}:wallet_${walletFact}`,
      );
      return;
    }
    // A comfortably-fresh JWT (beyond the lead+floor window) can only come
    // from a successful mint — including externally-minted ones (e.g. the
    // initial SIWE verify at login, surfaced here by an authStore / appstate
    // re-evaluate) that never pass through runRefresh's own reset. Clear the
    // transient-retry counter so an old exhausted ladder doesn't deny retries
    // to an unrelated blip later.
    // Deliberately NOT cleared inside the floor window: post-exhaustion
    // evaluates land there with the same old JWT, and resetting would
    // un-exhaust the ladder it just bounded.
    if (remainingMs > SCHEDULE_LEAD_MS + SCHEDULE_FLOOR_MS) {
      this.tier1RetryAttempts = 0;
    }
    // Arm one-shot timer. Fires once at exp - 60s, then transitions us
    // to firing → (post-success) → scheduled again with the new exp.
    const delay = Math.max(SCHEDULE_FLOOR_MS, remainingMs - SCHEDULE_LEAD_MS);
    this.cancelTimer();
    this.transitionTo(
      "scheduled",
      `${reason}:exp_in_${Math.round(remainingMs / 1000)}s_fire_in_${Math.round(delay / 1000)}s`,
    );
    this.timer = setTimeout(() => {
      this.timer = null;
      this.requestRefresh().catch(() => {
        /* errors handled in runRefresh; outer caller doesn't need them */
      });
    }, delay);
  }

  /**
   * Two-tier refresh. Called only via requestRefresh (which provides
   * coalescing). Updates diagnostics + re-evaluates on completion.
   */
  private async runRefresh(): Promise<void> {
    // Consume the pending tier-1 retry deadline: an attempt is starting NOW
    // (whether timer-fired or reactive — coalescing makes them the same
    // attempt), so the level-triggered re-arm in evaluate() must stop
    // firing for the old deadline. A subsequent transient failure sets a
    // fresh one. Cleared here (not in evaluate) so early-abort paths below
    // (unauthenticated, ConnectionLayer not initialized) cannot leave a
    // stale past deadline behind that would re-arm a 0ms timer loop.
    this.tier1RetryAt = null;
    const auth = authStore.getState();
    if (auth.status !== "authenticated" || !auth.walletAddress) {
      console.warn(
        `[JwtSession] runRefresh abort: auth.status=${auth.status} walletAddress=${auth.walletAddress ? "present" : "missing"}`,
      );
      return;
    }

    // Cold-boot race: WsRpcClient.openConnection() can fire requestRefresh
    // inline when its getAuthToken returns null, BEFORE
    // ConnectionLayer.initialize() has completed (the SDK client doesn't
    // exist yet). Attempting tier-1 would throw "Not initialized" — that's
    // not a real refresh_token failure, just a sequencing race. Bail
    // cleanly so we don't pollute diagnostics with a false tier1Failure or
    // emit a misleading "tier-1 failed" warning. The next WS reconnect
    // attempt (or the next user-initiated RPC) re-runs requestRefresh once
    // setup is done.
    if (!getConnectionLayer().isInitialized()) {
      // Count consecutive deferrals. On a normal boot this fires 1-2×
      // then clears in ~1.7s once ConnectionLayer inits + tier-1 mints. A count
      // that keeps climbing (esp. across cold starts) means setup never
      // completes — the wedged-Reconnecting signature. The tail number makes the
      // loop observable in a plain log tail without pulling getDiagnostics().
      this.diagnostics.deferrals += 1;
      this.diagnostics.lastDeferralAt = Date.now();
      console.warn(
        `[JwtSession] runRefresh deferred: ConnectionLayer not initialized yet (cold-boot race) — consecutive=${this.diagnostics.deferrals}`,
      );
      this.transitionTo("expired_wait", "runRefresh:not_initialized");
      return;
    }

    // An account switch under way (the SDK storage already points at B, authStore
    // still names A): tier 1 would read B's refresh token and spend it with A's
    // address. Stand down; the switch's own sign-in asks for what it needs.
    const slotMismatch = sessionSlotMismatch(auth);
    if (slotMismatch) {
      logger.warn("jwt.refresh_stood_down", { reason: slotMismatch });
      return;
    }

    // Never refresh a JWT for a DIFFERENT account than authStore
    // currently names. tier-1 mints a fresh JWT from the resident refresh_token;
    // if the resident JWT's `sub` is account A but authStore now names B (the
    // account-switch window), aborting here prevents minting/renewing A's
    // identity while B is active. SDK session storage is per-account now
    // (AsyncStorageAdapter), so the slot itself is isolated — but this is the
    // belt-and-suspenders identity assertion the security review (R1/R4)
    // required: a hard abort, never a fall-through. Case-insensitive because EVM
    // addresses are case-variant; a SOL sub only equals a SOL expected exactly.
    const residentJwt = getConnectionLayer().getJwt();
    if (residentJwt) {
      const sub = decodeJwtPayload(residentJwt)?.sub;
      const expected = auth.walletAddress;
      // EVM addresses are case-variant → compare case-insensitively; Solana
      // base58 is case-SENSITIVE → exact match (lowercasing would corrupt it
      // and could let two distinct accounts false-match). Normalize per-shape.
      const norm = (a: string) => (a.startsWith("0x") ? a.toLowerCase() : a);
      if (sub && expected && norm(sub) !== norm(expected)) {
        console.warn(
          "[JwtSession] sub mismatch — resident JWT belongs to a different account than authStore names; aborting refresh (no clearSession)",
        );
        this.transitionTo("expired_wait", "sub_mismatch_abort");
        // A refresh that was never attempted cannot be owed to a wallet that can
        // already sign; one still owed to a wallet that cannot stays owed.
        if (walletFactOf(this.wallet) === "ready") this.clearWalletBlock();
        return;
      }
    }

    this.transitionTo("firing", "runRefresh");
    this.diagnostics.lastRefreshAt = Date.now();

    // ----- Tier 1: refresh_token endpoint -----
    try {
      // Tier 1 spends the refresh token this install holds for this account.
      // With none stored it was never going to succeed: that is not a refusal,
      // so it is not counted as one. A failed READ of the slot is
      // not "none" either — it throws here and is a tier-1 failure like any.
      if (!(await getConnectionLayer().hasRefreshToken())) throw new NoRefreshTokenStored();
      // With the device key's proof; a refresh with no key on this
      // install says DEVICE_PROOF_REQUIRED, and tier 2 signs in anew. On iOS
      // the proof carries the App Attest assertion that keeps `att`.
      await refreshWithDeviceKey(
        getConnectionLayer().getClient().auth,
        auth.walletAddress,
        refreshAssertionFor(auth.walletAddress),
      );
      // Whether the gateway kept the attestation across this refresh, read
      // before anything below can mend it (the device test's fact).
      noteRefreshAttestation(getConnectionLayer().getJwt());
      // Attested again when the refreshed token needs it (an Android interval
      // or an app update) — before the token is handed on below.
      await attestSession(auth.walletAddress);
      // Log whether the rotated token carries the account_id claim. The gateway
      // resolved custom claims ONCE at login mint and replayed them on every
      // rotation, so a session that started empty stayed empty for the whole
      // ~30-day refresh chain — invisible from here without this
      // line, and it silently breaks every claim-gated feature (push keying).
      // Orama shipped an empty-only re-resolve on rotation; this is how we see it
      // happen (absent → present across one tier-1) and how we would notice a
      // regression later.
      console.log(
        "[JwtSession] tier-1 ok (refresh_token)",
        `account_id_claim=${getJwtAccountId(getConnectionLayer().getJwt()) ?? "ABSENT"}`,
      );
      this.tier1RetryAttempts = 0;
      this.clearWalletBlock();
      this.diagnostics.lastTier1Skipped = null;
      this.diagnostics.deferrals = 0; // Setup completed, clear the deferral loop counter
      this.diagnostics.lastRefreshSuccess = true;
      // Signal listeners (e.g. WsRpcClient sends the in-place
      // auth.refresh control frame on the live WS so the session is not
      // torn down at gateway-side JWT exp).
      const tier1Jwt = getConnectionLayer().getJwt();
      if (tier1Jwt) this.emit("refresh_succeeded", { jwt: tier1Jwt, tier: 1 });
      // SDK mutated currentJwt internally. The post_refresh evaluate in
      // requestRefresh's .finally() will re-read the JWT and re-schedule.
      return;
    } catch (tier1Err) {
      if (tier1Err instanceof NoRefreshTokenStored) this.noteTier1Skipped(auth.rootId);
      else this.onTier1Failure(tier1Err);
    }

    // Re-check auth — user may have signed out during tier-1 round-trip.
    const authAfter = authStore.getState();
    if (authAfter.status !== "authenticated" || !authAfter.walletAddress) {
      console.warn(
        `[JwtSession] auth state changed during tier-1 (status=${authAfter.status}) — aborting tier-2`,
      );
      // post_refresh evaluate in .finally() will transition to idle.
      return;
    }
    // The tier-1 round trip is long enough for an account switch to begin in it.
    const slotAfter = sessionSlotMismatch(authAfter);
    if (slotAfter) {
      logger.warn("jwt.refresh_stood_down", { reason: slotAfter, at: "before_tier2" });
      return;
    }

    // ----- Tier 2: silent SIWE re-sign -----
    // The wallet is read NOW (walletHandle.ts). None of its facts clears the
    // session (that races any in-flight Logout & Forget); each leaves the
    // refresh OWED, run again by the wallet's next change that makes it ready.
    const reading = readWallet(this.wallet);
    if (reading.fact !== "ready") {
      const { fact } = reading;
      this.blockOnWallet(fact);
      if (fact === "locked") {
        // Drives SessionRecoveryController.recover({force}). A locked
        // wallet has no active account, so the old "account missing" check caught
        // it first and never reached this emit: nothing was asked to unlock it.
        this.emit("wallet_needs_unlock");
        throw makeWalletLockedError();
      }
      throw new Error(`JWT refresh: tier 2 cannot sign — ${describeWalletFact(fact)}`);
    }
    // It CAN sign: an earlier block is stale (set again below if signing is refused).
    this.clearWalletBlock();

    // Pick address/chain matching the authenticated wallet.
    const { wallet, account: acct } = reading;
    const authedAddress = auth.walletAddress;
    let address: string | undefined;
    let chain: "solana" | "evm" | undefined;

    // EXACT match only: sign for the account authStore names, never
    // "whichever address the SDK exposes". The old SOL/EVM fall-through could
    // SIWE-re-sign for the WRONG account during an undetected switch. If neither
    // SDK address equals the authed wallet, that is WRONG_ACCOUNT — a transient
    // switch-window state, NOT a credential rejection: the refresh stays OWED
    // (`wrong_account`) and the wallet's next state change, which is the end of
    // the switch, runs it. Without that a cold start with no JWT would wait for
    // a 401. Never sign for a non-matching identity, never clearSession.
    if (acct.addresses.solana && acct.addresses.solana === authedAddress) {
      address = acct.addresses.solana;
      chain = "solana";
    } else if (acct.addresses.evm && acct.addresses.evm === authedAddress) {
      address = acct.addresses.evm;
      chain = "evm";
    }

    if (!address || !chain) {
      console.warn(
        "[JwtSession] tier-2 deferred: active SDK account does not match authStore wallet (switch window) — expired_wait, no sign, no clearSession",
      );
      this.blockOnWallet("wrong_account");
      return;
    }

    const began = refreshBegan(auth);
    try {
      await siweReauth({
        // Called AS A METHOD: the SDK's Wallet is a class and signMessage reads `this`.
        signMessage: async input => {
          const signed = await signWithinBudget(wallet.signMessage(input));
          // Before it goes to the gateway: a wipe, sign-out or switch that began
          // while the wallet signed drops it (no session after the logout).
          const abandoned = refreshAbandonedReason(began);
          if (abandoned) throw new RefreshAbandoned(abandoned);
          return signed;
        },
        accountId: acct.id,
        address,
        chain,
      });
      console.log("[JwtSession] tier-2 ok (SIWE re-sign)");
      this.tier1RetryAttempts = 0;
      this.clearWalletBlock();
      this.diagnostics.lastRefreshSuccess = true;
      // Signal listeners (the mid-session auth.refresh control frame consumer in WsRpcClient).
      const tier2Jwt = getConnectionLayer().getJwt();
      if (tier2Jwt) this.emit("refresh_succeeded", { jwt: tier2Jwt, tier: 2 });
      // post_refresh evaluate in .finally() will transition firing → scheduled
      // with the new exp.
    } catch (tier2Err) {
      if (tier2Err instanceof RefreshAbandoned) {
        logger.warn("jwt.refresh_abandoned_before_verify", { reason: tier2Err.reason });
        this.diagnostics.lastRefreshSuccess = false;
        return;
      }
      this.diagnostics.tier2Failures += 1;
      this.diagnostics.lastTier2At = Date.now();
      this.diagnostics.lastTier2Error =
        tier2Err instanceof Error ? tier2Err.message : String(tier2Err);
      if (isWalletLockedError(tier2Err)) {
        // Locked although its state read "unlocked" a moment ago: the SDK's
        // signing layer locks itself when iOS backgrounds the app. Nothing is
        // cached to sync back (the old copy of `isUnlocked` armed a 10s loop,
        // seen in the field); the recovery's unlock emits a change that re-runs
        // the owed refresh.
        this.blockOnWallet("locked");
        this.emit("wallet_needs_unlock"); // authoritative SDK-locked signal
        throw tier2Err;
      }
      this.diagnostics.lastRefreshSuccess = false;
      if (isDeviceRevokedRefusal(tier2Err)) {
        // The gateway refused this DEVICE, not just this wallet's sign-in: the
        // account revoked it and its key never signs in again. Two facts, two
        // answers — the other refusals below sign the session out, a
        // removed device erases itself, as its own verified roster would have
        // it do (DeviceRemovedGate). It used to erase on the gateway's word
        // alone; now only when the revocation holds:
        // a proof this install trusts, the account's own signed roster link, or
        // its own record. One that does not is withheld, said by its reason, and
        // the roster review is what settles it (`DeviceRevocationWatch`).
        const { judgeRefusalForAccount } = await import(
          "@/infrastructure/auth/gatewayRevocationLive"
        );
        const judgment = await judgeRefusalForAccount(tier2Err, {
          address: auth.walletAddress,
          rootId: auth.rootId,
          userId: auth.userId,
        });
        // A recovery the account stopped is said on its own screen, never erased behind it,
        // and a phone never admitted is never told its phrase may be exposed.
        if (judgment.act === "erase") actOnGatewayRevocation(judgment, auth.rootId, auth.userId);
        throw tier2Err;
      }
      if (isDefinitiveSignInFailure(tier2Err)) {
        // The gateway refused this wallet's sign-in (src/auth/signInFailure.ts).
        // The wallet credential genuinely cannot authenticate — log out.
        console.error("[JwtSession] tier-2 definitive auth fail — clearing session:", tier2Err);
        await authStore.clearSession();
        // authStore change will fire evaluate → idle via the subscription.
        throw tier2Err;
      }
      // Transient error (network timeout, server 5xx, nonce fetch fail,
      // signing race). Session intact — the reactive 401 path will retry
      // when the user next touches the app. Going to expired_wait so the
      // state machine waits for the next external trigger (the reactive 401
      // path / requestRefresh, or appstate:foreground re-evaluation).
      console.warn("[JwtSession] tier-2 transient error — session intact, will retry:", tier2Err);
      this.transitionTo("expired_wait", "tier2_transient_error");
      throw tier2Err;
    }
  }

  /**
   * A tier-1 attempt the gateway answered (or failed to). A transient failure
   * schedules a tier-1 retry and rethrows; anything else falls through to
   * tier 2.
   */
  private onTier1Failure(tier1Err: unknown): void {
    this.diagnostics.tier1Failures += 1;
    this.diagnostics.lastTier1At = Date.now();
    this.diagnostics.lastTier1Error =
      tier1Err instanceof Error ? tier1Err.message : String(tier1Err);
    const plan = planTier1Failure(tier1Err, this.tier1RetryAttempts);
    if (plan.kind === "retry") {
      this.diagnostics.lastRefreshSuccess = false;
      this.tier1RetryAttempts = plan.attempt;
      this.tier1RetryAt = Date.now() + plan.delayMs;
      console.warn(
        `[JwtSession] tier-1 transient — retrying in ${plan.delayMs}ms (attempt ${plan.attempt}/${TIER1_MAX_TRANSIENT_RETRIES}, retry_after=${plan.hinted ?? "none"}), SIWE not attempted:`,
        tier1Err,
      );
      throw tier1Err;
    }
    if (plan.kind === "exhausted") {
      this.diagnostics.lastRefreshSuccess = false;
      console.warn(
        "[JwtSession] tier-1 transient retries exhausted — deferring to reactive path:",
        tier1Err,
      );
      throw tier1Err;
    }
    console.warn("[JwtSession] tier-1 failed, falling back to SIWE:", tier1Err);
  }

  /**
   * Tier 1 was not asked: this install holds no refresh token for the account.
   * Why that is, per what the code can see: a sign-out ends the session and
   * clears the token (ConnectionLayer.logout), a first sign-in on this install
   * has not stored one yet, and a token stored under another account's slot is
   * not this account's. `slot_is_auth_root` separates the last from the others.
   */
  private noteTier1Skipped(authRootId: string | null): void {
    this.diagnostics.lastTier1Skipped = "no_refresh_token";
    const slot = getConnectionLayer().getSessionAccount();
    logger.warn("jwt.tier1_skipped_no_refresh_token", {
      slot_is_auth_root: slot !== null && slot === authRootId,
      slot_set: slot !== null,
    });
  }

  /** Test/teardown only. The singleton lives for the app's lifetime. */
  dispose(): void {
    setSessionRenewer(null);
    this.detachWallet();
    this.cancelTimer();
    this.authStoreUnsub?.();
    this.appStateSub?.remove();
    this.removeAllListeners();
  }
}

let instance: JwtSessionManager | null = null;

export function getJwtSessionManager(): JwtSessionManager {
  if (!instance) {
    instance = new JwtSessionManager();
  }
  return instance;
}

export { JwtSessionManager };
