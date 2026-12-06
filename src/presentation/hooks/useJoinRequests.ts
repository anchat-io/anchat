/**
 * Requests from new devices to join this account, and answering them — on any device of the account.
 *
 * The list renders from the local table the account topic feeds, and is
 * reconciled against the server whenever it is looked at: a missed event must
 * not be able to hide a request, because every request is an alert.
 *
 * Answering is a short conversation with the new phone:
 *   `begin`  → this device sends its nonce, then waits for the new phone to
 *              reveal; every relayed field is checked HERE before any code is
 *              shown, and the real code is hidden among two decoys.
 *   `pick`   → the owner picks the code on the phone in their hand. Right:
 *              approve (a roster link co-signed by this device). Wrong: deny.
 *   `deny`   → refuse outright.
 * Approving and denying ask for step-up authentication first.
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { getLocalFirstInfra, tryGetLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { authStore } from "@/state/stores/authStore";
import { logger } from "@/infrastructure/logger";
import { loadThisDeviceSigning } from "@/infrastructure/crypto/thisDeviceSigning";
import { readDeviceInstallId } from "@/data/crypto/v2/deviceInstallId";
import { deriveAccountIdentity } from "@/data/crypto/v2/accountIdentity";
import { LIFETIME_POLICY } from "@/config/credentialPolicy";
import type { RosterEntry } from "@/data/crypto/v2/canonical";
import type { AccountJoinRequestRow } from "@/data/repositories/AccountJoinRequestRepository";
import {
  challengeJoinRequest,
  denyJoinRequest,
  JoinRequestGoneError,
  JoinRequestRefusedError,
  joinRequestsTopic,
  prepareJoinConfirmation,
  reconcileJoinRequests,
  type JoinConfirmationRefusal,
} from "@/core/use-cases/deviceAdmission/answerJoinRequest";
import { requireStepUp } from "@/features/auth/stepUp/requireStepUp";
import { StepUpDeclinedError } from "./useOwnDevices";
import { useInfraTick } from "./useInfraReactivity";
import {
  ADMISSION_ANSWER_SETTLED,
  DEVICE_DENY_OP,
  answerProgressOf,
  denyKey,
  type AnswerProgress,
} from "@/core/use-cases/deviceAdmission/answerProgress";
import { approveConfirmedJoin } from "@/features/deviceAdmission/approveConfirmedJoin";

const REVEAL_POLL_MS = 2_000;

function readUserId(): string | null {
  return authStore.getState().userId ?? null;
}

/**
 * Pending, unexpired requests OTHER devices sent to join this account, newest
 * first. This device's own request is never in it. `serving` is
 * `useDeviceServing`: a device that does not act for its account has nothing
 * to answer, and reads nothing.
 */
