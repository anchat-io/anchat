/**
 * A device signing in with the seed, on its way to be let in by one of the
 * account's devices — every state of it but the wait.
 *
 * While the request is open (`requested`) the device is on its way in, and the
 * arrival screen draws it (`arrivalView`): the code the owner picks on
 * the other device, the request's 10 minutes counting down, the ways off — on
 * the same rows that follow it through the approval and the restore.
 *
 * Refusals are said in plain words, not retried: another request already
 * waiting, the day's requests spent. A denial is final for this device's keys, so its only way out is removing the account here.
 *
 * NOBODY TO ASK. When the account's head lists no device — its only
 * one was Forgotten — the server stores no request (`no-approver`), and this
 * screen says so instead of "open AnChat on one of your other devices": the
 * way in is a recovery with the 6 recovery words, or, for an account created
 * without them, there is none on this phone.
 *
 * CHOOSING. A phone that signs in with the seed has sent nothing:
 * a request alerts every device of the account and spends one of its three a
 * day, which is noise when the owner means to recover with the 6 words. The
 * screen offers the two ways in; only "Approve from another device" sends the
 * request, and the waiting screen follows. An account with no device to ask
 * never reaches this screen (`no-approver`).
 *
 * THE ACCOUNT IS FULL. A request the server refused because the
 * account already holds the most devices it may is its own row status
 * (`device-limit`): the screen says the one sentence (ADM-015) and offers no
 * "Ask again" — the request would be refused the same way until a device is
 * removed on another phone, and the next start of the app then offers the
 * choice again. A recovery stays offered: one that removes the lost devices
 * makes room. Any other final refusal (`retryable: false`, e.g. this phone
 * already registered, ADM-016) is said without "Ask again" too.
 *
 * WITHDRAWN. A phone that asked to join and then started a recovery
 * has its request closed by the server; the screen says the recovery is the
 * way in and offers no second request.
 */

import React, { useCallback, useEffect, useState } from "react";

import { logger } from "@/infrastructure/logger";
import { accountHasRecoveryWords } from "@/presentation/hooks/useDeviceAdmission";
import type { OwnDeviceAdmissionRow } from "@/data/repositories/OwnDeviceAdmissionRepository";
import {
  formatUserError,
  humanizeAdmissionError,
  humanizeJoinError,
  joinNoApprover,
  joinProblemOf,
} from "@/shared/errorMessages";
import { DeviceLimitError } from "@/shared/deviceLimit";
import {
  AdmissionBody,
  AdmissionButton,
  AdmissionScreen,
  AdmissionWorking,
} from "./AdmissionScreen";
import { LeaveAccount, REMOVE_ACCOUNT_LABEL, type AdmissionExit } from "./LeaveAccount";

/** The account-full sentence, ADM-015, as every place says it. */
const accountFull = humanizeJoinError(new DeviceLimitError());

