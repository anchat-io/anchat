/**
 * WalletAutoUnlockAgent — thin React adapter over SessionRecoveryController.
 *
 * The wallet SDK's `unlock(pwd)` and live `isUnlocked` are only available via
 * hooks (@rootwallet-io/root/react), so this component reads them and feeds them into
 * the infrastructure-side SessionRecoveryController, which owns all the
 * classification / retry / recovery-time clearSession logic.
 *
 * What it does:
 *  - feeds the live `unlock` + `isUnlocked` into the controller every render;
 *  - starts the controller's AppState→active unlock-signal listener once;
 *  - drives `controller.recover()` on cold boot (status already authenticated),
 *    on every unauthenticated→authenticated transition (logout→login / switch),
 *    and whenever the SDK wallet locks mid-session (isUnlocked → false).
 *
 * It contains ZERO clearSession calls — the controller is the SOLE owner of
 * recovery-time teardown, and only on a CONFIRMED absence (no seed / no
 * password), NEVER on a transient keychain lock. The historical regressions
 * this file used to guard (stale ACTIVE_WALLET pointer, fresh-signup re-unlock
 * race, cold-boot once-fire) are now handled inside the controller: it latches
 * authStore.rootId (not the stale pointer), early-returns when already unlocked,
 * and coalesces concurrent attempts behind a single in-flight promise.
 */

import { useEffect, useRef } from "react";
import { useWallet } from "@rootwallet-io/root/react";
import { authStore } from "@/state/stores/authStore";
import { sessionRecoveryController } from "@/infrastructure/auth/SessionRecoveryController";
import { getJwtSessionManager } from "@/infrastructure/auth";

export function WalletAutoUnlockAgent(): null {
  const { unlock, isUnlocked, lock } = useWallet();

  // Keep the latest SDK refs visible to the controller without re-subscribing.
  const unlockRef = useRef(unlock);
  const isUnlockedRef = useRef(isUnlocked);
  const lockRef = useRef(lock);
  unlockRef.current = unlock;
  isUnlockedRef.current = isUnlocked;
  lockRef.current = lock;

  // Feed the controller the live refs every render (cheap, idempotent).
  sessionRecoveryController.setWalletRefs(
    (pwd: string) => unlockRef.current(pwd),
    () => isUnlockedRef.current,
    () => lockRef.current(),
  );

  // Mount-once: start the AppState unlock-signal listener, kick a cold-boot
  // recovery if already authenticated, and re-kick on every transition into
  // authenticated (logout→login / account switch re-enters via the picker, not
  // a process restart, so there is no module-level once-guard to reset).
  const prevStatusRef = useRef<string | null>(null);
  useEffect(() => {
    sessionRecoveryController.start();
    const initialStatus = authStore.getState().status;
    prevStatusRef.current = initialStatus;
    if (initialStatus === "authenticated") {
      void sessionRecoveryController.recover();
    }
    // Fire recover() ONLY on the unauthenticated→authenticated TRANSITION
    // (cold-boot restore / logout→login / account switch settling), not on
    // every authStore mutation — a profile/presence change must not re-run
    // recovery. Tracked via prevStatusRef so a status that merely stays
    // "authenticated" is a no-op.
    const unsub = authStore.subscribe(state => {
      const prev = prevStatusRef.current;
      prevStatusRef.current = state.status;
      if (state.status === "authenticated" && prev !== "authenticated") {
        void sessionRecoveryController.recover();
      }
    });

    // Bridge: JwtSessionManager is the AUTHORITY on whether the SDK wallet is
    // locked (it proves it via a failed tier-2 SIWE). The hook-derived
    // isUnlocked the controller normally keys off can be STALE-TRUE while the
    // SDK is actually locked — which left the session dead-looping (JwtSession
    // knew it was locked, the controller didn't, so it never recovered). On the
    // authoritative signal, force a recovery that re-unlocks regardless of the
    // (possibly stale) hook. The controller owns the one-shot budget + the
    // divergence diagnostic; this handler stays a thin forwarder.
    const jwtMgr = getJwtSessionManager();
    const onWalletNeedsUnlock = () => {
      void sessionRecoveryController.recover({ force: true });
    };
    jwtMgr.on("wallet_needs_unlock", onWalletNeedsUnlock);

    return () => {
      unsub();
      jwtMgr.off("wallet_needs_unlock", onWalletNeedsUnlock);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Mid-session SDK lock: the wallet can re-lock after the cold-boot unlock
  // (background/foreground cycle, WalletProvider reset). When isUnlocked drops
  // while authenticated, drive a recovery — the device is foreground/unlocked
  // here so the keychain read succeeds and the controller goes back to `live`.
  const wasUnlockedRef = useRef(false);
  useEffect(() => {
    if (isUnlocked) {
      wasUnlockedRef.current = true;
      return;
    }
    if (!wasUnlockedRef.current) return; // skip the initial mount `false`
    if (authStore.getState().status !== "authenticated") return;
    void sessionRecoveryController.recover();
  }, [isUnlocked]);

  return null;
}
