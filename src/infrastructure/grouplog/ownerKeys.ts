/**
 * The owner key of a private group:
 * the production `OwnerKeySource`.
 *
 * ONE PATH FOR EVERY ACCOUNT (the six words are never asked for
 * a group). The owner key derives from a random 32-byte owner root, `glogOwnerKeys(root,
 * log_id)`: drawn at create, by an admin for its offer to take the group, and by an owner
 * device when one of the owner's devices is removed (the rotation). It is held on the owner's
 * devices (`group_log_member_secrets` kind `owner`), handed to every sibling by `group.secret`
 * (`owner_roots`), and, for an account with recovery words, kept in its group index sealed to
 * `index_kem` (only `R` opens it, at a recovery after every device is lost).
 *
 * A device that holds the root does every root action with no prompt. The log's owner key says
 * which held root is the owner's: `keysFor` derives each held root's keys and answers the one
 * whose public the log names. The caller zeroes the keys it is handed.
 */

import { glogOwnerKeys } from "@/data/crypto/core";
import { constantTimeEqual } from "@/data/crypto/utils/encoding";
import type { Tx } from "@/infrastructure/db";
import type { GroupLogStore } from "./GroupLogStore";
import type { OwnerKeys, OwnerKeySource } from "./ports";

/** Every secret half of derived owner keys, zeroed. */
export function dropOwnerKeys(k: OwnerKeys): void {
  k.sign.seed.fill(0);
  k.kem.x25519Secret.fill(0);
  k.kem.mlkemSeed.fill(0);
}

/** The keys of `logId` from the one of `roots` whose signing public is `ownerPub`, or null. */
export function ownerKeysAmong(
  roots: ReadonlyArray<Uint8Array>,
  logId: Uint8Array,
  ownerPub: Uint8Array,
): OwnerKeys | null {
  for (const root of roots) {
    const k = glogOwnerKeys(root, logId);
    const keys = { sign: k.ownerSign, kem: k.ownerKem };
    if (constantTimeEqual(k.ownerSign.public, ownerPub)) return keys;
    dropOwnerKeys(keys);
  }
  return null;
}

/** The root of `roots` the log's owner key derives from, or null. */
export function ownerRootAmong(
  roots: ReadonlyArray<Uint8Array>,
  logId: Uint8Array,
  ownerPub: Uint8Array,
): Uint8Array | null {
  for (const root of roots) {
    const k = glogOwnerKeys(root, logId);
    const match = constantTimeEqual(k.ownerSign.public, ownerPub);
    dropOwnerKeys({ sign: k.ownerSign, kem: k.ownerKem });
    if (match) return root;
  }
  return null;
}

export class StoredOwnerKeys implements OwnerKeySource {
  constructor(private readonly store: Pick<GroupLogStore, "ownerRoots">) {}

  async keysFor(
    conversationId: string,
    logId: Uint8Array,
    ownerPub: Uint8Array,
    tx: Tx,
  ): Promise<OwnerKeys | null> {
    return ownerKeysAmong(await this.store.ownerRoots(conversationId, tx), logId, ownerPub);
  }
}
