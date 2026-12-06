/**
 * "Someone is recovering your account on another phone" — and wrong recovery
 * words — over the whole app on every device of the account.
 *
 * A recovery waits 24 hours for exactly this screen: whoever holds BOTH the
 * recovery phrase and the recovery words gets a device unless one of the
 * owner's devices cancels in time. So it is prominent, it names the
 * moment in the reader's own time, and cancelling is one tap away (with
 * step-up). "It was me" hides it for this session only, until the
 * recovery changes — a new recovery, a new moment, a cancel, a completion.
 *
 * Wrong recovery words are the other warning. Only someone who holds the
 * recovery phrase can try them at all, so any attempt the owner did not make
 * means the phrase is out.
 *
 * QUEUED IS NOT CANCELLED. The cancel is an outbox write the server
 * can refuse for good (the recovery completed first, this phone was removed or
 * lapsed, its signature did not verify). The card says "Cancelling…" while the
 * row is on its way and "Recovery cancelled" only once it has landed — read
 * from the row (`cancelProgress`), never from the tap — and a refusal brings
 * the warning back while the failure handler says the server's reason.
 *
 * In-tree rather than a native modal, for the reason `JoinRequestAlert` gives.
 */

import React, { useCallback, useState } from "react";
import { StyleSheet, Text, TouchableOpacity, View } from "react-native";

import { useTheme } from "@/ui/theme";
import { logger } from "@/infrastructure/logger";
import { useThisDeviceStanding } from "@/presentation/hooks/useThisDeviceStanding";
import { useAccountRecoveryAlert } from "@/presentation/hooks/useAccountRecoveryAlert";
import { StepUpDeclinedError } from "@/presentation/hooks/useOwnDevices";
import type { AccountRecoveryStateRow } from "@/data/repositories/AccountRecoveryStateRepository";
import { formatUserError, humanizeAdmissionError } from "@/shared/errorMessages";
import { formatWhen } from "@/features/deviceAdmission/time";
import { failedUnlockMessage } from "@/features/deviceAdmission/failedUnlockText";
import { recoveryAlertViewOf } from "@/core/use-cases/deviceAdmission/answerProgress";

/** What "the recovery changed" means for "It was me": anything but a failed-unlock count. */
function recoverySignature(state: AccountRecoveryStateRow | null): string {
  if (!state) return "";
  return `${recoveryOf(state)}:${state.status ?? ""}`;
}

/** Which recovery it is, whatever has happened to it since (the cancel's own card). */
function recoveryOf(state: AccountRecoveryStateRow | null): string {
  if (!state) return "";
  return `${state.device_id ?? ""}:${state.execute_after_ms ?? ""}`;
}

