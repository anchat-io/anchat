/**
 * Approve a join request whose new device this phone has confirmed: on the
 * newest head this device can verify, version N+1 = N ∪ {D}, co-signed here and
 * queued (`approveJoinRequest`).
 *
 * What confirmed it is the caller's: the owner's pick of the code on the review
 * card (`useAnswerJoinRequest.pick`), or a device link's typed code that covered
 * exactly these keys (`approveLinkedJoin`). The step-up has been taken
 * before either. One body for both, so the approval is the same approval.
 */

import { removalsOf } from "@/core/use-cases/deviceIdentity/ownRosterChange";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { loadThisDeviceSigning } from "@/infrastructure/crypto/thisDeviceSigning";
import { deriveAccountIdentity } from "@/data/crypto/v2/accountIdentity";
import { LIFETIME_POLICY } from "@/config/credentialPolicy";
import { formatStrictTime, parseStrictTime } from "@/data/crypto/v2/strictTime";
import type { RosterEntry } from "@/data/crypto/v2/canonical";
import {
  approvalIssuedAt,
  approveJoinRequest,
} from "@/core/use-cases/deviceAdmission/answerJoinRequest";
import { loadOwnRosterSigning } from "@/core/use-cases/deviceIdentity/ownRosterSigning";
import { reviewOwnRoster } from "@/core/use-cases/deviceIdentity/reviewOwnRoster";
import { renewalSignerFromSeed } from "@/data/crypto/v2/selfAccountIdentity";

export async function approveConfirmedJoin(deviceId: string, entry: RosterEntry): Promise<void> {
  const signing = await loadThisDeviceSigning();
  const infra = getLocalFirstInfra();
  const nowIso = new Date().toISOString();
  // Built on the newest head this device can verify.
  await reviewOwnRoster(
    {
      userId: signing.userId,
      deviceId: signing.deviceId,
      accountPublicKey: deriveAccountIdentity(signing.seed).publicKey,
      nowIso,
    },
    {
      db: infra.db,
      ownRoster: infra.ownRosterRepo,
      rpc: infra.rpc,
      sessions: infra.ratchetSessionRepo,
      revokedIds: infra.rosterRevokedIdRepo,
      ownCredential: infra.ownDeviceCredentialRepo,
      clock: infra.serverClock,
      signRenewal: renewalSignerFromSeed(signing.seed),
      rekeyOwed: infra.groupRekeyOwedRepo,
      activeGroupIds: () => infra.conversationRepo.listActiveGroupIdsForUser(signing.userId),
    },
  );
  const { head, cosigner, accountIdentity } = await loadOwnRosterSigning(
    {
      userId: signing.userId,
      deviceId: signing.deviceId,
      seed: signing.seed,
      wrapKey: signing.wrapKey,
    },
    {
      prekeySecrets: infra.devicePrekeySecretRepo,
      ownCredential: infra.ownDeviceCredentialRepo,
      ownRoster: infra.ownRosterRepo,
      revokedIds: infra.rosterRevokedIdRepo,
    },
  );
  // Signed in server time, measured by the review just above.
  const issuedAt = approvalIssuedAt(
    infra.serverClock,
    head.roster.issuedAt,
    entry,
    LIFETIME_POLICY,
  );
  await approveJoinRequest(
    {
      userId: signing.userId,
      deviceId,
      entry,
      head,
      cosigner,
      nowIso,
      issuedAt,
      rosterExpiresAt: formatStrictTime(
        parseStrictTime(issuedAt) + LIFETIME_POLICY.rosterLifetimeMs,
      ),
      groupsToRekey: await infra.conversationRepo.listActiveGroupIdsForUser(signing.userId),
      // A companion this approval prunes commits to the profile as this device verifies it; nothing is read when it prunes nobody.
      profileAtRemoval:
        removalsOf(head, { issuedAt }, cosigner).size > 0
          ? await infra.profileRemovalCommitment()
          : null,
    },
    {
      db: infra.db,
      outbox: infra.outboxRepo,
      accountIdentity,
      ownRoster: infra.ownRosterRepo,
      joinRequests: infra.accountJoinRequestRepo,
      rekeyOwed: infra.groupRekeyOwedRepo,
      archiveKeys: infra.archiveKeyRepo,
    },
  );
}
