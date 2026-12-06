/**
 * Remove devices from this account's roster.
 *
 * WHAT IT DOES, AND WHAT IT DOES NOT
 *
 * Publishing roster N+1 without the device, and moving it to the revoked set,
 * makes every peer that refreshes stop treating it as current. The server
 * purges its credential, both prekey pools and its push rows, so no new session
 * can be built with it by anyone and it is told nothing more.
 *
 * What follows from it lives elsewhere, on purpose: every
 * peer that accepts the new roster drops its sessions with the revoked device
 * in the same transaction (`refreshPeerTrust`), our own other devices do the
 * same (`reviewOwnRoster`), and the revoking device moves the head of every
 * group it is in so that each key the device still holds is retired
 * (`rekeyGroupsAfterRevocation`).
 *
 * WHY IT NOW STICKS
 *
 * A removed device that still holds the seed can sign an `I_acct` signature,
 * but not a co-signature: the chain rule needs a device of the
 * previous link or the recovery key, and a revoked id can never be active
 * again. So a revocation is no longer a race against a seed holder — putting
 * the device back takes a device of the account, or the recovery words.
 *
 * The revoked set is carried forward and appended to, never replaced.
 */

import type { ProfileAtRemoval } from "@/data/crypto/v2/canonical";
import { ownRosterTopic } from "@/data/crypto/v2/ownRosterDiff";
import type { Tx } from "@/infrastructure/db";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { AccountIdentityKeyPair } from "@/data/crypto/v2/accountIdentity";
import type { RosterChainHead } from "@/data/crypto/v2/rosterChain";
import type { GroupRekeyOwedRepository } from "@/data/repositories/GroupRekeyOwedRepository";
import {
  buildNextLink,
  enqueueRosterOp,
  newlyRevokedIds,
  type RosterIntent,
  type ThisDeviceCosigner,
} from "./ownRosterChange";

interface RevokeDeviceInput {
  userId: string;
  /** The profile as this device verified it: what the link's removals commit to. */
  profileAtRemoval: ProfileAtRemoval | null;
  /** The devices being removed. One for "remove", every other for "remove all others". */
  deviceIds: readonly string[];
  /** The verified head this device holds for its own chain (`recordedOwnHead`). */
  head: RosterChainHead;
  /** This device, co-signing the change. */
  cosigner: ThisDeviceCosigner;
  nowIso: string;
  /** When the link is signed: server time. */
  issuedAt: string;
  /** How long the new roster is good for before peers surface a stall. */
  rosterExpiresAt: string;
  /**
   * The groups whose keys this revocation must retire, owed in
   * the same transaction so the debt cannot be lost between the two.
   */
  groupsToRekey: readonly string[];
  /** Why, for rebuilding the link if another of our devices extended the chain first. */
  intent: RosterIntent;
}

export interface RevokeDeviceDeps {
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  outbox: Pick<OutboxRepository, "enqueue">;
  accountIdentity: AccountIdentityKeyPair;
  rekeyOwed: Pick<GroupRekeyOwedRepository, "owe">;
}

interface RevokeDeviceResult {
  rosterVersion: number;
}

export async function revokeDevice(
  input: RevokeDeviceInput,
  deps: RevokeDeviceDeps,
): Promise<RevokeDeviceResult> {
  const current = input.head.roster;
  if (input.deviceIds.length === 0) throw new Error("revokeDevice: no device to revoke");
  for (const id of input.deviceIds) {
    if (!current.devices.some(d => d.deviceId === id)) {
      // Not on the roster. Publishing a version that revokes it anyway would
      // burn a roster version to say nothing.
      throw new Error(`revokeDevice: ${id} is not on the current roster`);
    }
  }
  const remaining = current.devices.filter(d => !input.deviceIds.includes(d.deviceId));
  if (remaining.length === 0) {
    // The account would be left with no devices — then only the recovery words,
    // and a 24 h wait, could ever add one. Refused here rather than in
    // the UI, because the UI is not the only possible caller.
    //
    // A device FORGETTING ITSELF may leave the roster empty, but it does not
    // come through here: it signs its removal and sends it with no session,
    // after the wipe (`signSelfRemoval`, `device.revoke-self`).
    throw new Error("revokeDevice: refusing to revoke the account's only device");
  }

  const link = buildNextLink(
    input.head,
    {
      revoke: input.deviceIds,
      issuedAt: input.issuedAt,
      expiresAt: input.rosterExpiresAt,
      profileAtRemoval: input.profileAtRemoval,
    },
    input.cosigner,
    deps.accountIdentity,
  );
  // What the link revokes: the devices asked for, and any companion it pruned
  // because it had lapsed. The server holds `device_ids` to the
  // link's own newly revoked set, and each of them held group keys.
  const pruned = newlyRevokedIds(current, link).filter(id => !input.deviceIds.includes(id));
  const revoking = [...input.deviceIds, ...pruned];

  await deps.db.runInTransaction(async tx => {
    // Removing a device from THIS device answers "was this you?" for it —
    // once the removing link LANDS (`reviewOwnRoster`), never on enqueue: a
    // removal that then failed would leave no warning behind. The emit is for the screens: the removal is now queued, and they
    // show the device as being removed (`queuedDeviceRemovals`).
    tx.emit(ownRosterTopic(input.userId));
    await deps.rekeyOwed.owe(
      input.groupsToRekey,
      `device ${revoking.join(",")} revoked`,
      // Not before the server serves this roster: members answer the re-key by
      // re-reading ours, and must find the device gone (see migration 0063).
      link.rosterVersion,
      input.nowIso,
      tx,
    );
    // `device.revoke` purges one device's server state; the rest of a
    // remove-all is purged by the same call, which reads the revoked set.
    await enqueueRosterOp(tx, deps.outbox, "device.revoke", link, input.intent, {
      device_id: revoking[0],
      device_ids: revoking,
    });
  });

  return { rosterVersion: link.rosterVersion };
}