export function useJoinRequests(serving: boolean): {
  requests: AccountJoinRequestRow[];
  reconcile: () => Promise<void>;
} {
  const infraTick = useInfraTick();
  const userId = useSyncExternalStore(authStore.subscribe, readUserId, readUserId);
  const [requests, setRequests] = useState<AccountJoinRequestRow[]>([]);

  const reconcile = useCallback(async () => {
    const infra = tryGetLocalFirstInfra();
    if (!infra || !userId) return;
    await reconcileJoinRequests(
      { userId, nowIso: new Date().toISOString() },
      {
        db: infra.db,
        rpc: infra.rpc,
        joinRequests: infra.accountJoinRequestRepo,
        outbox: infra.outboxRepo,
      },
    );
  }, [userId]);

  useEffect(() => {
    const infra = tryGetLocalFirstInfra();
    if (!infra || !userId || !serving) {
      setRequests([]);
      return;
    }
    let live = true;
    let expiryTimer: ReturnType<typeof setTimeout> | null = null;
    const load = () => {
      void (async () => {
        const deviceId = await readDeviceInstallId(infra.devicePrekeySecretRepo);
        // A device that serves its account has provisioned its identity; one
        // without it cannot tell its own request from another's, and must not
        // be shown a list as though it could.
        if (!deviceId) {
          throw new Error("a serving device has no identity to tell its own request by");
        }
        return infra.accountJoinRequestRepo.listPendingFromOtherDevices(
          userId,
          deviceId,
          Date.now(),
        );
      })()
        .then(rows => {
          if (!live) return;
          setRequests(rows);
          // A request leaves the list when its window closes, even with no
          // event to say so.
          if (expiryTimer) clearTimeout(expiryTimer);
          const next = Math.min(...rows.map(r => r.expires_at_ms));
          if (Number.isFinite(next)) {
            expiryTimer = setTimeout(load, Math.max(0, next - Date.now()) + 50);
          }
        })
        .catch(err =>
          logger.warn("joinRequests.read_failed", {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
    };
    load();
    const off = infra.emitter.on(joinRequestsTopic(userId), load);
    return () => {
      live = false;
      off();
      if (expiryTimer) clearTimeout(expiryTimer);
    };
  }, [infraTick, userId, serving]);

  return { requests, reconcile };
}

/**
 * The status this device holds for one request, followed live. The review card
 * keeps a request on screen after it leaves the pending list (its outcome still
 * has to be said), so it needs the row's own answer too: a request the new phone
 * withdrew by starting a recovery left the list while the card stayed
 * open, and Deny was the only way off it. Null until read,
 * and while no row exists.
 */
export function useJoinRequestStatus(deviceId: string): AccountJoinRequestRow["status"] | null {
  const infraTick = useInfraTick();
  const userId = useSyncExternalStore(authStore.subscribe, readUserId, readUserId);
  const [status, setStatus] = useState<AccountJoinRequestRow["status"] | null>(null);

  useEffect(() => {
    const infra = tryGetLocalFirstInfra();
    if (!infra || !userId) {
      setStatus(null);
      return;
    }
    let live = true;
    const load = () => {
      infra.accountJoinRequestRepo
        .find(userId, deviceId)
        .then(row => {
          if (live) setStatus(row?.status ?? null);
        })
        .catch(err =>
          logger.warn("joinRequests.status_read_failed", {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
    };
    load();
    const off = infra.emitter.on(joinRequestsTopic(userId), load);
    return () => {
      live = false;
      off();
    };
  }, [infraTick, userId, deviceId]);

  return status;
}

/**
 * How far THIS device's deny of one request got, read from its
 * outbox row: "sending" until it lands, "landed" the only state that says
 * denied, "refused" when the server would not take it (the request is put back
 * and the failure handler says why).
 */
export function useDenyProgress(deviceId: string): AnswerProgress {
  const infraTick = useInfraTick();
  const userId = useSyncExternalStore(authStore.subscribe, readUserId, readUserId);
  const [progress, setProgress] = useState<AnswerProgress>({ kind: "none" });

  useEffect(() => {
    const infra = tryGetLocalFirstInfra();
    if (!infra || !userId) {
      setProgress({ kind: "none" });
      return;
    }
    let live = true;
    const load = () => {
      infra.outboxRepo
        .findByOpAndKey(DEVICE_DENY_OP, denyKey(userId, deviceId))
        .then(row => {
          if (live) setProgress(answerProgressOf(row));
        })
        .catch(err =>
          logger.warn("joinRequests.deny_progress_read_failed", {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
    };
    load();
    const off = infra.emitter.on(joinRequestsTopic(userId), load);
    const offSettled = infra.emitter.on(ADMISSION_ANSWER_SETTLED, load);
    return () => {
      live = false;
      off();
      offSettled();
    };
  }, [infraTick, userId, deviceId]);

  return progress;
}

type AnswerState =
  | { kind: "idle" }
  | { kind: "challenging" }
  /** Waiting for the new phone to reveal its nonce. */
  | { kind: "waiting-reveal" }
  | { kind: "choose"; choices: string[] }
  | { kind: "approved" }
  /**
   * A deny was queued (by Deny, or by a wrong pick). Not "denied": what it came
   * to is the row's to say (`useDenyProgress`).
   */
  | { kind: "deny-queued"; outboxId: string }
  /** Another device of this account is answering this request. */
  | { kind: "taken" }
  | { kind: "refused"; reason: JoinConfirmationRefusal }
  | { kind: "error"; message: string };

/** Answer ONE request. Mount it on the screen that shows that request. */
export function useAnswerJoinRequest(deviceId: string): {
  state: AnswerState;
  begin: () => Promise<void>;
  pick: (code: string) => Promise<void>;
  deny: () => Promise<void>;
  reset: () => void;
} {
  const [state, setState] = useState<AnswerState>({ kind: "idle" });
  // The real code and the credential hash, never in render state.
  const confirmRef = useRef<{ code: string; entry: RosterEntry } | null>(null);
  const liveRef = useRef(true);
  // Bumped by every answer and every new `begin`: a reveal poll belongs to the
  // attempt that started it, and stops the moment the request is answered.
  const attemptRef = useRef(0);
  useEffect(
    () => () => {
      liveRef.current = false;
    },
    [],
  );

  const begin = useCallback(async () => {
    const attempt = ++attemptRef.current;
    const current = () => liveRef.current && attemptRef.current === attempt;
    setState({ kind: "challenging" });
    try {
      const signing = await loadThisDeviceSigning();
      const infra = getLocalFirstInfra();
      const accountPublicKey = deriveAccountIdentity(signing.seed).publicKey;
      await challengeJoinRequest(
        {
          userId: signing.userId,
          deviceId,
          cosigner: signing.cosigner,
          accountPublicKey,
          nowIso: new Date().toISOString(),
        },
        { db: infra.db, rpc: infra.rpc, joinRequests: infra.accountJoinRequestRepo },
      );
      setState({ kind: "waiting-reveal" });
      // The new phone reveals once it sees the challenge; poll until it has.
      for (;;) {
        if (!current()) return;
        const result = await prepareJoinConfirmation(
          {
            userId: signing.userId,
            deviceId,
            accountPublicKey,
            clock: {
              nowMs: infra.serverClock.nowMs(),
              quantumMs: LIFETIME_POLICY.signedTimeQuantumMs,
            },
          },
          { rpc: infra.rpc, joinRequests: infra.accountJoinRequestRepo },
        );
        if (!current()) return;
        if (result.kind === "ready") {
          confirmRef.current = { code: result.code, entry: result.entry };
          setState({ kind: "choose", choices: result.choices });
          return;
        }
        if (result.kind === "refused") {
          // Said by name in the log: the screen says "could not be verified"
          // for every reason, and a credential dated ahead (possibly this
          // phone's own clock) is not a server swapping the request.
          logger.warn("joinRequests.refused", { deviceId, reason: result.reason });
          setState({ kind: "refused", reason: result.reason });
          return;
        }
        await new Promise(resolve => setTimeout(resolve, REVEAL_POLL_MS));
      }
    } catch (err) {
      if (err instanceof Error && err.name === "JoinRequestTakenError") {
        setState({ kind: "taken" });
        return;
      }
      if (err instanceof JoinRequestRefusedError) {
        logger.warn("joinRequests.refused", { deviceId, reason: err.reason });
        setState({ kind: "refused", reason: err.reason });
        return;
      }
      if (err instanceof JoinRequestGoneError) {
        setState({ kind: "refused", reason: "not-pending" });
        return;
      }
      logger.warn("joinRequests.begin_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      setState({ kind: "error", message: err instanceof Error ? err.message : String(err) });
    }
  }, [deviceId]);

  const denyNow = useCallback(async () => {
    attemptRef.current++;
    const signing = await loadThisDeviceSigning();
    const infra = getLocalFirstInfra();
    const { outboxId } = await denyJoinRequest(
      {
        userId: signing.userId,
        deviceId,
        cosigner: signing.cosigner,
        nowIso: new Date().toISOString(),
      },
      { db: infra.db, outbox: infra.outboxRepo, joinRequests: infra.accountJoinRequestRepo },
    );
    setState({ kind: "deny-queued", outboxId });
  }, [deviceId]);

  const deny = useCallback(async () => {
    if (!(await requireStepUp({ reason: "Deny a new device" }))) throw new StepUpDeclinedError();
    await denyNow();
  }, [denyNow]);

  const pick = useCallback(
    async (code: string) => {
      const confirm = confirmRef.current;
      if (!confirm) throw new Error("no code to compare against");
      if (!(await requireStepUp({ reason: "Approve a new device" }))) {
        throw new StepUpDeclinedError();
      }
      if (code !== confirm.code) {
        // The phone in the owner's hand does not show this code: whatever is
        // asking is not that phone. Refused, not retried.
        await denyNow();
        return;
      }
      // The approval itself, shared with a device link's: one body.
      await approveConfirmedJoin(deviceId, confirm.entry);
      attemptRef.current++;
      confirmRef.current = null;
      setState({ kind: "approved" });
    },
    [deviceId, denyNow],
  );

  /** Back to the start, for the card to answer the same request again (a refused deny). */
  const reset = useCallback(() => {
    attemptRef.current++;
    confirmRef.current = null;
    setState({ kind: "idle" });
  }, []);

  return { state, begin, pick, deny, reset };
}
