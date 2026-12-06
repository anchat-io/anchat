/**
 * Finish any account wipe that did not, on launch, on every return to the
 * foreground and whenever the network comes back: the keys' purge, the erase of
 * the account's directories, and the removal a Forget signed and owes the
 * account's roster (`owedSelfRevoke` — sent with no session, so it
 * needs nothing but a network).
 *
 * The failure this exists for is the Keychain refusing a delete while the
 * device is locked (`errSecInteractionNotAllowed`) — a condition a later
 * foreground resolves on its own, which is exactly why "try again when the app
 * comes back" is the right retry and not a papered-over error.
 *
 * Silent on every path. A visible difference between "wiped" and "partly
 * wiped" is an oracle: under duress it tells the person doing the coercing
 * that something was destroyed. There is also nothing the user could do with
 * the information.
 *
 * Mounted once, above auth: an unfinished wipe belongs to no session, and the
 * device it must be finished on may never be signed in again.
 */
import { useEffect, useRef } from "react";
import { AppState, type AppStateStatus } from "react-native";
import NetInfo, { type NetInfoState } from "@react-native-community/netinfo";
import { retryPendingPurges } from "@/features/settings/services/walletArtifacts";
import { retryPendingSelfRevokes } from "@/features/settings/services/owedSelfRevoke";
import { retryPendingAccountErases } from "@/features/settings/services/owedAccountErase";
import { teardownIsRunning } from "@/features/settings/services/accountTeardown";

export function usePendingPurgeRetry(): void {
  // One pass at a time. The ledger serializes its own writes, but there is no
  // point stacking passes: the iOS `inactive -> active` blip a biometric prompt
  // produces would otherwise start a second sweep over the same accounts.
  const runningRef = useRef(false);

  useEffect(() => {
    const run = () => {
      if (runningRef.current) return;
      runningRef.current = true;
      // The keys of an account (by root id), the directories it left (by user
      // id) and the removal it owes its roster (by device id) are
      // three debts with one retry.
      void Promise.all([
        retryPendingPurges(),
        retryPendingAccountErases(teardownIsRunning),
        retryPendingSelfRevokes(),
      ]).finally(() => {
        runningRef.current = false;
      });
    };

    // Launch.
    run();

    const sub = AppState.addEventListener("change", (state: AppStateStatus) => {
      if (state === "active") run();
    });
    // The network coming back: the owed removal is the debt that waits for it.
    // An edge, not every report: NetInfo repeats itself.
    let reachable: boolean | null = null;
    const offNet = NetInfo.addEventListener((state: NetInfoState) => {
      const now = state.isConnected === true && state.isInternetReachable !== false;
      if (now && reachable === false) run();
      reachable = now;
    });
    return () => {
      sub.remove();
      offNet();
    };
  }, []);
}
