/**
 * A recovery this device started (4): waiting out
 * its 24 hours, or ended by the account before it completed.
 *
 * The waiting screen names the moment in the reader's own time zone and says
 * plainly that the account's other devices were told and can stop it — the
 * delay exists so the owner can, if this is not the owner. While it waits the
 * gate's hook (`useRecoveryFlow`) checks on it and completes it when due; once
 * due, and through its completion and the restore, the arrival screen draws it
 * ("Recovering your account", `arrivalView`). A check that failed is
 * said here, under the moment.
 *
 * The phone can be used for another account meanwhile: "Use another
 * account" keeps this one here, and signing in to it again comes back to this
 * screen, which completes the recovery if it came due while away.
 */

import React from "react";

import type { RecoveryProgress } from "@/core/use-cases/deviceAdmission/recovery";
import type { OwnDeviceAdmissionRow } from "@/data/repositories/OwnDeviceAdmissionRepository";
import {
  formatUserError,
  humanizeAdmissionError,
  humanizeRecoveryStartError,
  recoveryStopped,
} from "@/shared/errorMessages";
import { DeviceLimitError } from "@/shared/deviceLimit";
import { formatWhen } from "../time";
import { AdmissionBody, AdmissionButton, AdmissionScreen } from "./AdmissionScreen";
import { LeaveAccount, REMOVE_ACCOUNT_LABEL, type AdmissionExit } from "./LeaveAccount";

export function RecoveryWaiting({
  admission,
  progress,
  error,
  exit,
}: {
  admission: OwnDeviceAdmissionRow;
  /** The recovery's last check (`useRecoveryFlow`, held by the gate). */
  progress: RecoveryProgress | null;
  /** The last check's failure as thrown, or null. */
  error: unknown;
  exit: AdmissionExit;
}) {
  const executeAfterMs =
    progress?.kind === "waiting" ? progress.executeAfterMs : admission.execute_after_ms;
  return (
    <AdmissionScreen title="Recovery in progress">
      <AdmissionBody>
        {executeAfterMs !== null
          ? `Your account will be recovered on this phone at ${formatWhen(executeAfterMs)}.`
          : "Your account will be recovered on this phone 24 hours after the recovery started."}{" "}
        Your other devices have been told and can stop it.
      </AdmissionBody>
      {error != null && (
        <AdmissionBody tone="error">
          {formatUserError(
            humanizeAdmissionError(
              error,
              "ADM-009",
              "Couldn't check on the recovery. It will try again.",
            ),
          )}
        </AdmissionBody>
      )}
      <LeaveAccount exit={exit} />
    </AdmissionScreen>
  );
}

/**
 * The recovery was stopped from another of the account's devices: the gateway
 * refused this phone's session as revoked, which is how a denied recovering session learns it.
 * Final for this phone — it cannot sign in to the account again with this device key — so no
 * "Start again": the way on is removing the account from this phone (and adding it again).
 */
export function RecoveryStopped({ exit }: { exit: AdmissionExit }) {
  return (
    <AdmissionScreen title="Recovery stopped">
      <AdmissionBody>{formatUserError(recoveryStopped)}</AdmissionBody>
      <AdmissionButton
        label={REMOVE_ACCOUNT_LABEL}
        onPress={exit.remove}
        busy={exit.leaving === "remove"}
      />
    </AdmissionScreen>
  );
}

export function RecoveryEnded({
  admission,
  onStartAgain,
  exit,
}: {
  admission: OwnDeviceAdmissionRow;
  onStartAgain: () => void;
  exit: AdmissionExit;
}) {
  const stale = admission.status === "stale";
  // The account filled while the recovery waited: the server closed
  // it. Its own sentence, ADM-015. "Start again" stays: a new start chooses
  // again which devices to keep, and one that keeps fewer makes room.
  const full = admission.status === "device-limit";
  return (
    <AdmissionScreen
      title={
        full
          ? "Your account is full"
          : stale
            ? "Your account changed while recovery was waiting"
            : "Recovery was cancelled"
      }
    >
      <AdmissionBody>
        {full
          ? formatUserError(humanizeRecoveryStartError(new DeviceLimitError()))
          : stale
            ? "The devices on your account changed before the recovery could finish, so it no longer applies. You can start it again."
            : "One of your devices cancelled it. You can start it again."}
      </AdmissionBody>
      <AdmissionButton label="Start again" onPress={onStartAgain} />
      <LeaveAccount exit={exit} />
    </AdmissionScreen>
  );
}