export function AccountRecoveryAlert(): React.ReactElement | null {
  const { theme } = useTheme();
  const c = theme.colors;
  const standing = useThisDeviceStanding();
  const { state, pending, failedUnlocks, cancelProgress, cancel, dismissFailedUnlocks } =
    useAccountRecoveryAlert();
  // Session-only, by design: a restart shows it again.
  const [hiddenFor, setHiddenFor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const signature = recoverySignature(state);
  const cancelCard = `${recoveryOf(state)}:cancel`;

  const runCancel = useCallback(async () => {
    setBusy(true);
    setProblem(null);
    try {
      await cancel();
    } catch (err) {
      if (err instanceof StepUpDeclinedError) return;
      logger.warn("accountRecoveryAlert.cancel_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      setProblem(
        formatUserError(
          humanizeAdmissionError(err, "ADM-030", "Couldn't cancel the recovery. Try again."),
        ),
      );
    } finally {
      setBusy(false);
    }
  }, [cancel]);

  const runDismiss = useCallback(async () => {
    setProblem(null);
    try {
      await dismissFailedUnlocks();
    } catch (err) {
      logger.warn("accountRecoveryAlert.dismiss_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      setProblem(
        formatUserError(humanizeAdmissionError(err, "ADM-031", "Couldn't save that. Try again.")),
      );
    }
  }, [dismissFailedUnlocks]);

  if (standing?.kind !== "member") return null;
  // What THIS device's cancel came to, from its row (`recoveryAlertViewOf`).
  const view = recoveryAlertViewOf({
    pending,
    cancel: cancelProgress,
    cancelledHidden: hiddenFor === cancelCard,
    warningHidden: hiddenFor === signature,
  });
  const cancelled = view === "cancelled";
  const cancelling = view === "cancelling";
  const showRecovery = view !== null;
  const showFailed = failedUnlocks !== null;
  if (!showRecovery && !showFailed) return null;

  return (
    <View style={styles.backdrop} accessibilityViewIsModal>
      {showRecovery &&
        (cancelled ? (
          <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }]}>
            <Text style={[styles.title, { color: c.text }]}>Recovery cancelled</Text>
            <Text style={[styles.body, { color: c.text }]}>
              The other phone will not be added to your account.
            </Text>
            <TouchableOpacity
              style={[styles.primary, { borderColor: c.primary }]}
              onPress={() => setHiddenFor(cancelCard)}
              activeOpacity={0.7}
              accessibilityRole="button"
            >
              <Text style={[styles.primaryText, { color: c.primary }]}>OK</Text>
            </TouchableOpacity>
          </View>
        ) : cancelling ? (
          <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.error }]}>
            <Text style={[styles.title, { color: c.error }]}>Cancelling the recovery…</Text>
            <Text style={[styles.body, { color: c.text }]}>
              The recovery is stopped once this reaches the AnChat nodes. Until then the other phone
              can still be added.
            </Text>
          </View>
        ) : (
          <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.error }]}>
            <Text style={[styles.title, { color: c.error }]}>Your account is being recovered</Text>
            <Text style={[styles.body, { color: c.text }]}>
              Someone is recovering your account on another phone.
              {state?.execute_after_ms != null
                ? ` It completes ${formatWhen(state.execute_after_ms)}.`
                : ""}{" "}
              If this wasn&apos;t you, cancel it now.
            </Text>
            <TouchableOpacity
              style={[styles.primary, { borderColor: c.error }, busy && styles.disabled]}
              onPress={() => void runCancel()}
              disabled={busy}
              activeOpacity={0.7}
              accessibilityRole="button"
            >
              <Text style={[styles.primaryText, { color: c.error }]}>Cancel recovery</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.secondary}
              onPress={() => setHiddenFor(signature)}
              disabled={busy}
              activeOpacity={0.7}
              accessibilityRole="button"
            >
              <Text style={[styles.secondaryText, { color: c.textSecondary }]}>It was me</Text>
            </TouchableOpacity>
          </View>
        ))}
      {showFailed && (
        <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.error }]}>
          <Text style={[styles.title, { color: c.error }]}>Wrong recovery words</Text>
          <Text style={[styles.body, { color: c.text }]}>
            {failedUnlockMessage(failedUnlocks)} Only someone with your recovery phrase can try — if
            it wasn&apos;t you, move your funds and treat your phrase as exposed.
          </Text>
          <TouchableOpacity
            style={[styles.primary, { borderColor: c.primary }]}
            onPress={() => void runDismiss()}
            activeOpacity={0.7}
            accessibilityRole="button"
          >
            <Text style={[styles.primaryText, { color: c.primary }]}>OK</Text>
          </TouchableOpacity>
        </View>
      )}
      {problem && <Text style={[styles.problem, { color: c.error }]}>{problem}</Text>}
    </View>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    ...StyleSheet.absoluteFill,
    justifyContent: "center",
    paddingHorizontal: 24,
    gap: 16,
    backgroundColor: "rgba(0,0,0,0.72)",
    zIndex: 9001,
    elevation: 9001,
  },
  card: { borderRadius: 16, borderWidth: 1, padding: 20 },
  title: { fontSize: 18, fontWeight: "700", marginBottom: 10 },
  body: { fontSize: 15, lineHeight: 21, marginBottom: 20 },
  primary: { borderWidth: 1, borderRadius: 12, paddingVertical: 12, alignItems: "center" },
  primaryText: { fontSize: 16, fontWeight: "600" },
  secondary: { paddingVertical: 12, alignItems: "center", marginTop: 6 },
  secondaryText: { fontSize: 15 },
  disabled: { opacity: 0.5 },
  problem: { fontSize: 14, lineHeight: 20, textAlign: "center" },
});
