/**
 * The Forget teardown's roster step, kept apart from the
 * teardown so that file stays the ORDER of the steps rather than the detail of
 * each.
 *
 * ONE PATH. Sign this device's removal while the keys still exist, arm it in the
 * ledger that outlives the wipe, then send it once with no session. Whatever
 * the network does, the signed removal is on the phone before anything is
 * erased, and the launch/reconnection retry sends it until the server answers
 * (`owedSelfRevoke`). It used to go through the outbox as `device.revoke`, which
 * the wipe erased and the logout's ended session could no longer send: offline,
 * every Forget left the device ACTIVE.
 */

import { knownProfileCommitment } from "@/core/use-cases/deviceIdentity/profileAtRemoval";
import { SeedStorage } from "@/data/crypto";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { teardownLog } from "@/infrastructure/logger/teardownLog";
// Imported here, not where they are used: the budget below bounds the
// work, and a dynamic import inside it is a fetch from the bundler in a
// development build that spends that budget before the roster is even read.
import { readDeviceInstallId } from "@/data/crypto/v2/deviceInstallId";
import { deriveAccountIdentity } from "@/data/crypto/v2/accountIdentity";
import { LIFETIME_POLICY } from "@/config/credentialPolicy";
import {
  freshSelfRemovalHead,
  recordedSelfRemovalHead,
  signSelfRemoval,
  type SelfRemovalHead,
} from "@/core/use-cases/deviceIdentity/signSelfRemoval";
import { getWrapKey } from "@/data/crypto/v2/secretStore";
import { armPendingSelfRevoke } from "@/shared/purgeLedger";
import { sendOwedSelfRevoke, sendSelfRevokeWithoutSession } from "./owedSelfRevoke";

// How long a Forget waits for the chain the server serves before it signs on
// the head this device recorded. A network round trip, so offline it is the
// whole of the wait.
const SELF_REVOKE_REFRESH_BUDGET_MS = 5000;

/**
 * The newest head this device can verify: the served chain if it answers inside
 * the budget, the recorded one if it does not. Never throws for the network —
 * a Forget is often done precisely because the device is being lost, and
 * offline is exactly when the removal must still be signed.
 */
