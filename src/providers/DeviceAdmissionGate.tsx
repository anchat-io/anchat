/**
 * A device that is not yet a device of its account shows how it gets in, and
 * nothing else.
 *
 * The seed alone is not a device. Until a roster this device verified lists
 * it, it receives no message and the server refuses it everything but the
 * calls that get it in — so the app underneath would only be a set of screens
 * that fail. One screen covers it instead, and says which of the three ways
 * in this device is on:
 *
 *   genesis   a new account: create the 6 recovery words, then the account's
 *             first device is published;
 *   join      the seed on a new phone: one of the account's devices approves
 *             it, matching a 6-digit code;
 *   recovery  no device left: the recovery words start a 24-hour recovery the
 *             account's devices can stop.
 *
 * While the account waits (a join request with its devices, a recovery
 * counting down), and while a new phone has yet to choose how to join
 * (nothing sent, so the picker says nothing of it), the screen
 * offers two ways off it: "Use another
 * account", a plain logout that keeps the account here waiting — the picker
 * shows it so, and signing in again lands back on this screen — and "Remove
 * this account from this phone", the erase. Elsewhere only the erase.
 *
 * The standing is this device's own record (`useThisDeviceStanding`), never
 * the server's word alone, and no screen here decides the device is in: each
 * flow ends by re-running the identity bootstrap, whose chain verification
 * turns the standing to member — and that is what takes this screen away.
 *
 * ONE SCREEN FOR THE WAY IN. A device
 * coming into an existing account — a QR link, a join typed with the 12 words,
 * a recovery — is shown the arrival screen (`arrivalView`, `ArrivalScreen`)
 * from the start of its way in to the end of its restore, from ONE place in
 * this gate, so it never flips between screens while its rows move. Everything
 * that feeds it (the link, the join's and the recovery's checks, the restore's
 * facts, the bootstrap's settle) is read here, in the gate that is always
 * mounted, and handed to the screens that still draw their own states — so
 * nothing polls twice when one screen gives way to another.
 *
 * Built like `DeviceRemovedGate`: an in-tree View, not a native Modal, with the native modals hidden while it shows; it sits
 * under the app lock, which still asks first. Its alerts are asked `aboveCover`
 * for the same reason: any other alert is hidden while this cover is up.
 */

import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { StyleSheet, View } from "react-native";
import { showAlert } from "@/shared/alert";
import { useWallet } from "@rootwallet-io/root/react";

import { useTheme } from "@/ui/theme";
// Static: signing out must not wait for the bundler to hand over the teardown.
import {
  canSwitchAway,
  removeAccountHere,
  switchToAnotherAccount,
} from "@/features/deviceAdmission/leaveAdmission";
import {
  REMOVE_ACCOUNT_LABEL,
  type AdmissionExit,
} from "@/features/deviceAdmission/components/LeaveAccount";
import { LOGIN_ACCOUNT_PICKER_HREF } from "@/features/auth/loginRoutes";
import { navigateAfterTeardown } from "./navigateAfterTeardown";
import { useThisDeviceStanding } from "@/presentation/hooks/useThisDeviceStanding";
import {
  admissionCover,
  leaveEndedRestore,
  stillSettling,
  type AdmissionCover,
} from "@/infrastructure/crypto/admissionCover";
import type { ThisDeviceStanding } from "@/infrastructure/crypto/deviceStanding";
import type { OwnDeviceAdmissionRow } from "@/data/repositories/OwnDeviceAdmissionRepository";
import { setDeviceAdmissionCoverVisible } from "@/features/auth/appLock/appLockVisibility";
import { RecoveryWordsSetup } from "@/features/deviceAdmission/components/RecoveryWordsSetup";
import { JoinAdmission } from "@/features/deviceAdmission/components/JoinAdmission";
import { RecoveryFlow } from "@/features/deviceAdmission/components/RecoveryFlow";
import {
  RecoveryEnded,
  RecoveryStopped,
  RecoveryWaiting,
} from "@/features/deviceAdmission/components/RecoveryStatus";
import {
  AdmissionBody,
  AdmissionButton,
  AdmissionScreen,
  AdmissionWorking,
} from "@/features/deviceAdmission/components/AdmissionScreen";
import {
  ArrivalScreen,
  type ArrivalActions,
} from "@/features/deviceAdmission/components/ArrivalScreen";
import { RecoveryWordsProof } from "@/features/deviceAdmission/components/RecoveryWordsProof";
import { arrivalSettled, useLinkArrival } from "@/features/deviceLink/linkArrival";
import { useAccountRestore } from "@/presentation/hooks/useAccountRestore";
import { useJoinProgress, useRecoveryFlow } from "@/presentation/hooks/useDeviceAdmission";
import {
  SETTLE_SLOW_MS,
  useSettleAttempt,
  useSlowAfter,
} from "@/presentation/hooks/useSettleAttempt";
import { arrivalView, arrivalWaitsOnOther, type ArrivalView } from "@/shared/arrivalView";
import { formatUserError, humanizeAdmissionError } from "@/shared/errorMessages";
import { authStore } from "@/state/stores/authStore";
import { logger } from "@/infrastructure/logger";

