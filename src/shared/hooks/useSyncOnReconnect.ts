/**
 * useSyncOnReconnect
 *
 * Triggers a SyncEngine pull whenever the device transitions back to a
 * connected state. Two independent signal sources because no single one
 * is reliable across platforms / simulators:
 *
 *  1. NetInfo edge `reachable: false → true`. Catches airplane-mode
 *     toggles on real iOS / Android devices.
 *
 *  2. AppState edge `background/inactive → active`, a held excursion's return
 *     included (a photo picker). Catches iOS RN WebSockets that become
 *     silent zombies after airplane-mode toggle (readyState stays OPEN,
 *     no packets flow, onclose never fires) and the iOS Simulator's
 *     unreliable NetInfo, which often leaves `isInternetReachable=null`
 *     even when the network is clearly toggled (verified via a
 *     diag run — every event reported null reachability while the WiFi
 *     adapter was clearly up).
 *
 * The check is the socket's own and cheap: it runs on every raw edge, also coming
 * back from a picker, where a socket the OS let go must be found out before the
 * photo's send. The return's work (the full sync and the rest) is not here: it
 * follows the app's standing (`onAppStanding`), which a held excursion never moves.
 *
 * Either signal tears down a socket that is not connected via
 * `forceReconnect` and kicks the outbox so queued mutations flush
 * immediately; one that reads "connected" is asked to prove it
 * (`checkLiveness`), and is replaced if it cannot.
 *
 * Lives outside the SyncEngine itself so the engine stays
 * platform-agnostic.
 */

import { useEffect } from "react";
import { AppState, type AppStateStatus } from "react-native";
import NetInfo, { type NetInfoState } from "@react-native-community/netinfo";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import type { LivenessHint } from "@/infrastructure/sync/types";

export function useSyncOnReconnect() {
  useEffect(() => {
    let lastReachable: boolean | null = null;
    let lastAppState: AppStateStatus = AppState.currentState;

    const triggerReconnect = (reason: string, hint: LivenessHint) => {
      try {
        const infra = getLocalFirstInfra();
        const state = infra.rpc.getConnectionState();
        // "connected" is exactly what a zombie reports, so it is not taken on
        // its word: the socket is asked to prove it, and reconnects if it
        // cannot. Skipping it here left the one case this hook exists for —
        // readyState OPEN, nothing flowing — to the next keepalive.
        if (state === "connected") {
          infra.rpc.checkLiveness?.(hint);
          return;
        }
        console.log(
          `[useSyncOnReconnect] reconnect triggered (reason=${reason}, ws=${state}) — forcing reconnect + kicking outbox`,
        );
        infra.rpc.forceReconnect?.();
        infra.outboxFlusher.kick();
      } catch {
        // Infra not bootstrapped yet (auth flow). The next event re-evaluates.
      }
    };

    const netInfoHandler = (state: NetInfoState) => {
      const reachable = state.isInternetReachable ?? state.isConnected ?? false;
      if (lastReachable === false && reachable === true) {
        triggerReconnect("netinfo:offline→online", "network_back");
      }
      lastReachable = reachable;
    };

    const appStateHandler = (next: AppStateStatus) => {
      // Edge: background/inactive → active, a held excursion's return included. Safety
      // net for the zombie-WS bug class — when the OS suspends a backgrounded app, RN
      // WebSockets often stay in readyState=OPEN but stop receiving; re-entering the
      // foreground is the cleanest moment to validate.
      // MUTATION: on the standing's return only — a socket lost during a picker is
      // found out only by the photo's send.
      if ((lastAppState === "background" || lastAppState === "inactive") && next === "active") {
        triggerReconnect("appstate:foreground", "foreground");
      }
      lastAppState = next;
    };

    NetInfo.fetch().then(netInfoHandler);
    const netInfoUnsub = NetInfo.addEventListener(netInfoHandler);
    const appStateSub = AppState.addEventListener("change", appStateHandler);

    return () => {
      netInfoUnsub();
      appStateSub.remove();
    };
  }, []);
}
