/**
 * usePresenceManager Hook
 * Manages user presence (online/offline status) based on app lifecycle.
 * Mounted once in AuthProvider (src/providers/AuthProvider.tsx) — this is the
 * SOLE authoritative presence owner for this device.
 *
 * SEMANTIC: online == app foregrounded WITH a live WS connection, AND App Lock
 * passed (or off), AND not Ghost Trail. Background (iOS suspends JS — you cannot
 * see/answer in real-time) == offline. A lock that still covers the app is not
 * presence either: whoever picked the phone up must not show its owner online. The one answer lives in shared/presenceGate.ts; the triggers that
 * read it live in shared/presenceLifecycle.ts. This is the truthful presence
 * for a privacy chat.
 *
 * Built on Orama's ephemeral state with a LAYERED, event-driven model
 * (presence-update sets/clears the gateway ephemeral key):
 * - App → foreground: set ONLINE (unless incognito or covered by the lock) —
 *   unlocking sets it, the lock coming down clears it (urgent OFFLINE) — also
 *   re-set on WS reconnect (a new gateway WS client = the prior ephemeral state was
 *   auto-cleared on the old socket).
 * - App → background: clear OFFLINE IMMEDIATELY (L1 fast path — no settle
 *   window, so it lands inside the iOS bg-execution window before JS suspends).
 * - While active: heartbeat every HEARTBEAT_MS refreshes the ephemeral TTL
 *   (and last_seen). Guarded by the same verdict, so a backgrounded or locked
 *   device never re-asserts itself online.
 * - L2 (gateway disconnect hook) clears on any WS drop (kill/crash/network/
 *   iOS socket teardown) in ~150ms — the GUARANTEE behind the best-effort L1.
 * - L3 (90s ephemeral TTL) is the final backstop for a gateway-node crash.
 *
 * EVERY trigger above only REQUESTS a status from the account's one
 * `PresenceCoalescer` (shared/presenceSender.ts, shared/presenceCoalescer.ts) —
 * the Ghost Trail toggle asks the same one. Presence is one fact per device, and
 * its triggers fire together: an unlock produced about twelve `presence.update`
 * calls in seconds. The coalescer decides what is sent.
 */

