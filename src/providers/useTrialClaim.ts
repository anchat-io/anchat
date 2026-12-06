/**
 * useTrialClaim — claims the namespace's trial once per account per
 * session, when this device serves the account (`useDeviceServing`): the
 * server gives it only to an attested session of an account that never had a
 * subscription, and says what it gave. A grant is QUEUED as a welcome, with what
 * the server offered, and shown once the user is on the chat list
 * (`TrialWelcomeHost`): the claim can land over the onboarding, which
 * is no place for it. Everything else is logged by name.
 *
 * Where the namespace gives one trial per device, the claim names this phone
 * and a phone that was given a trial already is told once per account
 * (`trialDeviceUsed`, the same sheet); the server answers it again every
 * session, and the app says nothing more once it was seen.
 *
 * A claim the network lost (the socket closed under it, the gateway answered
 * 503) is asked again once the connection is back, up to TRANSIENT_RETRIES
 * times: the claim is idempotent on the server (one record per account), and
 * waiting for the next session left a phone that logged in during a gateway
 * hiccup without its trial for the whole session.
 */

import { useEffect, useRef } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { claimTrial } from "@/core/use-cases/subscription/claimTrial";
import { attestForCall } from "@/infrastructure/auth/deviceAttestation";
import { trialDeviceMark } from "@/infrastructure/auth/trialDeviceMark";
import {
  queueTrialWelcome,
  tellDeviceUsedOnce,
} from "@/features/subscription/trialWelcome/pendingWelcome";
import { authStore } from "@/state/stores/authStore";
import { logger } from "@/infrastructure/logger";
import { RpcError } from "@/infrastructure/sync/types";

/** Attest this session for the claim: true once the socket has the attested token. */
async function attestForClaim(): Promise<boolean> {
  const address = authStore.getState().walletAddress;
  if (!address) throw new Error("trial claim: no wallet in session");
  return attestForCall(address);
}

/** How many times one session asks again after the network lost a claim. */
const TRANSIENT_RETRIES = 3;
/** How long after the connection is back before asking again. */
const RETRY_DELAY_MS = 5_000;

export function useTrialClaim({
  userId,
  ready,
}: {
  userId: string | undefined;
  ready: boolean;
}): void {
  const ranForRef = useRef<string | null>(null);

  useEffect(() => {
    if (!userId || !ready || ranForRef.current === userId) return;
    // The welcome is kept per root id (erased with the account); resolved once,
    // here, so a switch of account mid-claim cannot write to another's keys.
    const rootId = authStore.getState().rootId;
    if (!rootId) {
      logger.error("trial.claim_no_root_id", new Error("trial claim: no root id in session"));
      return;
    }
    ranForRef.current = userId;
    let disposed = false;
    let settled = false;
    let retries = 0;
    let offState: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const retryWhenConnected = () => {
      const rpc = getLocalFirstInfra().rpc;
      const fire = () => {
        offState?.();
        offState = null;
        timer = setTimeout(() => {
          timer = null;
          if (!disposed) void attempt();
        }, RETRY_DELAY_MS);
      };
      if (rpc.getConnectionState() === "connected") {
        fire();
        return;
      }
      offState = rpc.onStateChange(state => {
        if (state === "connected") fire();
      });
    };

    const attempt = async () => {
      try {
        const infra = getLocalFirstInfra();
        const result = await claimTrial(
          { userId },
          { db: infra.db, rpc: infra.rpc, attest: attestForClaim, deviceMark: trialDeviceMark },
        );
        settled = true;
        logger.info("trial.claim", {
          outcome: result.outcome,
          retries,
          ...(result.outcome === "not_admitted"
            ? { verdict: result.verdict, reason: result.reason }
            : {}),
        });
        // The server has answered by now: a welcome that cannot be queued is
        // its own failure, never the claim's (which would be asked again).
        try {
          if (result.outcome === "granted") {
            await queueTrialWelcome(
              rootId,
              { tier: result.tier === "VIP" ? "VIP" : "PREMIUM", days: result.days },
              AsyncStorage,
            );
          }
          if (result.outcome === "device_used" && !disposed) {
            await tellDeviceUsedOnce(rootId, { storage: AsyncStorage });
          }
        } catch (err) {
          logger.error("trial.welcome_queue_failed", err, { outcome: result.outcome });
        }
      } catch (err) {
        const code = err instanceof RpcError ? err.code : null;
        const error = err instanceof Error ? err.message : String(err);
        if (err instanceof RpcError && err.retryable && retries < TRANSIENT_RETRIES && !disposed) {
          retries += 1;
          logger.warn("trial.claim_retry", { code, retry: retries, error });
          retryWhenConnected();
          return;
        }
        // Asked again on the next session: a claim the server never answered
        // gives nothing and takes nothing. The network or the server failing
        // is a warning; a namespace with no offer (the operator's to fix) and
        // anything that is not the server's answer (a bug here) are errors.
        settled = true;
        ranForRef.current = null;
        if (code !== null && code !== "NAMESPACE_MISCONFIGURED") {
          logger.warn("trial.claim_failed", { code, retries, error });
        } else {
          logger.error("trial.claim_failed", err, { code });
        }
      }
    };

    void attempt();
    return () => {
      disposed = true;
      offState?.();
      if (timer) clearTimeout(timer);
      // A claim still waiting to be asked again is asked by the next run.
      if (!settled) ranForRef.current = null;
    };
  }, [userId, ready]);
}
