/**
 * Claim the namespace's trial for an account that never had
 * a subscription.
 *
 * The server decides everything: whether a trial is offered, of which tier and
 * for how long (`trial_offer`), and that it goes only to a session whose
 * attestation the gateway admits now as the genuine app. This
 * asks once; a session the gateway says owes an attestation is attested
 * (`attest`) and asked once more. One whose attestation the policy does not
 * admit (another signing key, a build below the minimum) is told so: attesting
 * again on this build, on this device, answers the same. The row the server writes reaches
 * this device as `subscription.created`, like a payment — nothing is written
 * here.
 *
 * Where the offer is one per device (production), the claim names this phone
 * (`deviceMark`, trialDeviceMark.ts) and the server refuses, by name, a phone
 * that was given a trial already: `device_used`. A namespace that is not
 * limited per device ignores the mark.
 */

import { RpcError, type RpcClient } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";

interface ClaimTrialDeps {
  db: { get: <T>(sql: string, args?: readonly string[]) => Promise<T | null> };
  rpc: Pick<RpcClient, "invoke">;
  /** Attest this session: true once the socket has the attested token, false when none was made. */
  attest: () => Promise<boolean>;
  /** This phone's mark (trialDeviceMark.ts); throws when the phone cannot say which it is. */
  deviceMark: () => Promise<string>;
}

type TrialClaim =
  /** Granted now: the offer the server held. */
  | { outcome: "granted"; tier: string; days: number }
  /** The account already has, or had, a subscription — this trial included. */
  | { outcome: "held" }
  /** The server offers none to this account now (switched off, or not offered). */
  | { outcome: "not_offered"; code: "TRIAL_OFF" | "TRIAL_NOT_OFFERED" }
  /** This phone was given a trial already, for this or another account: another phone may claim. */
  | { outcome: "device_used" }
  /** No attestation could be made (unavailable, throttled, a platform that cannot): no trial. */
  | { outcome: "not_attested" }
  /** The namespace's policy does not admit this device's attestation: the gateway's verdict and its reason. */
  | { outcome: "not_admitted"; verdict: string; reason: string };

interface ClaimAnswer {
  subscription: { tier: string };
  days?: number;
  deduped?: boolean;
}

const TIMEOUT_MS = 15_000;

export async function claimTrial(
  input: { userId: string },
  deps: ClaimTrialDeps,
): Promise<TrialClaim> {
  // Any subscription this device knows of: the server would answer the same.
  const had = await deps.db.get<{ n: number }>(
    `SELECT 1 AS n FROM subscriptions WHERE user_id = ? LIMIT 1`,
    [input.userId],
  );
  if (had) return { outcome: "held" };

  const deviceMark = await deps.deviceMark();
  for (let asked = 0; ; asked++) {
    try {
      const out = await deps.rpc.invoke<{ device_mark: string }, ClaimAnswer>(
        "subscription.trial-claim",
        { device_mark: deviceMark },
        { timeoutMs: TIMEOUT_MS },
      );
      if (out.deduped) return { outcome: "held" };
      if (typeof out.days !== "number" || typeof out.subscription?.tier !== "string") {
        throw new Error("the trial claim answered a grant without its tier or days");
      }
      return { outcome: "granted", tier: out.subscription.tier, days: out.days };
    } catch (err) {
      if (!(err instanceof RpcError)) throw err;
      if (err.code === "TRIAL_OFF" || err.code === "TRIAL_NOT_OFFERED") {
        return { outcome: "not_offered", code: err.code };
      }
      if (err.code === "TRIAL_DEVICE_USED") return { outcome: "device_used" };
      if (err.code === "TRIAL_NOT_ADMITTED") {
        const verdict = err.details?.verdict;
        const reason = err.details?.reason;
        if (typeof verdict !== "string" || typeof reason !== "string") {
          throw new Error("the trial claim refused the attestation without its verdict and reason");
        }
        return { outcome: "not_admitted", verdict, reason };
      }
      if (err.code === "TRIAL_NEEDS_ATTESTATION" && asked === 0) {
        logger.info("trial.claim_attesting", {});
        if (!(await deps.attest())) return { outcome: "not_attested" };
        continue;
      }
      if (err.code === "TRIAL_NEEDS_ATTESTATION") {
        // Attested, the token handed to the socket, and still not attested
        // when it reached the function: the socket's refresh did not carry it.
        // A bug, not an outcome.
        throw new Error(
          "the trial claim was refused attestation after the socket took an attested token",
        );
      }
      throw err;
    }
  }
}
