import { archiveKeyIdOf } from "@/data/crypto/v2/archiveEnvelope";
import { toBase64 } from "@/data/crypto/utils/encoding";

/** The server's bound on one want's `holders` (`archivekey-want` maxHolders). */
export const MAX_WANT_HOLDERS = 20;

/**
 * The members certain to hold the keys a want asks for: whoever wrote with them.
 *
 * A want is posted to the conversation, where only devices with that chat open
 * hear it — a holder on any other screen never did, and a newcomer waited on a
 * key that sat on an open phone. Every message names
 * its key, and its writer holds that key: so the authors of the rows this
 * device cannot open are the members to tell. The server signals them on their
 * account topics, and only those that are members and have written here.
 *
 * Not this account (its other devices already hear the want on its own account
 * topic), each once, most recent writer first, bounded as the server bounds it.
 */
export function archiveHoldersOf(
  waiting: ReadonlyArray<{ sender_id: string; encrypted_content: string }>,
  missingKeyIds: ReadonlySet<string>,
  selfUserId: string,
): string[] {
  const holders: string[] = [];
  const seen = new Set<string>([selfUserId]);
  for (let at = waiting.length - 1; at >= 0 && holders.length < MAX_WANT_HOLDERS; at--) {
    const row = waiting[at];
    if (!row.sender_id || seen.has(row.sender_id)) continue;
    const keyId = archiveKeyIdOf(row.encrypted_content);
    if (!keyId || !missingKeyIds.has(toBase64(keyId))) continue;
    seen.add(row.sender_id);
    holders.push(row.sender_id);
  }
  return holders;
}
