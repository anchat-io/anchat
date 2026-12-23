/**
 * Judges the device that started a handshake with us.
 *
 * The credential the initiator carried is checked by `verifyDeviceCredential`
 * — the same function an initiator runs on a fetched bundle, so both ends of a
 * handshake hold the other to one standard — against what THIS device holds
 * for the account: the peer's pinned key and verified roster, or for our own
 * other devices the seed-derived key and our own verified roster.
 *
 * Two refusals earn one refresh and a second look (`SenderTrustRefresher`):
 * the roster does not list the device yet (or nothing is held for the account
 * at all) — what a genuine new phone looks like from a stale cache — and the
 * roster lists the device as lapsed, which a renewal our copy predates looks
 * exactly like. Every other refusal — a bad signature, other keys
 * under the device's id, a revoked device — is a verdict, and no refresh
 * changes it. A device's credential from before or after a renewal is the
 * same device: matched by its keys, never refused for its window.
 */

import type { ReadVia } from "@/infrastructure/db";
import type { DepositStanding } from "@/data/repositories/depositStanding";
import type { SignedDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import { verifyDeviceCredential } from "@/data/crypto/v2/prekeyBundle";
import { entryValidAt } from "@/data/crypto/v2/roster";
import type { ServerTime } from "@/infrastructure/time/ServerClock";
import {
  localMemberTrust,
  type LocalMemberTrustDeps,
} from "@/core/use-cases/deviceIdentity/memberTrust";
import type { InitiatorVerdict } from "@/core/use-cases/messages/decryptDirectMessage";
import type { SenderTrustRefresher } from "@/infrastructure/sync/SenderTrustRefresher";
import type { RosterRevokedIdRepository } from "@/data/repositories/RosterRevokedIdRepository";

/**
 * What both judges need: the trust this device holds, the refresher, server time, and the set of
 * every device id an accepted roster link ever revoked (`roster_revoked_ids`, migration 0079).
 */
type JudgeDeps = LocalMemberTrustDeps & {
  senderTrust: SenderTrustRefresher;
  serverTime: Pick<ServerTime, "nowMs">;
  revokedIds: Pick<RosterRevokedIdRepository, "revokedRecord">;
};

/**
 * The two facts a device missing from the held roster's lists can be, kept apart (Pixel,
 * A removed device's deposits were refused `initiator-unverified`):
 *
 *  - REVOKED: an accepted link revoked it once. The held roster may no longer say so — "clear
 *    from Removed" drops the entry, and the id is remembered only in the cumulative set — but
 *    a revoked id never stands again: refused `device-revoked`, final.
 *  - NOT JUDGEABLE: no roster of the account is held here at all ("no verified roster for the account"), or the
 *    held one does not list the device (`not-in-roster vN`). One refresh, then a verdict.
 *
 * MUTATION: the cumulative set not asked — a revoked device reads as "unverified".
 */
async function revokedEver(
  deps: JudgeDeps,
  userId: string,
  deviceId: string,
  via: ReadVia,
): Promise<InitiatorVerdict | null> {
  return (await deps.revokedIds.revokedRecord(userId, deviceId, via)) !== null
    ? { ok: false, verdict: "refused", reason: DEVICE_REVOKED }
    : null;
}

/** The reason `verifyDeviceCredential` gives a revoked device (decryptDirectMessage's `DEVICE_REVOKED`). */
const DEVICE_REVOKED = "device-revoked";
/** No roster of the account is held on this device: nothing to judge the device by yet. */
const NO_ROSTER_HELD = "no verified roster for the account";

export function makeInitiatorAuthenticator(
  deps: JudgeDeps,
): (credential: SignedDeviceCredential, via: ReadVia) => Promise<InitiatorVerdict> {
  return async (credential, via) => {
    const trust = await localMemberTrust(credential.userId, deps, via);
    if (!trust) {
      // No roster to verify the credential by, but a revoked id is refused whatever it carries.
      const revoked = await revokedEver(deps, credential.userId, credential.deviceId, via);
      if (revoked) return revoked;
      return deps.senderTrust.unknown(credential.userId, "*", NO_ROSTER_HELD);
    }
    const verdict = verifyDeviceCredential(
      credential,
      trust.accountPublicKey,
      trust.roster,
      deps.serverTime.nowMs(),
    );
    if (verdict.ok) return { ok: true };
    if (verdict.reason === "device-not-in-roster") {
      const revoked = await revokedEver(deps, credential.userId, credential.deviceId, via);
      if (revoked) return revoked;
      return deps.senderTrust.unknown(
        credential.userId,
        credential.deviceId,
        `not in roster v${trust.roster.rosterVersion}`,
      );
    }
    if (verdict.reason === "credential-expired") {
      return lapsedVerdict(deps, trust.roster, credential.userId, credential.deviceId);
    }
    return { ok: false, verdict: "refused", reason: verdict.reason };
  };
}

/**
 * Is the device an established session belongs to still one its account lists?
 * The same three answers as for a first message: not
 * judgeable yet, still unlisted after a refresh, or revoked.
 *
 * A session outliving its device's removal is not hypothetical: a send that
 * loaded the session before the roster moved writes it back after. So standing
 * is checked where it is used — on every message a session opens — rather than
 * trusted to the deletion that ran when the roster changed.
 */
export function makeSendingDeviceJudge(
  deps: JudgeDeps,
): (
  userId: string,
  deviceId: string,
  via: ReadVia,
  standing?: DepositStanding,
) => Promise<InitiatorVerdict> {
  return async (userId, deviceId, via, standing) => {
    // In a deposit's transaction, the roster row the rest of its open reads (`DepositStanding`).
    const trust = await localMemberTrust(userId, deps, via, standing);
    if (!trust) {
      const revoked = await revokedEver(deps, userId, deviceId, via);
      if (revoked) return revoked;
      return deps.senderTrust.unknown(userId, "*", NO_ROSTER_HELD);
    }
    if (trust.roster.revoked.some(r => r.deviceId === deviceId)) {
      return { ok: false, verdict: "refused", reason: DEVICE_REVOKED };
    }
    const entry = trust.roster.devices.find(d => d.deviceId === deviceId);
    if (!entry) {
      const revoked = await revokedEver(deps, userId, deviceId, via);
      if (revoked) return revoked;
      return deps.senderTrust.unknown(
        userId,
        deviceId,
        `not in roster v${trust.roster.rosterVersion}`,
      );
    }
    // A lapsed device has no authority: an established session
    // with it opens nothing new from it, as a first message from it would be
    // refused. Judged by server time.
    if (!entryValidAt(entry, deps.serverTime.nowMs())) {
      return lapsedVerdict(deps, trust.roster, userId, deviceId);
    }
    return { ok: true };
  };
}

/**
 * Our copy of the roster lists the device as lapsed: one refresh, then final
 * (`SenderTrustRefresher.lapsed`). Keyed on the window our copy lists.
 */
function lapsedVerdict(
  deps: { senderTrust: SenderTrustRefresher },
  roster: {
    rosterVersion: number;
    devices: ReadonlyArray<{ deviceId: string; credExpiresAt: string }>;
  },
  userId: string,
  deviceId: string,
): InitiatorVerdict {
  const entry = roster.devices.find(d => d.deviceId === deviceId);
  if (!entry) throw new Error(`initiatorAuthenticator: ${deviceId} is not listed to be lapsed`);
  const verdict = deps.senderTrust.lapsed(
    userId,
    deviceId,
    entry.credExpiresAt,
    `lapsed at ${entry.credExpiresAt} in roster v${roster.rosterVersion}`,
  );
  // Final: "refused" with the reason a reader can act on.
  return verdict.ok || verdict.verdict !== "refused"
    ? verdict
    : { ok: false, verdict: "refused", reason: "credential-expired" };
}
