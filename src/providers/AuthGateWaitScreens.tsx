/**
 * What the session gate (`AuthProvider`) draws while the account's stack is not
 * ready and no refusal explains it:
 *
 *   - `GateArrivalScreen` — a device arriving in its account keeps the arrival
 *     screen while its stack builds; past `SETTLE_SLOW_MS` it says so and offers
 *     the way off (Remove, confirmed), as the admission gate's settle does. A build
 *     that hangs no longer leaves "Adding this phone" with nothing to press.
 *   - `GateLoadingScreen` — any other wait (a restore, encryption set up, the
 *     stack of an account already here building): the spinner, and past
 *     `SETTLE_SLOW_MS` "taking longer than usual" with the ways off,
 *     so a build that neither fails nor finishes is never a spinner for ever.
 *   - `InfraFailedScreen` — the build failed for a reason other than a refused
 *     database (`DbKeyError` has `DatabaseRefusedScreen`): said, never the spinner.
 *     A new launch builds again (the lifecycle retries a failed build only when it
 *     is asked for the account again), so the screen says to reopen the app, and
 *     offers the two ways off the admission screens offer: keep the account here
 *     and sign out, or remove it.
 *
 * In-tree Views, not native Modals; their alerts are asked
 * `aboveCover`, so another cover still up beneath them cannot hide them.
 */

import React, { useCallback, useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { showAlert } from "@/shared/alert";
import { useWallet } from "@rootwallet-io/root/react";

import { useTheme } from "@/ui/theme";
import { LoadingOverlay } from "@/ui";
import { removeAccountHere } from "@/features/deviceAdmission/leaveAdmission";
import { logoutAndForget } from "@/features/settings/services/accountTeardown";
import { ArrivalScreen } from "@/features/deviceAdmission/components/ArrivalScreen";
import {
  AdmissionBody,
  AdmissionScreen,
} from "@/features/deviceAdmission/components/AdmissionScreen";
import {
  LeaveAccount,
  type AdmissionExit,
} from "@/features/deviceAdmission/components/LeaveAccount";
import { SETTLE_SLOW_MS, useSlowAfter } from "@/presentation/hooks/useSettleAttempt";
import { navigateAfterTeardown } from "./navigateAfterTeardown";
import { formatUserError, humanizeAdmissionError } from "@/shared/errorMessages";
import type { ArrivalView } from "@/shared/arrivalView";
import { authStore } from "@/state/stores/authStore";
import { logger } from "@/infrastructure/logger";
import { gateArrivalView } from "./authGateSurface";

/** Remove (confirmed) and, where `canSwitch`, a plain sign-out that keeps the account here. */
function useGateExit(canSwitch: boolean): AdmissionExit {
  const { lock: lockWallet } = useWallet();
  const [leaving, setLeaving] = useState<AdmissionExit["leaving"]>(null);

  const remove = useCallback(async () => {
    setLeaving("remove");
    try {
      await removeAccountHere({ lockWallet, navigate: () => navigateAfterTeardown("/login") });
    } catch (err) {
      logger.error("authGate.remove_failed", err);
      setLeaving(null);
      showAlert(
        "Couldn't remove the account",
        formatUserError(humanizeAdmissionError(err, "ADM-011", "Please try again.")),
        undefined,
        { aboveCover: true },
      );
    }
  }, [lockWallet]);

  const confirmRemove = useCallback(() => {
    showAlert(
      "Remove this account from this phone?",
      "Everything this app holds for the account on this phone is erased. You can add the account again later with your recovery phrase.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Remove", style: "destructive", onPress: () => void remove() },
      ],
      { aboveCover: true },
    );
  }, [remove]);

  const switchAccount = useCallback(async () => {
    setLeaving("switch");
    try {
      await logoutAndForget({
        forgetSeed: false,
        userId: authStore.getState().userId ?? null,
        lockWallet,
        navigate: () => navigateAfterTeardown("/login"),
      });
    } catch (err) {
      logger.error("authGate.sign_out_failed", err);
      setLeaving(null);
      showAlert("Couldn't sign out", "Please try again.", undefined, { aboveCover: true });
    }
  }, [lockWallet]);

  return { remove: confirmRemove, switchAccount: canSwitch ? switchAccount : null, leaving };
}

/** The arrival screen while the account's stack builds: the way off once it runs long. */
export function GateArrivalScreen({ view }: { view: ArrivalView }) {
  const slow = useSlowAfter(true, SETTLE_SLOW_MS);
  const exit = useGateExit(false);
  useEffect(() => {
    if (slow) logger.warn("authGate.arriving_slow", { after_ms: SETTLE_SLOW_MS });
  }, [slow]);
  return <ArrivalScreen view={gateArrivalView(view, slow)} actions={null} exit={exit} />;
}

/**
 * Any other wait of the gate: the spinner; past `SETTLE_SLOW_MS`, said, with the ways off while an
 * account is signed in (there is none to leave during a session restore: the spinner stays, and
 * the slowness is logged).
 * MUTATION: never slow — a stack build that hangs leaves the bare spinner with nothing to press.
 */
export function GateLoadingScreen({ signedIn }: { signedIn: boolean }) {
  const { theme } = useTheme();
  const slow = useSlowAfter(true, SETTLE_SLOW_MS);
  const exit = useGateExit(true);
  useEffect(() => {
    if (slow)
      logger.warn("authGate.loading_slow", { after_ms: SETTLE_SLOW_MS, signed_in: signedIn });
  }, [slow, signedIn]);
  if (!slow || !signedIn) return <LoadingOverlay visible type="encryption" />;
  return (
    <View
      style={[styles.cover, { backgroundColor: theme.colors.background }]}
      accessibilityViewIsModal
    >
      <AdmissionScreen title="This is taking longer than usual">
        <AdmissionBody>
          AnChat is still opening this account on this phone. You can keep waiting, or sign out and
          keep the account here.
        </AdmissionBody>
        <LeaveAccount exit={exit} />
      </AdmissionScreen>
    </View>
  );
}

/** The account's stack failed to build (not a refused database): said, with the ways off. */
export function InfraFailedScreen({ error }: { error: Error }) {
  const { theme } = useTheme();
  const exit = useGateExit(true);
  useEffect(() => {
    logger.error("authGate.infra_failed", error);
  }, [error]);
  return (
    <View
      style={[styles.cover, { backgroundColor: theme.colors.background }]}
      accessibilityViewIsModal
    >
      <AdmissionScreen title="This account couldn't be opened">
        <AdmissionBody tone="warning">
          AnChat couldn&apos;t open this account on this phone. Close the app and open it again —
          nothing is lost.
        </AdmissionBody>
        <AdmissionBody>
          If it keeps happening, sign out and keep the account here, or remove it and add it again
          with your recovery phrase.
        </AdmissionBody>
        <LeaveAccount exit={exit} />
      </AdmissionScreen>
    </View>
  );
}

const styles = StyleSheet.create({
  cover: { ...StyleSheet.absoluteFill, zIndex: 9998, elevation: 9998 },
});
