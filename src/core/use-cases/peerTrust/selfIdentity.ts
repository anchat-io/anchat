/**
 * This account's own identity as a safety number reads it: the account id,
 * `I_acct`'s public key (from the seed) and the root this device pinned for its
 * own chain. The one place that assembles it, for the verification screen and for
 * the friend code, so the fingerprint a code carries is the one a safety
 * number with this account is built from.
 *
 * Null when either half is missing: no seed for the root (an account this device
 * no longer holds), or no root pinned yet (this device has not reviewed its own
 * chain). A number or a fingerprint without the root would not be the one this
 * account's contacts compute, so there is none rather than a different one.
 */

import { fromBase64 } from "@/data/crypto/utils/encoding";
import type { AccountIdentityRef } from "@/data/crypto/v2/safetyNumber";
import type { OwnRosterRepository } from "@/data/repositories/OwnRosterRepository";
import type { ReadVia } from "@/infrastructure/db";

export interface SelfIdentityDeps {
  userId: string | null;
  rootId: string | null;
  accountPublicKey: (rootId: string) => Promise<Uint8Array | null>;
  ownRoster: Pick<OwnRosterRepository, "find">;
}

/** `via`: the transaction a caller reads its own roster under (`ReadVia`); the read connection when absent. */
export async function loadSelfIdentity(
  deps: SelfIdentityDeps,
  via?: ReadVia,
): Promise<AccountIdentityRef | null> {
  if (!deps.userId || !deps.rootId) return null;
  const accountPublicKey = await deps.accountPublicKey(deps.rootId);
  const seen = await deps.ownRoster.find(deps.userId, via);
  return accountPublicKey && seen?.root_hash
    ? { userId: deps.userId, accountPublicKey, rootHash: fromBase64(seen.root_hash) }
    : null;
}