type AppTheme = ReturnType<typeof useTheme>["theme"];

function readAuthStatus() {
  return authStore.getState().status;
}

export function DeviceAdmissionGate() {
  const standing = useThisDeviceStanding();
  const status = useSyncExternalStore(authStore.subscribe, readAuthStatus, readAuthStatus);
  const linkArrival = useLinkArrival();
  // Every cover is the standing's, and a QR link arriving keeps the arrival screen it
  // started on: nothing shows the app, or another screen, between the link and the
  // restore's end.
  const cover = admissionCover(
    status,
    standing,
    linkArrival ? { deviceId: linkArrival.deviceId } : null,
  );
  const row = standing?.kind === "admission" ? standing.admission : null;

  // Read here, once, for every screen that shows them.
  const join = useJoinProgress(row?.path === "join" ? row : null);
  const recovery = useRecoveryFlow(row?.path === "recovery" ? row : null);
  const restoreOpen = standing?.kind === "member" && standing.restore.phase === "open";
  const restore = useAccountRestore(cover?.kind === "arriving" && restoreOpen ? cover.path : null);
  const settle = useSettleAttempt(
    cover?.kind === "setting-up" || (cover?.kind === "arriving" && stillSettling(standing)),
  );
  const ended = useEndedRestoreLeave(cover?.kind === "arriving" && restoreOpen && !restore.view);
  const waitSlow = useSlowAfter(
    arrivalWaitsOnOther(cover, standing, join.progress),
    SETTLE_SLOW_MS,
  );
  // The way in is over once the standing reads a member with nothing to restore.
  const settledMember = standing?.kind === "member" && standing.restore.phase === "none";
  useEffect(() => {
    if (settledMember) arrivalSettled();
  }, [settledMember]);

  const arrival = arrivalView({
    cover,
    standing,
    link: linkArrival?.kind ?? null,
    join: { progress: join.progress, error: join.error },
    recovery: { progress: recovery.progress, error: recovery.error },
    settle,
    waitSlow,
    restore: restore.view,
    ended: ended.phase,
    nowMs: Date.now(),
    online: restore.online,
  });
  const covering = cover !== null;

  useEffect(() => {
    setDeviceAdmissionCoverVisible(covering);
    return () => setDeviceAdmissionCoverVisible(false);
  }, [covering]);

  if (cover === null) return null;
  // The one place the arrival screen is drawn: every state of a way in that is a step of it.
  if (arrival) {
    return (
      <ArrivalCover
        view={arrival}
        admission={row}
        retrySettle={settle.retry}
        continueRestore={restore.continuePastFailure}
        continueError={restore.continueError}
        retryLeave={ended.retry}
      />
    );
  }
  return (
    <OwnCover cover={cover} standing={standing} join={join} recovery={recovery} settle={settle} />
  );
}

