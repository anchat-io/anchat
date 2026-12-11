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
 *  2. The user's return (`onAppStanding`), and an `inactive → active` blip in
 *     front (the control centre's airplane toggle). Catches iOS RN WebSockets that become
 *     silent zombies after airplane-mode toggle (readyState stays OPEN,
 *     no packets flow, onclose never fires) and the iOS Simulator's
 *     unreliable NetInfo, which often leaves `isInternetReachable=null`
 *     even when the network is clearly toggled (verified via a
 *     diag run — every event reported null reachability while the WiFi
 *     adapter was clearly up).
 *
 * A held excursion (a photo picker, the camera) is not a return: coming back from
 * it asks nothing of the socket, and the reconnect's full sync does not run for a
 * photo picked.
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
import { onAppStanding } from "@/infrastructure/lifecycle/appExcursion";
import type { LivenessHint } from "@/infrastructure/sync/types";

export function useSyncOnReconnect() {
  useEffect(() => {
    let lastReachable: boolean | null = null;
    let lastAppState: AppStateStatus = AppState.currentState;
    // Behind since the last time in front: what comes back is the standing's to say.
    let wentBehind = lastAppState === "background";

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

    // The user's return. Safety net for the zombie-WS bug class — when the OS
    // suspends a backgrounded app, RN WebSockets often stay in readyState=OPEN
    // but stop receiving; coming back is the cleanest moment to validate.
    // MUTATION: on the raw `background → active` — a photo picked reconnects and syncs.
    const offStanding = onAppStanding(edge => {
      if (edge === "return") triggerReconnect("appstate:foreground", "foreground");
    });
    // An `inactive → active` blip that never went behind (the control centre's airplane
    // toggle on an iPhone): the standing never moved, the socket may still be a zombie.
    const appStateHandler = (next: AppStateStatus) => {
      if (next === "background") wentBehind = true;
      if (next === "active") {
        if (lastAppState === "inactive" && !wentBehind) {
          triggerReconnect("appstate:foreground", "foreground");
        }
        wentBehind = false;
      }
      lastAppState = next;
    };

    NetInfo.fetch().then(netInfoHandler);
    const netInfoUnsub = NetInfo.addEventListener(netInfoHandler);
    const appStateSub = AppState.addEventListener("change", appStateHandler);

    return () => {
      netInfoUnsub();
      appStateSub.remove();
      offStanding();
    };
  }, []);
}
