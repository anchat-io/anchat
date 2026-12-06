/**
 * Everything THIS device needs to change its own account's roster, loaded at
 * the moment of the change and dropped after it (`I_acct` is used cold).
 *
 *   - `I_acct`, derived from the seed;
 *   - this device as co-signer: its credential and its `I_dev`;
 *   - the head of our own chain as this device verified and recorded it —
 *     never a roster merely fetched: the next link names its hash.
 */

import type { ReadVia } from "@/infrastructure/db";
import type { DevicePrekeySecretRepository } from "@/data/repositories/DevicePrekeySecretRepository";
import type { OwnDeviceCredentialRepository } from "@/data/repositories/OwnDeviceCredentialRepository";
import type { OwnRosterRepository } from "@/data/repositories/OwnRosterRepository";
import type { RosterRevokedIdRepository } from "@/data/repositories/RosterRevokedIdRepository";
import {
  deriveAccountIdentity,
  type AccountIdentityKeyPair,
} from "@/data/crypto/v2/accountIdentity";
import type { RosterChainHead } from "@/data/crypto/v2/rosterChain";
import { recordedOwnHead } from "./refreshOwnRoster";
import { loadThisDeviceCosigner, type ThisDeviceCosigner } from "./ownRosterChange";

interface OwnRosterSigning {
  accountIdentity: AccountIdentityKeyPair;
  cosigner: ThisDeviceCosigner;
  head: RosterChainHead;
}

export async function loadOwnRosterSigning(
  // The seed (a present session's flow) or `I_acct` opened apart from it, under the history
  // key, for one signing (`accountIdentityStore.ts`).
  input: { userId: string; deviceId: string; wrapKey: Uint8Array } & (
    | { seed: Uint8Array }
    | { accountIdentity: AccountIdentityKeyPair }
  ),
  deps: {
    prekeySecrets: Pick<DevicePrekeySecretRepository, "findOne">;
    ownCredential: Pick<OwnDeviceCredentialRepository, "find">;
    ownRoster: Pick<OwnRosterRepository, "find">;
    revokedIds: Pick<RosterRevokedIdRepository, "list">;
  },
  via: ReadVia = "fresh",
): Promise<OwnRosterSigning> {
  const accountIdentity =
    "accountIdentity" in input ? input.accountIdentity : deriveAccountIdentity(input.seed);
  const head = await recordedOwnHead(input.userId, accountIdentity.publicKey, deps, via);
  if (!head) throw new Error("own roster: this device has no verified head to build on");
  const cosigner = await loadThisDeviceCosigner(input.deviceId, {
    prekeySecrets: deps.prekeySecrets,
    ownCredential: deps.ownCredential,
    wrapKey: input.wrapKey,
  });
  return { accountIdentity, cosigner, head };
}
