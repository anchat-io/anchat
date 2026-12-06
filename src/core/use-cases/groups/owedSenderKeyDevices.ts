/**
 * Which devices are owed the sender key in use.
 *
 * A device holds our key for an epoch once a `group.sender-key` deposit for it
 * was queued and has not been refused. So a verified member device is owed the
 * key when there is no record of handing it over, or when the last hand-over
 * was refused and its backoff has passed. Pure: the one fact is read by the
 * caller from durable state (`sender_key_recipients`).
 *
 * THE SESSION IS NO LONGER PART OF THE QUESTION. A hand-over used to be sealed
 * into one pairwise session in the send's own transaction, and "owed" meant
 * "the session we now send on is not the one it was sealed into". The deposit
 * scheduler seals just in time on whatever session it sends on, so there is no
 * session to compare at the record's time; comparing against none would read
 * every device as owed on every message — O(members × devices) per send. A
 * device whose session was broken and rebuilt asks (`retry.request`)
 * rather than being re-handed on a guess.
 *
 * A device the last hand-over could not reach at all is still owed, but not on
 * every send: each attempt spends one of its one-time prekeys on the same
 * refusal. It waits out `REFUSED_BACKOFF_MS`.
 */

const REFUSED_BACKOFF_MS = 60 * 60 * 1000;

/** The `session_id` a record carries when the hand-over travels as a deposit. */
export const DEPOSIT_HANDOVER = "deposit";

export function owedSenderKeyDevices(
  recipients: Iterable<string>,
  handed: ReadonlyMap<string, { refusedAt: string | null; owedAgainAt?: string | null }>,
  nowMs: number,
): Set<string> {
  const owed = new Set<string>();
  for (const id of recipients) {
    const record = handed.get(id);
    if (!record) {
      owed.add(id);
      continue;
    }
    // The device asked for the key (`group.key-want`, `oweAgain`): owed now, whatever it held.
    // MUTATION: not read — an answered want hands nothing and the member waits for the epoch.
    if (record.owedAgainAt) {
      owed.add(id);
      continue;
    }
    if (record.refusedAt === null) continue;
    // MUTATION: a refusal never expires — a device whose door closed and
    // reopened is never handed the key again and reads nothing of the epoch.
    if (nowMs - Date.parse(record.refusedAt) >= REFUSED_BACKOFF_MS) owed.add(id);
  }
  return owed;
}
