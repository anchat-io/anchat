/**
 * Recovery, for someone who has lost every device (3): the 6 recovery words open the recovery key, the user chooses
 * which of the account's devices to keep, and a 24-hour recovery starts that
 * any of those devices can stop.
 *
 *   explain → words → (unlock) → devices → (start)
 *
 * AN ACCOUNT WITH NO DEVICE. When the head this device verifies
 * lists none, there is nothing to keep and nobody to stop the recovery: the
 * devices step is skipped and the start follows the words, and the server
 * makes it due at once (`recovery-start`), so the waiting screen only has the
 * completion to run. The count is the verified head's (`loadDevices`), the
 * same one the join screen's choice rests on.
 *
 * The server throttles unlock to one attempt per 10 seconds per account and
 * counts every wrong one; the screen shows the throttle as a countdown rather
 * than an error to retry into. The words stay in the fields after a wrong
 * attempt so a single typo can be fixed in place.
 *
 * A start the server refuses for good — another recovery of the account
 * already open, or the account full with no device choice to change — is said
 * by name (ADM-017, ADM-015) with no "Try again": the same start would be
 * refused the same way.
 *
 * The unlocked key is held until the server takes the recovery, so a start
 * that fails returns to the device choice and can be tried again without
 * another unlock (and without the 10-second throttle). On success the
 * admission row turns to recovery/waiting and the gate shows the waiting
 * screen in place of this one.
 */

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { useTheme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { logger } from "@/infrastructure/logger";
import { useRecoveryFlow, type RecoverableDevice } from "@/presentation/hooks/useDeviceAdmission";
import {
  RecoveryThrottledError,
  RecoveryWordsWrongError,
} from "@/core/use-cases/deviceAdmission/recovery";
import {
  afterRecoveryStartFailure,
  hasDevicesToKeep,
} from "@/core/use-cases/deviceAdmission/recoverySteps";
import type { OwnDeviceAdmissionRow } from "@/data/repositories/OwnDeviceAdmissionRepository";
import { acquireScreenCaptureBlock, releaseScreenCaptureBlock } from "@/features/screenshotBlock";
import {
  formatUserError,
  humanizeAdmissionError,
  recoveryThrottled,
  recoveryWordsWrong,
} from "@/shared/errorMessages";
import { useNow } from "../time";
import {
  AdmissionBody,
  AdmissionButton,
  AdmissionScreen,
  AdmissionWorking,
} from "./AdmissionScreen";
import { ArrivalScreen } from "./ArrivalScreen";
import { recoveryStartingView } from "@/shared/arrivalView";
import { useNetworkStatus } from "@/infrastructure/sync/connection/useNetworkStatus";
import {
  RecoveryWordInputs,
  completeRecoveryWords,
  emptyRecoveryWords,
} from "./RecoveryWordInputs";

const CAPTURE_OWNER = "recovery-words-entry";

type AppTheme = ReturnType<typeof useTheme>["theme"];

type Step =
  | "explain"
  | "no-words"
  | "words"
  | "checking"
  | "devices"
  | "starting"
  // A start that failed with no device step to go back to.
  | "start-failed"
  // A start the server refused for good: said, with no button that repeats it.
  | "start-refused";

function describeFailure(err: unknown, message: string): string {
  return formatUserError(humanizeAdmissionError(err, "ADM-008", message));
}

function formatJoined(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `Added ${d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}`;
}

export function RecoveryFlow({
  admission,
  onExit,
}: {
  admission: OwnDeviceAdmissionRow;
  /** Back to the screen the flow was opened from. */
  onExit: () => void;
}) {
  const { theme } = useTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const { loadDevices, unlock, start, hasRecoveryWords } = useRecoveryFlow(admission);
  const [step, setStep] = useState<Step>("explain");
  const [words, setWords] = useState<string[]>(emptyRecoveryWords);
  const [devices, setDevices] = useState<RecoverableDevice[]>([]);
  const [keep, setKeep] = useState<ReadonlySet<string>>(new Set());
  const [problem, setProblem] = useState<string | null>(null);
  const [throttledUntil, setThrottledUntil] = useState<number | null>(null);
  const now = useNow(1_000, throttledUntil !== null);
  const net = useNetworkStatus();
  const throttleLeft =
    throttledUntil !== null ? Math.max(0, Math.ceil((throttledUntil - now) / 1000)) : 0;

  useEffect(() => {
    if (throttledUntil !== null && throttleLeft === 0) setThrottledUntil(null);
  }, [throttledUntil, throttleLeft]);

  // The words are on screen while they are typed and checked.
  const showing = step === "words" || step === "checking";
  useEffect(() => {
    if (!showing) return;
    acquireScreenCaptureBlock(CAPTURE_OWNER);
    return () => releaseScreenCaptureBlock(CAPTURE_OWNER);
  }, [showing]);

  const complete = completeRecoveryWords(words);

  const runStart = useCallback(
    async (keepDeviceIds: string[], failedStep: Step) => {
      setProblem(null);
      setStep("starting");
      try {
        await start(keepDeviceIds);
      } catch (err) {
        logger.warn("admission.recovery_start_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
        // A final refusal is not offered again.
        const next = afterRecoveryStartFailure(err, failedStep, "devices");
        setProblem(formatUserError(next.problem));
        setStep(next.step);
      }
    },
    [start],
  );

  const submitWords = useCallback(async () => {
    const entered = completeRecoveryWords(words);
    if (!entered || throttledUntil !== null) return;
    setProblem(null);
    setStep("checking");
    try {
      await unlock(entered);
    } catch (err) {
      setStep("words");
      if (err instanceof RecoveryWordsWrongError) {
        setProblem(recoveryWordsWrong.message);
        return;
      }
      if (err instanceof RecoveryThrottledError) {
        setThrottledUntil(Date.now() + err.retryAfterMs);
        return;
      }
      logger.warn("admission.recovery_unlock_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      setProblem(describeFailure(err, "Couldn't check your recovery words. Try again."));
      return;
    }
    try {
      const listed = await loadDevices();
      setDevices(listed);
      if (!hasDevicesToKeep(listed)) {
        // Nothing to keep and nobody to stop it: straight to the start.
        void runStart([], "start-failed");
        return;
      }
      setStep("devices");
    } catch (err) {
      logger.warn("admission.recovery_devices_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      setProblem(describeFailure(err, "Couldn't load your devices. Try again."));
      setStep("words");
    }
  }, [words, throttledUntil, unlock, loadDevices, runStart]);

  const toggle = useCallback((deviceId: string) => {
    setKeep(prev => {
      const next = new Set(prev);
      if (next.has(deviceId)) next.delete(deviceId);
      else next.add(deviceId);
      return next;
    });
  }, []);

  // Before asking for words the account may not have: its genesis, as
  // this device verified it, says whether it committed to a recovery key.
  const beginWords = useCallback(async () => {
    setProblem(null);
    setStep("checking");
    try {
      setStep((await hasRecoveryWords()) ? "words" : "no-words");
    } catch (err) {
      logger.warn("admission.recovery_words_check_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      setProblem(describeFailure(err, "Couldn't reach your account. Try again."));
      setStep("explain");
    }
  }, [hasRecoveryWords]);

  if (step === "checking") {
    return (
      <AdmissionScreen title="Recover your account">
        <AdmissionWorking label="Checking — this takes a few seconds" />
      </AdmissionScreen>
    );
  }

  if (step === "starting") {
    // The arrival screen from the words on: "Recovering your account" is what the
    // recovery is drawn on once it is due, through its completion and the restore.
    return (
      <ArrivalScreen
        view={recoveryStartingView(net.isLoading || (net.isConnected && net.isInternetReachable))}
        actions={null}
      />
    );
  }

  if (step === "start-failed") {
    return (
      <AdmissionScreen title="Recover your account">
        {problem && <AdmissionBody tone="error">{problem}</AdmissionBody>}
        <AdmissionButton label="Try again" onPress={() => void runStart([], "start-failed")} />
        <AdmissionButton label="Cancel" kind="quiet" onPress={onExit} />
      </AdmissionScreen>
    );
  }

  if (step === "start-refused") {
    return (
      <AdmissionScreen title="The recovery can't start">
        {problem && <AdmissionBody tone="error">{problem}</AdmissionBody>}
        <AdmissionButton label="Back" onPress={onExit} />
      </AdmissionScreen>
    );
  }

  if (step === "devices") {
    return (
      <AdmissionScreen title="Keep any devices?">
        <AdmissionBody>
          Devices you keep stay on your account. Every other device is removed.
        </AdmissionBody>
        <View style={styles.card}>
          {devices.map((d, i) => {
            const on = keep.has(d.deviceId);
            return (
              <Pressable
                key={d.deviceId}
                style={[styles.row, i > 0 && styles.rowDivider]}
                onPress={() => toggle(d.deviceId)}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: on }}
                accessibilityLabel={d.name || "Unnamed device"}
              >
                <View
                  style={[
                    styles.box,
                    { borderColor: on ? theme.colors.primary : theme.colors.border },
                    on && { backgroundColor: theme.colors.primary },
                  ]}
                >
                  {on && <IconSymbol name="checkmark" size={14} color={theme.colors.background} />}
                </View>
                <View style={styles.rowText}>
                  <Text style={styles.rowTitle}>{d.name || "Unnamed device"}</Text>
                  {!!formatJoined(d.joinedAt) && (
                    <Text style={styles.rowSub}>{formatJoined(d.joinedAt)}</Text>
                  )}
                </View>
              </Pressable>
            );
          })}
        </View>
        {problem && <AdmissionBody tone="error">{problem}</AdmissionBody>}
        <AdmissionButton
          label="Start recovery"
          onPress={() => void runStart(Array.from(keep), "devices")}
        />
        <AdmissionButton label="Cancel" kind="quiet" onPress={onExit} />
      </AdmissionScreen>
    );
  }

  if (step === "words") {
    return (
      <AdmissionScreen title="Enter your recovery words">
        <AdmissionBody>The 6 words you wrote down when you created your account.</AdmissionBody>
        <RecoveryWordInputs
          values={words}
          onChange={next => {
            setWords(next);
            setProblem(null);
          }}
          onSubmit={() => void submitWords()}
        />
        {problem && <AdmissionBody tone="error">{problem}</AdmissionBody>}
        {throttledUntil !== null && (
          <AdmissionBody tone="warning">{recoveryThrottled(throttleLeft).message}</AdmissionBody>
        )}
        <AdmissionButton
          label="Continue"
          onPress={() => void submitWords()}
          disabled={!complete || throttledUntil !== null}
        />
        <AdmissionButton label="Cancel" kind="quiet" onPress={onExit} />
      </AdmissionScreen>
    );
  }

  if (step === "no-words") {
    return (
      <AdmissionScreen title="No recovery words">
        <AdmissionBody>
          This account was created without recovery words, so it can&apos;t be recovered this way. A
          new device can join only when one of your devices approves it.
        </AdmissionBody>
        <AdmissionBody>
          Go back and ask for approval on a device that is still signed in to this account.
        </AdmissionBody>
        <AdmissionButton label="Back" onPress={onExit} />
      </AdmissionScreen>
    );
  }

  // Reached from the "no device can approve" screen, the account lists none: nobody to tell, nobody to stop it, nothing to wait for.
  const noDevice = admission.path === "join" && admission.status === "no-approver";
  return (
    <AdmissionScreen title="Recover your account">
      <AdmissionBody>
        {noDevice
          ? "Your account has no device left, so nothing can stop the recovery and it finishes right away."
          : "Recovery takes 24 hours. Every device on your account will be told and can stop it."}
      </AdmissionBody>
      <AdmissionBody>
        You&apos;ll need your 6 recovery words — not your recovery phrase.
      </AdmissionBody>
      {problem && <AdmissionBody tone="error">{problem}</AdmissionBody>}
      <AdmissionButton label="Continue" onPress={() => void beginWords()} />
      <AdmissionButton label="Back" kind="quiet" onPress={onExit} />
    </AdmissionScreen>
  );
}

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
    card: {
      borderRadius: 14,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface,
      overflow: "hidden",
      marginBottom: 8,
    },
    row: {
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
      paddingVertical: 14,
      paddingHorizontal: 14,
    },
    rowDivider: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: theme.colors.border,
    },
    box: {
      width: 22,
      height: 22,
      borderRadius: 6,
      borderWidth: 1.5,
      alignItems: "center",
      justifyContent: "center",
    },
    rowText: { flex: 1 },
    rowTitle: { fontSize: 15, fontWeight: "600", color: theme.colors.text },
    rowSub: { fontSize: 12, color: theme.colors.textSecondary, marginTop: 2 },
  });
