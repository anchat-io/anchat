/**
 * A roster change of ours that lost the race to another link:
 * re-read the chain, then re-decide the same intent against the new head.
 *
 * Only a CONFLICT is a lost race. Every other refusal is a real refusal and
 * stays failed, visible, like any other write the server would not take.
 */

import type { AccountIdentityKeyPair } from "@/data/crypto/v2/accountIdentity";
import type { RosterIntent } from "./ownRosterChange";
import {
  runRosterIntent,
  type RosterIntentDeps,
  type RosterIntentOutcome,
} from "./runRosterIntent";
import { loadOwnRosterSigning } from "./ownRosterSigning";
import { renewalSignerFromIdentity } from "@/data/crypto/v2/selfAccountIdentity";
import { reviewOwnRoster, type ReviewOwnRosterDeps } from "./reviewOwnRoster";
import type { DevicePrekeySecretRepository } from "@/data/repositories/DevicePrekeySecretRepository";
import type { OwnDeviceCredentialRepository } from "@/data/repositories/OwnDeviceCredentialRepository";
import { notBeforeListing, type LifetimePolicy } from "@/data/crypto/v2/rosterPolicy";
import { formatStrictTime, parseStrictTime } from "@/data/crypto/v2/strictTime";

/**
 * The refusals that mean "another link got there first" — the only
 * ones a rebuild answers. A refused REQUEST (expired, answered elsewhere, not
 * pending) is not a race: rebuilding it would be refused the same way,
 * forever, each time as a new link under a new key.
 */
const CHAIN_RACE_REASONS = new Set([
  "roster_version_taken",
  "version-gap",
  "prev-hash-mismatch",
  "rolled-back",
  "equivocation",
  // A removal that committed to a profile version the server's head has left: the
  // rebuild reads the head again.
  "roster_profile_version_stale",
]);

export function isLostRosterRace(code: string, reason: string | null): boolean {
  return code === "CONFLICT" && reason !== null && CHAIN_RACE_REASONS.has(reason);
}

interface LostRosterChange {
  /** The version the lost link was built as. */
  rosterVersion: number;
  intent: RosterIntent;
}

/** Read what a failed roster op carried. Throws on a row that is not one of ours. */
export function lostRosterChangeFrom(payloadJson: string): LostRosterChange {
  const p = JSON.parse(payloadJson) as { roster_version?: unknown; intent?: unknown };
  if (typeof p.roster_version !== "number" || !p.intent || typeof p.intent !== "object") {
    throw new Error("rebuildLostRosterChange: the failed row carries no roster version or intent");
  }
  return { rosterVersion: p.roster_version, intent: p.intent as RosterIntent };
}

export async function rebuildLostRosterChange(
  input: {
    userId: string;
    deviceId: string;
    /** `I_acct`, opened under the history key for this rebuild (`accountIdentityStore.ts`); a locked rebuild waits for the unlock. */
    accountIdentity: AccountIdentityKeyPair;
    wrapKey: Uint8Array;
    lost: LostRosterChange;
    nowIso: string;
    /**
     * When a rebuilt link is signed: server time, read AFTER the review below
     * measured it, and never before the head it extends (`issuedAtNotBefore`).
     */
    issuedAt: (headIssuedAt: string) => string;
    policy: LifetimePolicy;
    groupsToRekey: readonly string[];
  },
  deps: Omit<RosterIntentDeps, "accountIdentity"> &
    Omit<ReviewOwnRosterDeps, "signRenewal"> & {
      prekeySecrets: Pick<DevicePrekeySecretRepository, "findOne">;
      ownCredential: Pick<OwnDeviceCredentialRepository, "find">;
    },
): Promise<RosterIntentOutcome> {
  // A genesis that lost has nothing to rebuild: another device's genesis won,
  // and this device joins that account at its next pass (`ensureDeviceIdentity`).
  if (input.lost.intent.kind === "genesis") return { kind: "already-true" };
  // Nor does maintenance. It is built only in a present session,
  // and a rebuild runs whenever the outbox learns of the loss — a background
  // launch included. The next present session decides afresh from the head;
  // the review there adopts our renewal if the "lost" link in fact landed.
  if (input.lost.intent.kind === "maintain") return { kind: "already-true" };
  const accountPublicKey = input.accountIdentity.publicKey;
  // The link that beat ours has to be verified and recorded before anything
  // is built on it — the head is only ever what this device accepted.
  const review = await reviewOwnRoster(
    {
      userId: input.userId,
      deviceId: input.deviceId,
      accountPublicKey,
      nowIso: input.nowIso,
    },
    { ...deps, signRenewal: renewalSignerFromIdentity(input.accountIdentity) },
  );
  if (review.verdict.kind !== "current") {
    throw new Error(
      `rebuildLostRosterChange: this device is ${review.verdict.kind} in its own roster; nothing to rebuild`,
    );
  }
  const { head, cosigner, accountIdentity } = await loadOwnRosterSigning(input, deps);
  const intent = input.lost.intent;
  const issuedAt = input.issuedAt(rebuildNotBefore(intent, head.roster.issuedAt));
  return runRosterIntent(
    intent,
    {
      userId: input.userId,
      head,
      cosigner,
      nowIso: input.nowIso,
      issuedAt,
      policy: input.policy,
      rosterExpiresAt: formatStrictTime(parseStrictTime(issuedAt) + input.policy.rosterLifetimeMs),
      groupsToRekey: input.groupsToRekey,
      lostAtVersion: input.lost.rosterVersion,
    },
    { ...deps, accountIdentity },
  );
}

/**
 * The earliest a rebuilt link may be dated: its head's `issued_at` — and, for
 * an approval, which lists a credential minted on another phone, the floor its
 * first build kept (`notBeforeListing`).
 */
export function rebuildNotBefore(intent: RosterIntent, headIssuedAt: string): string {
  return intent.kind === "approve"
    ? notBeforeListing(headIssuedAt, intent.credExpiresAt)
    : headIssuedAt;
}
