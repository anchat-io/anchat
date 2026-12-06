/**
 * When a stored copy of someone's roster that lists a lapsed device is read
 * again before it is believed — once per (account, device, listed
 * window) per launch.
 *
 * WHY THERE IS A LIMIT. A lapsed device stays listed until a valid device of
 * its account builds a link, so a contact who is simply away — or a modified
 * client that never prunes — keeps one listed for as long as it likes. Read
 * again on every send, that is one `roster.chain` per DM and one per member per
 * group key hand-over, forever, against the per-wallet limit.
 *
 * WHY THIS IS NOT A CACHE. It holds no roster and answers nothing about one:
 * it only remembers that a read was already made for a lapse the copy still
 * shows, so the same read is not made again. A later window (a renewal, then
 * a lapse again) is a new question and earns its own read; a restart forgets.
 */

import { entryValidAt, type SignedRoster } from "@/data/crypto/v2/roster";

export class LapsedCopyRechecks {
  private readonly asked = new Set<string>();

  /**
   * Read `userId`'s roster again before believing a copy that lists a lapsed
   * device it has not been read again for — and count it as asked only once
   * that read SUCCEEDED: a read lost to a dead connection
   * on the first send after weeks offline must not leave the next send
   * believing the stale copy, and saying "not delivered" about an active
   * contact. A failed read throws on, as it always did.
   */
  async recheck(
    userId: string,
    roster: Pick<SignedRoster, "devices">,
    nowMs: number,
    refresh: () => Promise<void>,
  ): Promise<boolean> {
    const keys = roster.devices
      .filter(d => !entryValidAt(d, nowMs))
      .map(d => `${userId}\u0000${d.deviceId}\u0000${d.credExpiresAt}`)
      .filter(key => !this.asked.has(key));
    if (keys.length === 0) return false;
    await refresh();
    for (const key of keys) this.asked.add(key);
    return true;
  }
}