/** Every cover that is not the arrival: the screens each way in still draws on its own. */
function OwnCover({
  cover,
  standing,
  join,
  recovery,
  settle,
}: {
  cover: Exclude<AdmissionCover, null>;
  standing: ThisDeviceStanding | null;
  join: ReturnType<typeof useJoinProgress>;
  recovery: ReturnType<typeof useRecoveryFlow>;
  settle: ReturnType<typeof useSettleAttempt>;
}) {
  switch (cover.kind) {
    case "admission":
      return <DeviceAdmissionScreen admission={cover.admission} join={join} recovery={recovery} />;
    case "setting-up":
      return <DeviceSettingUpScreen settle={settle} />;
    case "blank":
      return <BlankCover />;
    case "arriving":
      // `arrivalView` draws every arriving cover; nothing else may.
      throw new Error(
        `deviceAdmission: an arriving cover with no arrival view (standing ${standing?.kind ?? "null"})`,
      );
  }
}

/**
 * The arrival screen over the app (`arrivalView`, `ArrivalScreen`): its actions are the gate's
 * hooks', and its ways off are the admission's (`useAdmissionExit`).
 */
function ArrivalCover({
  view,
  admission,
  retrySettle,
  continueRestore,
  continueError,
  retryLeave,
}: {
  view: ArrivalView;
  admission: OwnDeviceAdmissionRow | null;
} & Omit<ArrivalActions, "exit" | "onRecover">) {
  const { theme } = useTheme();
  const styles = makeStyles(theme);
  const exit = useAdmissionExit(admission);
  // "I don't have my other devices" under a join that waits: the recovery's word steps.
  const [recovering, setRecovering] = useState(false);
  const onRecover = useCallback(() => setRecovering(true), []);
  if (recovering && admission?.path === "join") {
    return (
      <View style={styles.cover} accessibilityViewIsModal>
        <RecoveryFlow admission={admission} onExit={() => setRecovering(false)} />
      </View>
    );
  }
  return (
    <View style={styles.cover} accessibilityViewIsModal>
      <ArrivalScreen
        view={view}
        actions={{ retrySettle, continueRestore, continueError, retryLeave, exit, onRecover }}
      />
    </View>
  );
}

/**
 * The restore ended and the cover still stands: the standing is read again
 * (`leaveEndedRestore`); if it does not move, the arrival screen says so by name with
 * "Try again" — never a cover with no way on, never a timer.
 */
function useEndedRestoreLeave(active: boolean): { phase: "reading" | "stuck"; retry: () => void } {
  const [phase, setPhase] = useState<"reading" | "stuck">("reading");
  // Each attempt's own number: an answer that comes after the cover moved on (or after Try again
  // started another) says nothing — a late "stuck" over a restore that left, or a new one.
  const generation = useRef(0);
  const attempt = useCallback(async () => {
    const mine = ++generation.current;
    setPhase("reading");
    const { tryGetLocalFirstInfra } = await import("@/infrastructure/CompositionRoot");
    const infra = tryGetLocalFirstInfra();
    if (!infra) return;
    // "left": the standing published, and the cover goes by itself.
    const left = await leaveEndedRestore(() => infra.refreshDeviceStanding());
    // MUTATION: no generation check — a late "stuck" lands on the next restore's rows.
    if (left === "stuck" && generation.current === mine) setPhase("stuck");
  }, []);
  useEffect(() => {
    if (active) {
      void attempt();
      return;
    }
    generation.current += 1;
    setPhase("reading");
  }, [active, attempt]);
  return { phase, retry: () => void attempt() };
}

/**
 * The theme's background and nothing else: a finished signup whose standing is not read yet
 * (`admissionCover`). No text — it lasts as long as the stack's first reading.
 */
function BlankCover() {
  const { theme } = useTheme();
  const styles = makeStyles(theme);
  return <View style={styles.cover} accessibilityViewIsModal />;
}

/**
 * "Setting up your account…" while the device's first standing or its genesis
 * is on its way. It normally takes a couple of seconds, and a sign-out button
 * there only alarms. If it is still running after
 * `SETTLE_SLOW_MS`, it says so and offers the way out — a spinner with no
 * way out would hold a phone that cannot reach the server.
 */