export function JoinAdmission({
  admission,
  error,
  askAgain,
  onRecover,
  exit,
}: {
  admission: OwnDeviceAdmissionRow;
  /** The join's last failure as thrown (`useJoinProgress`, held by the gate). */
  error: unknown;
  /** Ask the account's devices (`useJoinProgress`, held by the gate). */
  askAgain: () => Promise<void>;
  onRecover: () => void;
  exit: AdmissionExit;
}) {
  const [asking, setAsking] = useState(false);

  const ask = useCallback(async () => {
    setAsking(true);
    try {
      await askAgain();
    } catch (err) {
      // The hook keeps it as `error`, which this screen shows.
      logger.warn("admission.join_ask_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setAsking(false);
    }
  }, [askAgain]);

  // A request with the account's devices is a step of the arrival (`arrivalView`): drawn by the
  // arrival screen, with its code and countdown, never here.
  if (admission.status === "requested") {
    throw new Error("deviceAdmission: a join request waiting is drawn by the arrival screen");
  }

  // Humanized from the error AS THROWN: its code and reason decide
  // the sentence, and whether "Ask again" can help at all.
  const said = joinProblemOf(error);
  const problem = said.problem ? formatUserError(said.problem) : null;
  const askable = said.askAgain;

  if (admission.status === "denied") {
    return (
      <AdmissionScreen title="This device was not approved">
        <AdmissionBody>
          One of your devices refused it. To use your account here, remove it from this phone and
          add it again from a device you control.
        </AdmissionBody>
        <AdmissionButton
          label={REMOVE_ACCOUNT_LABEL}
          kind="secondary"
          onPress={exit.remove}
          busy={exit.leaving === "remove"}
        />
      </AdmissionScreen>
    );
  }

  if (admission.status === "choosing") {
    return (
      <AdmissionScreen title="Open your account on this phone">
        <AdmissionBody>
          Choose how to add this phone. Approving from another device asks your other devices to let
          it in. Without them, you can recover the account with your 6 recovery words — it takes 24
          hours.
        </AdmissionBody>
        {problem && <AdmissionBody tone="error">{problem}</AdmissionBody>}
        {askable && (
          <AdmissionButton
            label="Approve from another device"
            onPress={() => void ask()}
            busy={asking}
          />
        )}
        <AdmissionButton
          label="I don't have my other devices"
          kind="secondary"
          onPress={onRecover}
          disabled={asking}
        />
        <LeaveAccount exit={exit} />
      </AdmissionScreen>
    );
  }

  if (admission.status === "no-approver") {
    return <NoApprover onRecover={onRecover} exit={exit} />;
  }

  if (admission.status === "device-limit") {
    return (
      <AdmissionScreen title="This phone can't be added">
        <AdmissionBody>{formatUserError(accountFull)}</AdmissionBody>
        <AdmissionButton
          label="I don't have my other devices"
          kind="secondary"
          onPress={onRecover}
        />
        <LeaveAccount exit={exit} />
      </AdmissionScreen>
    );
  }

  if (admission.status === "withdrawn" || admission.status === "recovery-pending") {
    // This phone started a recovery after asking to join, and the server
    // closed the request ("withdrawn"), or refused a new one while the
    // recovery is open ("recovery-pending"): the recovery is the way
    // in, not another request — no "Ask again", which would open the second
    // way in again. Two facts in the row, one screen: the phone's state is the
    // same.
    return (
      <AdmissionScreen title="Recovery in progress">
        <AdmissionBody>
          This phone started a recovery of your account, so its request to your other devices was
          withdrawn. Your account will be recovered here 24 hours after the recovery started, and
          your other devices can stop it.
        </AdmissionBody>
        <LeaveAccount exit={exit} />
      </AdmissionScreen>
    );
  }

  return (
    <AdmissionScreen
      title={admission.status === "expired" ? "Your request expired" : "No request is waiting"}
    >
      <AdmissionBody>
        To use your account here, one of your other devices needs to approve this phone.
      </AdmissionBody>
      {problem && <AdmissionBody tone="error">{problem}</AdmissionBody>}
      {askable && <AdmissionButton label="Ask again" onPress={() => void ask()} busy={asking} />}
      <AdmissionButton label="I don't have my other devices" kind="secondary" onPress={onRecover} />
      <LeaveAccount exit={exit} />
    </AdmissionScreen>
  );
}

/**
 * No device of the account can approve this phone. Whether a
 * recovery is a way in is the account's own chain's to say (its recovery key),
 * read as this device verifies it — asked once on the way in, and again
 * on "Try again" when the read failed.
 */
function NoApprover({ onRecover, exit }: { onRecover: () => void; exit: AdmissionExit }) {
  const [words, setWords] = useState<"checking" | "yes" | "no" | "failed">("checking");
  const [failure, setFailure] = useState<string | null>(null);
  const check = useCallback(() => {
    setWords("checking");
    accountHasRecoveryWords().then(
      has => setWords(has ? "yes" : "no"),
      (err: unknown) => {
        logger.warn("admission.no_approver_words_check_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
        setFailure(
          formatUserError(
            humanizeAdmissionError(
              err,
              joinNoApprover.code,
              "Couldn't check how this account can be recovered. Try again.",
            ),
          ),
        );
        setWords("failed");
      },
    );
  }, []);
  useEffect(check, [check]);

  if (words === "checking") {
    return (
      <AdmissionScreen title="No device can approve this phone">
        <AdmissionWorking label="Checking your account…" />
      </AdmissionScreen>
    );
  }
  if (words === "failed") {
    return (
      <AdmissionScreen title="No device can approve this phone">
        <AdmissionBody>{joinNoApprover.message}</AdmissionBody>
        <AdmissionBody tone="error">{failure}</AdmissionBody>
        <AdmissionButton label="Try again" onPress={check} />
        <LeaveAccount exit={exit} />
      </AdmissionScreen>
    );
  }
  if (words === "no") {
    return (
      <AdmissionScreen title="This account can't be opened here">
        <AdmissionBody>
          Every device of this account has been removed, and the account has no recovery words. It
          can&apos;t be opened on this phone.
        </AdmissionBody>
        <AdmissionBody>
          The wallet is still yours: its 12-word phrase opens it in any compatible wallet.
        </AdmissionBody>
        <LeaveAccount exit={exit} />
      </AdmissionScreen>
    );
  }
  return (
    <AdmissionScreen title="No device can approve this phone">
      <AdmissionBody>{formatUserError(joinNoApprover)}</AdmissionBody>
      <AdmissionBody>
        Every device of this account has been removed. You can recover it here with your 6 recovery
        words — nothing is left to wait for.
      </AdmissionBody>
      <AdmissionButton label="Recover with my recovery words" onPress={onRecover} />
      <LeaveAccount exit={exit} />
    </AdmissionScreen>
  );
}
