/**
 * A recovery of this account in progress, and wrong-words attempts — the
 * warning every device of the account shows.
 *
 * The 24 hours a recovery waits are the owner's only defence against someone
 * holding BOTH the seed and the recovery words: any device of the account
 * that sees this may cancel it. The cancel is signed by this device and asks
 * for step-up authentication first.
 */

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

import { getLocalFirstInfra, tryGetLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { authStore } from "@/state/stores/authStore";
import { logger } from "@/infrastructure/logger";
import { loadThisDeviceSigning } from "@/infrastructure/crypto/thisDeviceSigning";
import {
  unacknowledgedFailure,
  type AccountRecoveryStateRow,
} from "@/data/repositories/AccountRecoveryStateRepository";
import { dismissFailedUnlocks as dismissFailedUnlocksUseCase } from "@/core/use-cases/deviceAdmission/dismissFailedUnlocks";
import { accountRecoveryTopic } from "@/infrastructure/sync/applyHandlers/deviceAdmission";
import { cancelRecovery } from "@/core/use-cases/deviceAdmission/recovery";
import {
  ADMISSION_ANSWER_SETTLED,
  RECOVERY_CANCEL_OP,
  answerProgressOf,
  recoveryCancelKey,
  type AnswerProgress,
} from "@/core/use-cases/deviceAdmission/answerProgress";
import { requireStepUp } from "@/features/auth/stepUp/requireStepUp";
import { StepUpDeclinedError, changeOwnRoster } from "./useOwnDevices";
import { useInfraTick } from "./useInfraReactivity";

function readUserId(): string | null {
  return authStore.getState().userId ?? null;
}

export function useAccountRecoveryAlert(): {
  state: AccountRecoveryStateRow | null;
  /** A recovery is waiting and has not been cancelled or completed. */
  pending: boolean;
  /**
   * Failed unlock attempts no device of the account has acknowledged — null
   * when there is nothing to warn about; `count` null when the alert came
   * without one; `at` the server's time of the newest attempt.
   */
  failedUnlocks: { count: number | null; at: string | null } | null;
  /**
   * How far THIS device's cancel of the recovery shown got, read
   * from its outbox row: "cancelled" is said only once it has landed.
   */
  cancelProgress: AnswerProgress;
  /** Queue the cancel; resolves with its row. Queued is not cancelled. */
  cancel: () => Promise<{ outboxId: string }>;
  dismissFailedUnlocks: () => Promise<void>;
} {
  const infraTick = useInfraTick();
  const userId = useSyncExternalStore(authStore.subscribe, readUserId, readUserId);
  const [state, setState] = useState<AccountRecoveryStateRow | null>(null);
  const [cancelProgress, setCancelProgress] = useState<AnswerProgress>({ kind: "none" });

  useEffect(() => {
    const infra = tryGetLocalFirstInfra();
    if (!infra || !userId) {
      setState(null);
      setCancelProgress({ kind: "none" });
      return;
    }
    let live = true;
    const load = () => {
      void (async () => {
        const row = await infra.accountRecoveryStateRepo.find(userId);
        // The cancel of THIS recovery, by the key it was queued under: the
        // device it adds and the moment it completes.
        const cancelRow =
          row?.device_id && row.execute_after_ms != null
            ? await infra.outboxRepo.findByOpAndKey(
                RECOVERY_CANCEL_OP,
                recoveryCancelKey(userId, row.device_id, row.execute_after_ms),
              )
            : null;
        if (!live) return;
        setState(row);
        setCancelProgress(answerProgressOf(cancelRow));
      })().catch(err =>
        logger.warn("accountRecovery.read_failed", {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    };
    load();
    const off = infra.emitter.on(accountRecoveryTopic(userId), load);
    const offSettled = infra.emitter.on(ADMISSION_ANSWER_SETTLED, load);
    return () => {
      live = false;
      off();
      offSettled();
    };
  }, [infraTick, userId]);

  const cancel = useCallback(async () => {
    if (!(await requireStepUp({ reason: "Cancel the recovery of your account" }))) {
      throw new StepUpDeclinedError();
    }
    const signing = await loadThisDeviceSigning();
    const infra = getLocalFirstInfra();
    const { baseVersion, outboxId } = await cancelRecovery(
      { userId: signing.userId, cosigner: signing.cosigner, nowIso: new Date().toISOString() },
      { db: infra.db, rpc: infra.rpc, outbox: infra.outboxRepo },
    );
    // The row is queued: read it, so the alert says "Cancelling…" now.
    infra.emitter.emit(accountRecoveryTopic(signing.userId));
    // The cancel is the server's record. The recovery's link — R's and
    // I_acct's signatures over a roster that extends the head — stays one
    // every verifier accepts for as long as the head stays where it was, so a
    // hostile server could still serve it later. One link of ours
    // takes that version: the step-up above covers it, it grants nothing.
    const outcome = await changeOwnRoster({ kind: "supersede-recovery", baseVersion });
    logger.info("accountRecovery.cancel_superseded", { outcome: outcome.outcome.kind });
    return { outboxId };
  }, []);

  const dismissFailedUnlocks = useCallback(async () => {
    const infra = tryGetLocalFirstInfra();
    if (!infra || !userId) return;
    await dismissFailedUnlocksUseCase(
      { userId },
      {
        db: infra.db,
        accountRecoveryState: infra.accountRecoveryStateRepo,
        outbox: infra.outboxRepo,
      },
    );
  }, [userId]);

  return {
    state,
    pending: state?.status === "pending",
    failedUnlocks: unacknowledgedFailure(state),
    cancelProgress,
    cancel,
    dismissFailedUnlocks,
  };
}