async function headToSignOn(
  account: { userId: string; deviceId: string },
  deps: Parameters<typeof freshSelfRemovalHead>[1],
): Promise<SelfRemovalHead> {
  const fresh = freshSelfRemovalHead(account, deps);
  // If the budget runs out first, the walk may still finish or fail later —
  // against a stack that is being wiped. That late result changes nothing, so
  // it is recorded at debug and not raised.
  void fresh.catch(err =>
    teardownLog.debug("forget.self_revoke_late_refresh", {
      err: err instanceof Error ? err.message : String(err),
    }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fresh,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`timed out after ${SELF_REVOKE_REFRESH_BUDGET_MS}ms`)),
          SELF_REVOKE_REFRESH_BUDGET_MS,
        );
      }),
    ]);
  } catch (err) {
    // The network did not answer in time (every verdict on the chain is a
    // return, not a throw). Named, and the removal is signed all the same: on
    // the head a review of this device verified. If the chain moved since, the server answers
    // `link_stale` by name and the owner removes the device from another phone.
    teardownLog.warn("forget.self_revoke_signed_on_recorded_head", {
      err: err instanceof Error ? err.message : String(err),
    });
    return recordedSelfRemovalHead(account, deps);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Whether the server took this device off the roster during the Forget: `landed` only on
 * the function's own answer (`landed`, `already_landed`, `already_removed`). The removal
 * purges the device's mailbox row (its push topic) and its push rows on the server
 * (`oh.RevokePurgeOps` → `oh.MailboxDevicePurgeOps`), so the teardown's push legs after it
 * have nothing left to clear and would be refused as a removed device's.
 * Everything else — not provisioned, not on the roster, unsigned, refused, kept for the
 * retry, a failure — is `not_landed`: the device may still be listed, and its rows with it.
 */
export type ForgetSelfRevokeResult = "landed" | "not_landed";

/**
 * Sign, arm and send this device's removal from the roster on Forget.
 *
 * Never throws and never blocks the wipe on the network past its budgets — the
 * decision: a Forget must not be held hostage by the network. What it
 * could not do is said in the log; what it armed is sent later.
 */
export async function revokeThisDeviceBeforeForget(
  rootId: string,
  userId: string,
): Promise<ForgetSelfRevokeResult> {
  try {
    const infra = getLocalFirstInfra();
    const deviceId = await readDeviceInstallId(infra.devicePrekeySecretRepo);
    if (!deviceId) {
      teardownLog.info("forget.self_revoke", { outcome: "never_provisioned" });
      return "not_landed";
    }
    const seed = await SeedStorage.loadSeed(rootId);
    if (!seed) throw new Error("no seed to sign the roster with");
    const accountIdentity = deriveAccountIdentity(seed);
    const account = { userId, deviceId };

    const on = await headToSignOn(account, {
      clock: infra.serverClock,
      rpc: infra.rpc,
      accountIdentity,
      ownRoster: infra.ownRosterRepo,
      revokedIds: infra.rosterRevokedIdRepo,
      ownCredential: infra.ownDeviceCredentialRepo,
    });
    if (on.kind === "not_on_roster") {
      teardownLog.info("forget.self_revoke", { outcome: "not_on_roster" });
      return "not_landed";
    }
    if (on.kind === "unextendable") {
      // Nothing signed; the device stays listed, removable from another phone.
      teardownLog.warn("forget.self_revoke_failed", {
        err: `own roster chain ${on.verdict} at v${on.rosterVersion}`,
      });
      return "not_landed";
    }
    const signed = await signSelfRemoval({ ...account, policy: LIFETIME_POLICY }, on, {
      clock: infra.serverClock,
      // The profile this device last applied for its own account (offline) — and when it
      // holds none (a recovered phone whose own publish is still queued, a device
      // that holds only a sibling's snapshot, a publish whose answer was lost), the server's,
      // verified with this device's own root: "none" from an empty row is version 0, which the
      // server refuses for an account that has published. Offline or unverifiable, "none" is
      // what this device knows; it is said by name, and the server judges it.
      // MUTATION: the row alone — every such Forget's self-removal is refused, for good.
      knownProfileCommitment: async () => {
        const row = await infra.db.getFresh<{
          profile_epoch: number | null;
          profile_version: number | null;
          profile_pair_digest: string | null;
          profile_snapshot_version: number | null;
        }>(
          `SELECT profile_epoch, profile_version, profile_pair_digest, profile_snapshot_version
             FROM users WHERE user_id = ?`,
          [account.userId],
        );
        const known = knownProfileCommitment(row);
        if (known.state !== "none") return known;
        return serverProfileCommitment(
          () => infra.profileRemovalCommitment(),
          // The version a sibling's snapshot told this device of: the served blob may not be
          // older (the read passes no floor of its own).
          row?.profile_snapshot_version ?? null,
          known,
        );
      },
      accountIdentity,
      prekeySecrets: infra.devicePrekeySecretRepo,
      ownCredential: infra.ownDeviceCredentialRepo,
      wrapKey: await getWrapKey(rootId),
    });
    if (signed.outcome === "lapsed") {
      teardownLog.info("forget.self_revoke", { outcome: "lapsed" });
      return "not_landed";
    }

    // Armed BEFORE the send and before the wipe: from here the removal no
    // longer depends on this teardown finishing.
    const dropped = await armPendingSelfRevoke(deviceId, signed.request, Date.now());
    if (dropped.length > 0) {
      teardownLog.error("forget.self_revoke_entry_unreadable", undefined, { entries: dropped });
    }
    teardownLog.info("forget.self_revoke", {
      outcome: "armed",
      rosterVersion: signed.rosterVersion,
      head: on.from,
    });
    const verdict = await sendOwedSelfRevoke(
      { deviceId, request: signed.request },
      sendSelfRevokeWithoutSession,
    );
    return verdict.kind === "landed" ? "landed" : "not_landed";
  } catch (err) {
    // Proceeding is the decision, not a swallowed failure: nothing was armed
    // (or the send threw after the arm, which the retry sends again), and this
    // line is how anyone finds out why.
    teardownLog.warn("forget.self_revoke_failed", {
      err: err instanceof Error ? err.message : String(err),
    });
    return "not_landed";
  }
}

/** A Forget's online read of its own profile commitment waits this long at most. */
export const FORGET_PROFILE_COMMITMENT_MS = 8_000;

/**
 * The commitment a Forget signs when its own row holds none: the server's, read
 * and verified with this device's own root — bounded (`FORGET_PROFILE_COMMITMENT_MS`, said by
 * name), and never OLDER than a version this device has recorded (a served blob below it is a
 * stale or withheld answer, refused by name). Anything else is what this device knows (`none`).
 * MUTATION: unbounded, or no floor — a slow read holds the Forget, an older blob is committed to.
 */
export async function serverProfileCommitment<T extends { state: string; version?: number }>(
  read: () => Promise<T>,
  floor: number | null,
  known: T,
  timeoutMs = FORGET_PROFILE_COMMITMENT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const served = await Promise.race([
      read(),
      new Promise<"timeout">(r => {
        timer = setTimeout(() => r("timeout"), timeoutMs);
      }),
    ]);
    if (served === "timeout") {
      teardownLog.warn("forget.profile_commitment_timed_out", { ms: timeoutMs });
      return known;
    }
    const version = served.state === "verified" ? (served.version ?? 0) : 0;
    if (floor !== null && version < floor) {
      teardownLog.warn("forget.profile_commitment_older", { served: version, floor });
      return known;
    }
    return served;
  } catch (err) {
    teardownLog.warn("forget.profile_commitment_unread", {
      err: err instanceof Error ? err.name : String(err),
    });
    return known;
  } finally {
    clearTimeout(timer);
  }
}
