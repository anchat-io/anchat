/**
 * Keep this device, and its account, current — in a PRESENT session.
 *
 * WHAT IT DOES
 *
 * Re-reads and records our own chain (which also promotes a renewal of ours
 * that has landed, and measures the server's clock), then runs the `maintain`
 * intent: renew this device's credential once it is a third of the way
 * through its life, refresh the roster's expiry, prune lapsed companions, take
 * the primary role from a lapsed primary, or — the primary, with no other
 * device left valid — revive.
 *
 * WHY IT IS NOT IN THE BOOT PATH
 *
 * `ensureDeviceIdentity` runs on every launch, background ones included: a
 * push, a VoIP call, a silent wake. A renewal there would let a phone nobody
 * touches keep itself alive forever, and a forgotten phone — in a drawer, sold
 * without a wipe, stolen and not missed — is exactly what lapsing is for. So
 * this runs only when the caller has established that a person is here: the
 * app in the foreground, after App Lock (`OwnDeviceMaintenance`).
 */

import type { ProfileAtRemoval } from "@/data/crypto/v2/canonical";
import type { Tx } from "@/infrastructure/db";
import type { RpcClient } from "@/infrastructure/sync/types";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { ArchiveKeyRepository } from "@/data/repositories/ArchiveKeyRepository";
import type { OwnRosterRepository } from "@/data/repositories/OwnRosterRepository";
import type { OwnDeviceCredentialRepository } from "@/data/repositories/OwnDeviceCredentialRepository";
import type { DevicePrekeySecretRepository } from "@/data/repositories/DevicePrekeySecretRepository";
import type { RosterRevokedIdRepository } from "@/data/repositories/RosterRevokedIdRepository";
import type { RatchetSessionRepository } from "@/data/repositories/RatchetSessionRepository";
import type { GroupRekeyOwedRepository } from "@/data/repositories/GroupRekeyOwedRepository";
import type { AccountJoinRequestRepository } from "@/data/repositories/AccountJoinRequestRepository";
import type { ServerClock } from "@/infrastructure/time/ServerClock";
import type { LifetimePolicy } from "@/data/crypto/v2/rosterPolicy";
import type { OwnRosterVerdict } from "@/data/crypto/v2/ownRoster";
import { deriveAccountIdentity } from "@/data/crypto/v2/accountIdentity";
import { renewalSignerFromSeed } from "@/data/crypto/v2/selfAccountIdentity";
import { formatStrictTime, parseStrictTime } from "@/data/crypto/v2/strictTime";
import { ownRosterTopic } from "@/data/crypto/v2/ownRosterDiff";
import { reviewOwnRoster } from "./reviewOwnRoster";
import { loadOwnRosterSigning } from "./ownRosterSigning";
import { runRosterIntent, type RosterIntentOutcome } from "./runRosterIntent";
import type { DeliveryKeyStore } from "@/data/crypto/v2/secretStore";

export interface MaintainOwnDeviceInput {
  userId: string;
  deviceId: string;
  seed: Uint8Array;
  wrapKey: Uint8Array;
  nowIso: string;
  policy: LifetimePolicy;
}

export interface MaintainOwnDeviceDeps {
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  rpc: Pick<RpcClient, "invoke">;
  outbox: Pick<OutboxRepository, "enqueue" | "rosterOpInFlight">;
  ownRoster: OwnRosterRepository;
  ownCredential: Pick<OwnDeviceCredentialRepository, "find" | "adoptRenewal">;
  prekeySecrets: Pick<DevicePrekeySecretRepository, "findOne">;
  revokedIds: Pick<RosterRevokedIdRepository, "list" | "addAll" | "recordDepartures">;
  sessions: Pick<RatchetSessionRepository, "deleteForPeerExcept">;
  rekeyOwed: Pick<GroupRekeyOwedRepository, "owe">;
  joinRequests: Pick<AccountJoinRequestRepository, "setStatus">;
  clock: Pick<ServerClock, "observe" | "deviceNowMs" | "nowMs" | "issuedAtNotBefore">;
  /** The groups a pruned device's keys retire from. */
  conversations: { listActiveGroupIdsForUser: (userId: string) => Promise<string[]> };
  /** This device's delivery keys: a renewal rotates them. */
  deliveryKeys: DeliveryKeyStore;
  /** The profile as this device verifies it: what a link's removals commit to. */
  profileCommitment: () => Promise<ProfileAtRemoval>;
  /** The archive keys this device holds: what a runner of an approval owes the new device. */
  archiveKeys: Pick<ArchiveKeyRepository, "listHeld">;
}

export type MaintainOwnDeviceResult =
  /** Not a member right now (revoked, displaced, waiting…): nothing to maintain. */
  | { kind: "not-current"; roster: OwnRosterVerdict["kind"] }
  | {
      kind: "maintained";
      outcome: RosterIntentOutcome;
      /**
       * When this device's credential lapses — the one its verified head
       * lists, never a renewal still on its way: a renewal that loses its race
       * must not leave the warnings pointing past the real lapse.
       * A renewal that lands moves them (`OWN_CREDENTIAL_RENEWED`).
       */
      credentialExpiresAt: string;
    };

export async function maintainOwnDevice(
  input: MaintainOwnDeviceInput,
  deps: MaintainOwnDeviceDeps,
): Promise<MaintainOwnDeviceResult> {
  const accountPublicKey = deriveAccountIdentity(input.seed).publicKey;
  // Newest head first, and the clock with it: the link names the head's hash,
  // and is signed in the server time this read measured.
  const review = await reviewOwnRoster(
    { userId: input.userId, deviceId: input.deviceId, accountPublicKey, nowIso: input.nowIso },
    {
      ...deps,
      signRenewal: renewalSignerFromSeed(input.seed),
      activeGroupIds: () => deps.conversations.listActiveGroupIdsForUser(input.userId),
    },
  );
  if (review.verdict.kind !== "current")
    return { kind: "not-current", roster: review.verdict.kind };

  const { head, cosigner, accountIdentity } = await loadOwnRosterSigning(input, deps);
  const issuedAt = deps.clock.issuedAtNotBefore(
    head.roster.issuedAt,
    input.policy.signedTimeQuantumMs,
  );
  const outcome = await runRosterIntent(
    { kind: "maintain" },
    {
      userId: input.userId,
      head,
      cosigner,
      nowIso: input.nowIso,
      issuedAt,
      policy: input.policy,
      rosterExpiresAt: formatStrictTime(parseStrictTime(issuedAt) + input.policy.rosterLifetimeMs),
      groupsToRekey: await deps.conversations.listActiveGroupIdsForUser(input.userId),
    },
    { ...deps, accountIdentity },
  );

  if (outcome.kind === "lapsed") {
    // Final for this id: no valid device may keep listing it. Recorded
    // so the whole app stops and says so (`thisDeviceStop`), as for a removal.
    await deps.db.runInTransaction(async tx => {
      await deps.ownRoster.markSelfLapsed(input.userId, issuedAt, tx);
      tx.emit(ownRosterTopic(input.userId));
    });
  }

  return {
    kind: "maintained",
    outcome,
    credentialExpiresAt: cosigner.credential.expiresAt,
  };
}