import { useEffect, useRef } from "react";
import { AppState, AppStateStatus } from "react-native";
import { tryGetLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";
import { lockStanding } from "@/shared/presenceGate";
import { PresenceLifecycle } from "@/shared/presenceLifecycle";
import { forgetPresence, presenceFor } from "@/shared/presenceSender";

interface UsePresenceManagerOptions {
  userId?: string;
  isIncognito?: boolean;
  enabled?: boolean;
}

/**
 * Heartbeat cadence (Presence Layer 1). While the app is active, re-ping ONLINE
 * every HEARTBEAT_MS to refresh `last_seen`. Peers derive "online" from
 * last_seen freshness (isPresenceOnline, STALE_MS=70s), so when this device is
 * killed/crashes/loses network the pings stop and peers flip us offline within
 * STALE_MS — no explicit OFFLINE event needed. MUST stay < STALE_MS so a single
 * missed ping never flaps a live peer offline.
 */
const HEARTBEAT_MS = 25000;

export function usePresenceManager({
  userId,
  isIncognito = false,
  enabled = true,
}: UsePresenceManagerOptions = {}): void {
  const appState = useRef(AppState.currentState);

  useEffect(() => {
    if (!enabled || !userId) {
      // The account no longer acts for itself: nothing it said before stands.
      forgetPresence();
      return;
    }
    // The same instance across re-keys: the effect re-runs on userId /
    // isIncognito / enabled, often in a burst as the account goes live, and one
    // coalescer per run would send once per run.
    const presence = presenceFor(userId);
    // Where the app IS, not where this ref last saw it: while the hook was
    // disabled no listener kept it current, and a stale "active" would ask for
    // ONLINE on a backgrounded device.
    appState.current = AppState.currentState;

    // Where the app is, the lock and Ghost Trail decide together whether any
    // trigger may ask for ONLINE (presenceGate.onlineVerdict). The lifecycle also
    // follows the lock: it coming down asks for an urgent OFFLINE, passing it
    // asks for ONLINE.
    const lifecycle = new PresenceLifecycle({
      presence,
      standing: lockStanding,
      foreground: () => AppState.currentState === "active",
      incognito: isIncognito,
    });

    const handleAppStateChange = (nextAppState: AppStateStatus): void => {
      // Only process transitions
      if (appState.current === nextAppState) {
        return;
      }

      const prevAppState = appState.current;
      appState.current = nextAppState;

      logger.debug("presence.app_state_changed", { from: prevAppState, to: nextAppState });

      if (nextAppState === "active") {
        lifecycle.foregrounded();
      } else if (nextAppState === "background") {
        // Going to background: clear presence IMMEDIATELY (the
        // layered model, L1 = explicit fast path), urgent: see
        // PresenceLifecycle.backgrounded. The coalescer sends it past an ONLINE
        // still in the air and again when that lands, and never skips an
        // OFFLINE. A quick background→foreground peek is collapsed by the
        // ONLINE that follows. L2/L3 remain the guarantee if this best-effort
        // send doesn't complete before suspension.
        lifecycle.backgrounded();
      }
    };

    const subscription = AppState.addEventListener("change", handleAppStateChange);

    // Heartbeat (Layer 1): refresh last_seen while the device may show online so
    // peers keep seeing us online. A reassert — it exists to say ONLINE again.
    // Incognito, a backgrounded app and a lock that still covers it never ping
    // → peers see us go stale → offline.
    const heartbeat = setInterval(() => lifecycle.heartbeat(), HEARTBEAT_MS);

    // Initial check, and from here on follow the lock. (Ghost-ON presence clear
    // is driven explicitly by the settings toggle — through the same coalescer.
    // The verdict still refuses ONLINE for a ghost user, so the heartbeat never
    // re-onlines one.)
    lifecycle.start();

    // WS reconnect → ONLINE re-set. The ephemeral presence state
    // is owned by the GATEWAY WS CLIENT; every reconnect is a new client, so our
    // previous state was auto-cleared on the old socket's disconnect. Without
    // this, peers see us offline for up to HEARTBEAT_MS (25s) after every
    // reconnect. A reassert: what peers held died with the old socket, so the
    // coalescer must not take "ONLINE was already delivered" as an answer.
    // Wired lazily: this hook mounts before the infra bootstrap resolves, so
    // poll for infra (same pattern as the deliverer's client wait) before
    // subscribing.
    let unwireWsState: (() => void) | null = null;
    let wsWiringCancelled = false;
    void (async () => {
      const start = Date.now();
      let infra = tryGetLocalFirstInfra();
      while (!infra && !wsWiringCancelled && Date.now() - start < 15_000) {
        await new Promise(resolve => setTimeout(resolve, 250));
        infra = tryGetLocalFirstInfra();
      }
      if (!infra || wsWiringCancelled || typeof infra.rpc.onStateChange !== "function") return;
      let lastState = infra.rpc.getConnectionState();
      unwireWsState = infra.rpc.onStateChange(state => {
        const entered = state === "connected" && lastState !== "connected";
        lastState = state;
        if (entered) lifecycle.reconnected();
      });
    })();

    return () => {
      wsWiringCancelled = true;
      unwireWsState?.();
      lifecycle.stop();
      subscription.remove();
      clearInterval(heartbeat);
      // A request still waiting out its settle window belongs to this run; the
      // next run asks for its own. One that is already DUE — an OFFLINE queued
      // behind a flight — is not this run's churn and stays (cancelPending).
      presence.cancelPending();
      // NO presence write here. This cleanup runs on EVERY effect re-key
      // (deps userId/isIncognito/enabled), not just true unmount — and an
      // unconditional OFFLINE here raced the explicit writes on a Ghost Trail
      // toggle (toggle→ONLINE, cleanup→OFFLINE, re-init→ONLINE all dispatched
      // concurrently on the async WS path → could land OFFLINE for up to one
      // heartbeat; the exact "stuck offline after ghost off"
      // class). Every real offline transition is owned elsewhere now:
      // background → the immediate L1 clear above; ghost ON → the settings
      // toggle's urgent OFFLINE request; logout/kill/crash → the gateway
      // disconnect hook. So the teardown only needs to release timers +
      // listeners, which it did above.
    };
  }, [userId, isIncognito, enabled]);
}