function SettingUpAccount({
  slow,
  onSignOut,
  signingOut,
}: {
  slow: boolean;
  onSignOut: () => void;
  signingOut: boolean;
}) {
  return (
    <AdmissionScreen title="Almost there">
      <AdmissionWorking label="Setting up your account…" />
      {slow ? (
        <>
          <AdmissionBody>
            This is taking longer than usual. Check your connection — it carries on by itself.
          </AdmissionBody>
          <AdmissionButton
            label={REMOVE_ACCOUNT_LABEL}
            kind="quiet"
            onPress={onSignOut}
            busy={signingOut}
          />
        </>
      ) : null}
    </AdmissionScreen>
  );
}

/** A genesis publishing its version 1: "Setting up your account…", slow after a while. */
function GenesisPublishing({
  onSignOut,
  signingOut,
}: {
  onSignOut: () => void;
  signingOut: boolean;
}) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), SETTLE_SLOW_MS);
    return () => clearTimeout(timer);
  }, []);
  return <SettingUpAccount slow={slow} onSignOut={onSignOut} signingOut={signingOut} />;
}

/**
 * Between the end of the signup and the device's first standing, with no link arriving: the
 * identity bootstrap is running. The gate's settle attempt (`useSettleAttempt`) asks it, joins
 * the run already in flight, and offers to try again when the device is still unplaced after it.
 */
function DeviceSettingUpScreen({ settle }: { settle: ReturnType<typeof useSettleAttempt> }) {
  const { theme } = useTheme();
  const styles = makeStyles(theme);
  const exit = useAdmissionExit(null);
  const signingOut = exit.leaving === "remove";
  const confirmSignOut = exit.remove;

  return (
    <View style={styles.cover} accessibilityViewIsModal>
      {settle.phase !== "failed" ? (
        <SettingUpAccount slow={settle.slow} onSignOut={confirmSignOut} signingOut={signingOut} />
      ) : (
        <AdmissionScreen title="Setup isn't finished yet">
          <AdmissionBody tone="warning">
            This phone couldn&apos;t finish setting up your account. Check your connection and try
            again — nothing is lost.
          </AdmissionBody>
          <AdmissionButton label="Try again" onPress={settle.retry} />
          <AdmissionButton
            label={REMOVE_ACCOUNT_LABEL}
            kind="quiet"
            onPress={confirmSignOut}
            busy={signingOut}
          />
        </AdmissionScreen>
      )}
    </View>
  );
}

/**
 * The two ways off the cover (`leaveAdmission`). Remove is the erase
 * — the same teardown `DeviceRemovedGate` runs — behind a confirmation that
 * says what it erases. Use another account is a plain logout that keeps the
 * account here, offered only while `admission` waits for something or has yet
 * to choose (`canSwitchAway`); it needs no confirmation, since nothing is lost.
 */
function useAdmissionExit(admission: OwnDeviceAdmissionRow | null): AdmissionExit {
  const { lock: lockWallet } = useWallet();
  const [leaving, setLeaving] = useState<AdmissionExit["leaving"]>(null);
  const canSwitch = admission !== null && canSwitchAway(admission);

  const remove = useCallback(async () => {
    setLeaving("remove");
    try {
      await removeAccountHere({ lockWallet, navigate: () => navigateAfterTeardown("/login") });
    } catch (err) {
      logger.error("deviceAdmission.sign_out_failed", err);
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
      "Everything this app holds for the account on this phone is erased, and a request or a recovery waiting here ends with it. You can add the account again later with your recovery phrase.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Remove", style: "destructive", onPress: () => void remove() },
      ],
      { aboveCover: true },
    );
  }, [remove]);

  const switchAccount = useCallback(async () => {
    if (!admission) return;
    setLeaving("switch");
    try {
      await switchToAnotherAccount(admission, {
        lockWallet,
        navigate: () => navigateAfterTeardown(LOGIN_ACCOUNT_PICKER_HREF),
      });
    } catch (err) {
      logger.error("deviceAdmission.switch_account_failed", err);
      setLeaving(null);
      showAlert(
        "Couldn't sign out",
        formatUserError(humanizeAdmissionError(err, "ADM-014", "Please try again.")),
        undefined,
        { aboveCover: true },
      );
    }
  }, [admission, lockWallet]);

  return {
    switchAccount: canSwitch ? () => void switchAccount() : null,
    remove: confirmRemove,
    leaving,
  };
}

