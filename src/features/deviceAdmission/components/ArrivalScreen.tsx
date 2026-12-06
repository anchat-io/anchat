/**
 * The arrival screen: ONE screen for a device coming into
 * an existing account — "Adding this phone" for a QR link or a join typed with the 12 words,
 * "Recovering your account" for a recovery — from the start of the way in to the end of the
 * restore. A fixed list of rows per way in (`arrivalView`); only the rows' states and the footer
 * change, so nothing on it flips while the person watches.
 *
 * Drawn by the admission gate after the sign-in, and by the QR link's own step before it (with
 * no actions: nothing of the account exists yet to leave or continue past). The session gate
 * draws it too while the new account's stack builds (`AuthProvider`, `arriving`): no actions,
 * but the way off (`exit`) once that wait runs long.
 *
 * Never a spinner with no way out: a step with no answer, or one that waits on another of the
 * person's devices, offers "Continue — the rest arrives in the background"; a settle that runs
 * long offers the way off; a failure says so by name with a way on.
 */

import React, { useMemo } from "react";
import { StyleSheet, Text, View } from "react-native";
import { Spinner } from "@/ui/motion";

import { useTheme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { formatUserError, restoreLeaveFailed, type FriendlyError } from "@/shared/errorMessages";
import type { RestoreStep } from "@/shared/accountRestoreState";
import type { ArrivalJoinWait, ArrivalView } from "@/shared/arrivalView";
import { formatCountdown, groupCode, useNow } from "../time";
import { RECOVERY_RESTORING_PROFILE } from "../recoveryProfileText";
import { AdmissionBody, AdmissionButton, AdmissionScreen } from "./AdmissionScreen";
import { LeaveAccount, REMOVE_ACCOUNT_LABEL, type AdmissionExit } from "./LeaveAccount";

type AppTheme = ReturnType<typeof useTheme>["theme"];

/** What the screen can do once an account is signed in. */
export interface ArrivalActions {
  /** Run the identity bootstrap's settle again (`useSettleAttempt`). */
  retrySettle: () => void;
  /** Past a failed or silent restore step: the restore ends "continued". */
  continueRestore: () => void;
  /** Why the last Continue was not recorded: said under the button, which stays. */
  continueError: FriendlyError | null;
  /** Read the standing again after the restore ended (`leaveEndedRestore`). */
  retryLeave: () => void;
  exit: AdmissionExit;
  /** "I don't have my other devices", under a join that waits for approval. */
  onRecover: () => void;
}

export function ArrivalScreen({
  view,
  actions,
  exit,
}: {
  view: ArrivalView;
  actions: ArrivalActions | null;
  /**
   * With no actions: the way off, drawn for a slow footer only (the session gate's wait for the
   * account's stack, which has nothing to retry or continue past).
   */
  exit?: AdmissionExit;
}) {
  const { theme } = useTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const [first, ...rest] = view.steps;
  const footer = view.footer;
  const recovered = view.path === "recovery" && first?.state === "done";
  const groupsArriving = view.steps.some(
    s => s.key === "groups" && (s.state === "waiting" || s.state === "silent"),
  );
  return (
    <AdmissionScreen title={view.title}>
      {/* What the recovery brings back, once it is the account's. */}
      {recovered ? <AdmissionBody>{RECOVERY_RESTORING_PROFILE}</AdmissionBody> : null}
      {/* The steps sit centred under the title as one block, their icons in a column;
          a join's wait (code, time, ways off) runs the full width between them. */}
      <View style={styles.steps}>
        {view.joinWait ? (
          <>
            {first ? (
              <View style={styles.stepBlock}>
                <StepRow step={first} />
              </View>
            ) : null}
            <JoinWait wait={view.joinWait} actions={actions} />
            {rest.length > 0 ? (
              <View style={styles.stepBlock}>
                {rest.map(step => (
                  <StepRow key={step.key} step={step} />
                ))}
              </View>
            ) : null}
          </>
        ) : (
          <View style={styles.stepBlock}>
            {[first, ...rest].map(step => (step ? <StepRow key={step.key} step={step} /> : null))}
          </View>
        )}
      </View>
      {view.problem ? (
        <AdmissionBody tone="error">{formatUserError(view.problem)}</AdmissionBody>
      ) : null}
      {view.offline && footer.kind !== "settle-failed" ? (
        <AdmissionBody tone="warning">Waiting for the network.</AdmissionBody>
      ) : null}
      {groupsArriving ? (
        <AdmissionBody>
          Groups whose members still have to come online appear in your chat list as they arrive.
        </AdmissionBody>
      ) : null}
      {actions ? (
        <Footer view={view} actions={actions} />
      ) : exit && footer.kind === "slow" ? (
        <SlowFooter exit={exit} />
      ) : null}
    </AdmissionScreen>
  );
}

function RemoveHere({ exit }: { exit: AdmissionExit }) {
  return (
    <AdmissionButton
      label={REMOVE_ACCOUNT_LABEL}
      kind="quiet"
      onPress={exit.remove}
      busy={exit.leaving === "remove"}
    />
  );
}

/** Past `SETTLE_SLOW_MS`: it says so, and offers the way off. */
function SlowFooter({ exit }: { exit: AdmissionExit }) {
  return (
    <>
      <AdmissionBody>
        This is taking longer than usual. Check your connection — it carries on by itself.
      </AdmissionBody>
      <RemoveHere exit={exit} />
    </>
  );
}

function Footer({ view, actions }: { view: ArrivalView; actions: ArrivalActions }) {
  const footer = view.footer;
  const remove = <RemoveHere exit={actions.exit} />;
  let body: React.ReactNode = null;
  switch (footer.kind) {
    case "none":
      break;
    case "slow":
      body = <SlowFooter exit={actions.exit} />;
      break;
    case "settle-failed":
      body = (
        <>
          <AdmissionBody tone="warning">
            This phone couldn&apos;t finish setting up. Check your connection and try again —
            nothing is lost.
          </AdmissionBody>
          <AdmissionButton label="Try again" onPress={actions.retrySettle} />
          {remove}
        </>
      );
      break;
    case "restore-failed":
      body = (
        <>
          <AdmissionBody tone="error">{formatUserError(footer.error)}</AdmissionBody>
          <AdmissionButton label="Continue" onPress={actions.continueRestore} />
        </>
      );
      break;
    case "continue":
      // It ends nothing by itself: the rest keeps arriving in the background.
      body = (
        <AdmissionButton
          label="Continue — the rest arrives in the background"
          kind="quiet"
          onPress={actions.continueRestore}
        />
      );
      break;
    case "stuck":
      body = (
        <>
          <AdmissionBody tone="warning">{formatUserError(restoreLeaveFailed)}</AdmissionBody>
          <AdmissionButton label="Try again" onPress={actions.retryLeave} />
        </>
      );
      break;
  }
  return (
    <>
      {body}
      {actions.continueError ? (
        <AdmissionBody tone="error">{formatUserError(actions.continueError)}</AdmissionBody>
      ) : null}
    </>
  );
}

/** Under a join's first row while it waits for approval: the code, the time left, the ways off. */
function JoinWait({ wait, actions }: { wait: ArrivalJoinWait; actions: ArrivalActions | null }) {
  const { theme } = useTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const now = useNow(1_000, wait.expiresAtMs !== null);
  return (
    <View style={styles.joinWait}>
      {wait.code ? (
        <Text style={styles.code} selectable={false} accessibilityLabel={`Code ${wait.code}`}>
          {groupCode(wait.code)}
        </Text>
      ) : null}
      {wait.expiresAtMs !== null ? (
        <Text style={styles.timer}>Time left {formatCountdown(wait.expiresAtMs, now)}</Text>
      ) : null}
      {wait.problem ? (
        <AdmissionBody tone="error">{formatUserError(wait.problem)}</AdmissionBody>
      ) : null}
      {actions ? (
        <>
          <AdmissionButton
            label="I don't have my other devices"
            kind="secondary"
            onPress={actions.onRecover}
          />
          <LeaveAccount exit={actions.exit} />
        </>
      ) : null}
    </View>
  );
}

function StepRow({ step }: { step: RestoreStep }) {
  const { theme } = useTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const color =
    step.state === "done"
      ? theme.colors.primary
      : step.state === "failed"
        ? theme.colors.error
        : step.state === "needs-other"
          ? theme.colors.warning
          : theme.colors.textSecondary;
  const idle = step.state === "idle";
  return (
    <View
      style={[styles.row, idle && styles.idle]}
      accessibilityLabel={`${step.label}: ${step.detail ?? stateWord(step)}`}
    >
      <View style={styles.icon}>
        {step.state === "waiting" ? (
          <Spinner size={20} tone="brand" />
        ) : idle ? (
          <View style={[styles.dot, { backgroundColor: color }]} />
        ) : (
          <IconSymbol
            name={
              step.state === "done"
                ? "checkmark.circle.fill"
                : step.state === "failed"
                  ? "exclamationmark.triangle"
                  : "exclamationmark.circle"
            }
            size={18}
            color={color}
          />
        )}
      </View>
      <View style={styles.text}>
        <Text style={styles.label}>{step.label}</Text>
        {step.detail ? <Text style={[styles.detail, { color }]}>{step.detail}</Text> : null}
      </View>
    </View>
  );
}

function stateWord(step: RestoreStep): string {
  switch (step.state) {
    case "done":
      return "done";
    case "failed":
      return "failed";
    case "silent":
      return "no answer yet";
    case "waiting":
      return "in progress";
    case "idle":
      return "not started";
    case "needs-other":
      return "waiting for another device";
  }
}

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
    steps: { marginVertical: 16, gap: 14 },
    stepBlock: { alignSelf: "center", maxWidth: "100%", gap: 14 },
    row: { flexDirection: "row", alignItems: "center", gap: 12 },
    idle: { opacity: 0.45 },
    icon: { width: 24, alignItems: "center" },
    dot: { width: 8, height: 8, borderRadius: 4 },
    text: { flexShrink: 1 },
    label: { fontSize: 16, color: theme.colors.text },
    detail: { fontSize: 13, marginTop: 2 },
    joinWait: { alignSelf: "stretch" },
    code: {
      fontSize: 44,
      fontWeight: "700",
      letterSpacing: 4,
      color: theme.colors.primary,
      textAlign: "center",
      marginVertical: 12,
      fontVariant: ["tabular-nums"],
    },
    timer: {
      fontSize: 14,
      color: theme.colors.textSecondary,
      textAlign: "center",
      marginBottom: 8,
      fontVariant: ["tabular-nums"],
    },
  });
