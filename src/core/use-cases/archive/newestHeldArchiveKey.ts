import type { ArchiveKeyRow } from "@/data/repositories/ArchiveKeyRepository";

/**
 * The key a newcomer is pushed for a conversation: of the keys this device
 * holds, the one of the newest era the verified chain records.
 *
 * Not "the key bound for writing", and not "a key for the head as it stands":
 * admitting the newcomer is what moved the head, so no key is ever for the head
 * at that moment, and only the device that minted a key has a binding for it.
 * Asking for either, a member that had RECEIVED the key found nothing to push
 * (seen on a phone) — the newcomer waited on the minting device being
 * open, which is the very wait this push exists to remove.
 *
 * The era is read from the chain, not from `created_at`: a received key's
 * `created_at` is when this device collected it, which orders nothing. A key
 * whose era this device does not know, or that the chain does not contain, is
 * readable but cannot be placed, so it is never the answer.
 *
 * `chainHashes` in chain order, oldest first. Two keys of one era (two devices
 * minted at the same head) — the later collected one; either opens that era.
 */
export function newestHeldArchiveKey(
  held: ReadonlyArray<Pick<ArchiveKeyRow, "key_id" | "group_state_hash" | "created_at">>,
  chainHashes: ReadonlyArray<string>,
): string | null {
  const position = new Map(chainHashes.map((hash, at) => [hash, at]));
  let best: { keyId: string; at: number; createdAt: string } | null = null;
  for (const row of held) {
    const at = row.group_state_hash === null ? undefined : position.get(row.group_state_hash);
    if (at === undefined) continue;
    if (!best || at > best.at || (at === best.at && row.created_at >= best.createdAt)) {
      best = { keyId: row.key_id, at, createdAt: row.created_at };
    }
  }
  return best?.keyId ?? null;
}