function DeviceAdmissionScreen({
  admission,
  join,
  recovery,
}: {
  admission: OwnDeviceAdmissionRow;
  join: ReturnType<typeof useJoinProgress>;
  recovery: ReturnType<typeof useRecoveryFlow>;
}) {
  const { theme } = useTheme();
  const styles = makeStyles(theme);
  const exit = useAdmissionExit(admission);
  const signingOut = exit.leaving === "remove";
  const confirmSignOut = exit.remove;
  // "I don't have my other devices" / "Start again": the recovery steps are
  // this screen's own until `start` lands and the row turns to waiting.
  const [recovering, setRecovering] = useState(false);
  const recoveryWaiting = admission.path === "recovery" && admission.status === "waiting";
  useEffect(() => {
    if (recoveryWaiting) setRecovering(false);
  }, [recoveryWaiting]);

  let content: React.ReactNode;
  if (recovering && !recoveryWaiting) {
    content = <RecoveryFlow admission={admission} onExit={() => setRecovering(false)} />;
  } else if (admission.path === "genesis") {
    content =
      admission.status === "publishing" ? (
        <GenesisPublishing onSignOut={confirmSignOut} signingOut={signingOut} />
      ) : admission.status === "needs-words" ? (
        <RecoveryWordsSetup />
      ) : admission.status === "needs-proof" ? (
        <RecoveryWordsProof onSignOut={confirmSignOut} signingOut={signingOut} />
      ) : admission.status === "refused" ? (
        <AdmissionScreen title="Setup couldn't be finished">
          <AdmissionBody tone="error">
            The server would not accept this account&apos;s setup, or the recovery words it holds
            are not the ones this phone created. Nothing was set up. Sign out, and if you did not
            start another sign-up with this recovery phrase, treat the phrase as exposed.
          </AdmissionBody>
          <AdmissionButton
            label={REMOVE_ACCOUNT_LABEL}
            onPress={confirmSignOut}
            busy={signingOut}
          />
        </AdmissionScreen>
      ) : (
        unreachable(admission)
      );
  } else if (admission.path === "join") {
    content = (
      <JoinAdmission
        admission={admission}
        error={join.error}
        askAgain={join.askAgain}
        onRecover={() => setRecovering(true)}
        exit={exit}
      />
    );
  } else if (recoveryWaiting) {
    content = (
      <RecoveryWaiting
        admission={admission}
        progress={recovery.progress}
        error={recovery.error}
        exit={exit}
      />
    );
  } else if (admission.status === "stopped") {
    // The account stopped this recovery; never ADM-009 and never "Start again".
    content = <RecoveryStopped exit={exit} />;
  } else if (
    admission.status === "cancelled" ||
    admission.status === "stale" ||
    admission.status === "device-limit"
  ) {
    content = (
      <RecoveryEnded admission={admission} onStartAgain={() => setRecovering(true)} exit={exit} />
    );
  } else {
    content = unreachable(admission);
  }

  return (
    <View style={styles.cover} accessibilityViewIsModal>
      {content}
    </View>
  );
}

/**
 * A status that does not belong to its path (`OwnDeviceAdmissionRepository`
 * writes each path's own). Shown as nothing would hide a device stuck with no
 * way in, so it fails loudly instead.
 */
function unreachable(admission: OwnDeviceAdmissionRow): never {
  throw new Error(
    `deviceAdmission: status "${admission.status}" does not belong to path "${admission.path}"`,
  );
}

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
    cover: {
      ...StyleSheet.absoluteFill,
      backgroundColor: theme.colors.background,
      zIndex: 9998,
      elevation: 9998,
    },
  });
