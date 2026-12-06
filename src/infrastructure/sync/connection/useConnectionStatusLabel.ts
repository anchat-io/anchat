/**
 * useConnectionStatusLabel — the single source of truth for the connection
 * status shown in headers (chat subtitle + main-screen location panel).
 *
 * Derives status from the REAL transport state:
 *   - device offline  → `useNetworkStatus()` (NetInfo, debounced).
 *   - gateway WS down → `infra.rpc.getConnectionState()` + `.onStateChange()`
 *     (the persistent WS). This is the authoritative source — NOT
 *     `useConnectionState`/`ConnectionLayer`, whose "reconnecting" is dead code
 *     (it is only ever set to "connected"; see ConnectionLayer.ts).
 *
 * Semantics mirror the original GlassHeader block: offline wins over
 * reconnecting; a 2-second debounce before surfacing "Reconnecting…" so a
 * sub-2s WS bounce (common after a forceReconnect) never flashes a label.
 */

import { useCallback, useEffect, useState } from "react";
import { useNetworkStatus } from "./useNetworkStatus";
import { watchUpdating } from "./updatingSignal";
import { getLocalFirstInfra, tryGetLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { useInfraTick } from "@/presentation/hooks/useInfraReactivity";
import { useTheme } from "@/ui/theme";
// The 4-value transport state ("disconnected"|"connecting"|"connected"|
// "reconnecting") — NOT the 2-value ConnectionLayer one from the connection barrel.
import type { ConnectionState } from "@/infrastructure/sync/types";

const OFFLINE_LABEL = "No Internet Connection";
const RECONNECTING_LABEL = "Reconnecting…";
const UPDATING_LABEL = "Updating…";
const RECONNECTING_DEBOUNCE_MS = 2000;
// Debounce the offline label so a sub-second NetInfo blip on app open
// (or a reachability-probe flap under sync load) never flashes a false "No
// Internet Connection". Cleared immediately when connectivity returns.
const OFFLINE_DEBOUNCE_MS = 1500;
// Only surface "Updating…" for a catch-up that outlasts this — an
// ordinary sub-300ms delta pull never shows it.
const UPDATING_DEBOUNCE_MS = 300;

export type ConnectionStatusMode = "offline" | "reconnecting" | "updating" | "ok";

export interface ConnectionStatusLabel {
  mode: ConnectionStatusMode;
  /** mode !== "ok" — the consumer should show `label` instead of its own content. */
  isActive: boolean;
  /** "No Internet Connection" / "Reconnecting…" / "Updating…" / "" (ok → consumer owns the text). */
  label: string;
  /** error (offline) / warning (reconnecting) / textSecondary (updating) / undefined (ok). */
  color?: string;
  /** true when the chip should show a spinner (reconnecting or updating). */
  showSpinner: boolean;
  /**
   * User-initiated instant recovery — tear down the (possibly stuck/backing-off)
   * socket and reconnect now + flush the outbox. Same action the
   * background→foreground path runs; safe to call anytime (no-op if already
   * connected). Lets the user recover without exit/re-enter, WITHOUT adding any
   * automated load to the gateway (the backoff stays untouched).
   */
  reconnect: () => void;
}

export function useConnectionStatusLabel(): ConnectionStatusLabel {
  const { theme } = useTheme();
  const { isConnected, isInternetReachable, hasCheckedReachability } = useNetworkStatus();

  // Real WS state from infra.rpc; re-subscribe once infra finishes bootstrapping.
  const infraTick = useInfraTick();
  const [wsState, setWsState] = useState<ConnectionState>("connected");
  useEffect(() => {
    let infra;
    try {
      infra = getLocalFirstInfra();
    } catch {
      return; // not bootstrapped yet — infraTick re-runs this when it is
    }
    setWsState(infra.rpc.getConnectionState());
    return infra.rpc.onStateChange(setWsState);
  }, [infraTick]);
  const wsConnected = wsState === "connected";

  // `!isConnected` (no network interface at all — airplane / no WiFi+cellular) is
  // the immediate, reliable offline signal. `isInternetReachable` is a NetInfo
  // PROBE; under a heavy sync catch-up that saturates the link it can flap to
  // false even though the WS is connected and data is flowing. A
  // connected WS is PROOF of connectivity, so the probe only counts as offline
  // when the WS is ALSO down.
  const rawOffline =
    !isConnected || (hasCheckedReachability && !isInternetReachable && !wsConnected);

  // Debounce surfacing "No Internet Connection" so a sub-1.5s blip (app-
  // open interface enumeration, a brief probe flap) never flashes; clear
  // immediately when connectivity returns.
  const [showOffline, setShowOffline] = useState(false);
  useEffect(() => {
    if (!rawOffline) {
      setShowOffline(false);
      return;
    }
    const t = setTimeout(() => setShowOffline(true), OFFLINE_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [rawOffline]);

  const isTrying = !wsConnected;
  // 2s debounce: only surface "Reconnecting…" when reconnect takes nontrivial time.
  const [showReconnecting, setShowReconnecting] = useState(false);
  useEffect(() => {
    if (!isTrying) {
      setShowReconnecting(false);
      return;
    }
    const t = setTimeout(() => setShowReconnecting(true), RECONNECTING_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [isTrying]);

  // "Updating…" while a sync catch-up is in flight. The catch-up
  // boundary IS the coalescing batch — ChangeEmitter emits `sync_replay_active`
  // { active } on the batch open/close (ref-counted → one signal per catch-up).
  // And while the mailbox catches up (`MAILBOX_CATCHING_UP`), the
  // two facts joined in `watchUpdating`.
  // 300ms show-debounce so an ordinary quick delta pull never surfaces it.
  const [replayActive, setReplayActive] = useState(false);
  useEffect(() => {
    // No infra: `watchUpdating` says nothing is updating (both facts lowered).
    return watchUpdating(tryGetLocalFirstInfra()?.emitter ?? null, setReplayActive);
  }, [infraTick]);
  const [showUpdating, setShowUpdating] = useState(false);
  useEffect(() => {
    if (!replayActive) {
      setShowUpdating(false);
      return;
    }
    const t = setTimeout(() => setShowUpdating(true), UPDATING_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [replayActive]);

  const reconnect = useCallback(() => {
    try {
      const infra = getLocalFirstInfra();
      infra.rpc.forceReconnect?.();
      infra.outboxFlusher.kick();
    } catch {
      // infra not ready — nothing to reconnect yet
    }
  }, []);

  // Priority: offline > reconnecting > updating > ok. Connection problems win;
  // once genuinely connected, a catch-up shows "Updating…", then reverts to ok.
  const mode: ConnectionStatusMode = showOffline
    ? "offline"
    : showReconnecting
      ? "reconnecting"
      : showUpdating
        ? "updating"
        : "ok";
  return {
    mode,
    isActive: mode !== "ok",
    reconnect,
    showSpinner: mode === "reconnecting" || mode === "updating",
    label:
      mode === "offline"
        ? OFFLINE_LABEL
        : mode === "reconnecting"
          ? RECONNECTING_LABEL
          : mode === "updating"
            ? UPDATING_LABEL
            : "",
    color:
      mode === "offline"
        ? theme.colors.error
        : mode === "reconnecting"
          ? theme.colors.warning
          : mode === "updating"
            ? theme.colors.textSecondary
            : undefined,
  };
}
