/**
 * Drop a revoked device's entry from the record ("clear from Removed").
 *
 * Only the revoked SET changes. The device stays unable to return: the chain
 * rule keeps every id any link ever revoked (`revokedEver`), and a
 * roster listing it as active again is refused by every verifier — so tidying
 * the list can never turn into reinstating a device.
 */

import type { ProfileAtRemoval } from "@/data/crypto/v2/canonical";
import type { Tx } from "@/infrastructure/db";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { AccountIdentityKeyPair } from "@/data/crypto/v2/accountIdentity";
import type { RosterChainHead } from "@/data/crypto/v2/rosterChain";
import type { GroupRekeyOwedRepository } from "@/data/repositories/GroupRekeyOwedRepository";
import { toBase64 } from "@/data/crypto/utils/encoding";
import {
  buildNextLink,
  enqueueRosterOp,
  owePrunedRekeys,
  type ThisDeviceCosigner,
} from "./ownRosterChange";

interface ForgetRevokedDeviceInput {
  userId: string;
  /** The profile as this device verified it: what the link's removals commit to. */
  profileAtRemoval: ProfileAtRemoval | null;
  /** The revoked entry to drop from the record. */
  deviceId: string;
  /** The verified head this device holds for its own chain. */
  head: RosterChainHead;
  cosigner: ThisDeviceCosigner;
  nowIso: string;
  /** When the link is signed: server time. */
  issuedAt: string;
  /** How long the new roster is good for before peers surface a stall. */
  rosterExpiresAt: string;
  /** The groups a device this link prunes must retire keys from. */
  groupsToRekey: readonly string[];
}

interface ForgetRevokedDeviceDeps {
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  outbox: Pick<OutboxRepository, "enqueue">;
  accountIdentity: AccountIdentityKeyPair;
  rekeyOwed: Pick<GroupRekeyOwedRepository, "owe">;
}

interface ForgetRevokedDeviceResult {
  rosterVersion: number;
}

export async function forgetRevokedDevice(
  input: ForgetRevokedDeviceInput,
  deps: ForgetRevokedDeviceDeps,
): Promise<ForgetRevokedDeviceResult> {
  const current = input.head.roster;
  if (!current.revoked.some(r => r.deviceId === input.deviceId)) {
    // Nothing to clear. Publishing anyway would burn a roster version to say
    // nothing and send every contact off to fetch an unchanged device set.
    throw new Error(`forgetRevokedDevice: ${input.deviceId} is not a revoked device`);
  }

  const link = buildNextLink(
    input.head,
    {
      clear: [input.deviceId],
      issuedAt: input.issuedAt,
      expiresAt: input.rosterExpiresAt,
      profileAtRemoval: input.profileAtRemoval,
    },
    input.cosigner,
    deps.accountIdentity,
  );

  await deps.db.runInTransaction(async tx => {
    await owePrunedRekeys(tx, deps.rekeyOwed, input.groupsToRekey, current, link, input.nowIso);
    // The ordinary roster publish: nothing to purge server-side — the
    // credential and prekeys went with the revocation.
    await enqueueRosterOp(
      tx,
      deps.outbox,
      "roster.publish",
      link,
      { kind: "clear", deviceId: input.deviceId },
      {
        account_public_key: toBase64(deps.accountIdentity.publicKey),
      },
    );
  });

  return { rosterVersion: link.rosterVersion };
}
