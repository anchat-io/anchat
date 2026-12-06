/**
 * The peer rosters this device read from the server and verified a moment ago.
 *
 * A profile mail is addressed from the verified roster (`devicesOf`, which reads it when none is
 * held) and sealed, one row per device, after the roster is REFRESHED once more (`deviceTarget`):
 * the device it goes to must be one the account lists now, not when the row was queued. That rule
 * stays. What it cost is a second `roster.chain` per device, seconds after the first one read the
 * same chain, on the path that shows a join requester to the group's admins: the second read can
 * only answer what the first just did.
 *
 * So a seal may lean on a read that is still fresh in the plainest sense:
 *   - it BEGAN within `RECENT_ROSTER_READ_MS` (a few seconds, the time a queued row takes to
 *     reach its seal), by this device's own clock: a read is as old as the moment it was asked,
 *     not the moment its answer came back, and a clock that stepped back makes no read younger;
 *   - it verified a roster (accepted, or the one already held) with the pinned anchor and no
 *     stall, and the copy held after it was level with the server's announcement;
 *   - the copy held NOW is still that version and still level: an announcement that arrived
 *     since (a device added or removed) moves `announced_version`, and the seal reads again.
 *
 * WHY THIS IS NOT A CACHE. It holds no roster and answers nothing about one: the roster is the
 * verified copy in the database, read as it stands. This only remembers when that copy was last
 * confirmed against the server, so the same confirmation is not asked for twice in a few
 * seconds. A restart forgets it, and anything older than the window is dropped when it is asked
 * about. Only a peer's roster: this account's own is refreshed every time.
 */
import type { RefreshPeerTrustResult } from "@/core/use-cases/peerTrust/refreshPeerTrust";

/**
 * How long a verified read stands in for the refresh a seal owes. A few seconds: long enough to
 * cover the rows one distribution queues for one account (their seals start together), short
 * enough that no later act (a send minutes on, a retry) is ever sealed on it.
 */
export const RECENT_ROSTER_READ_MS = 5_000;

/** The roster row as the seal reads it: the version verified and the one announced. */
export interface HeldRosterVersions {
  roster_version: number;
  announced_version: number;
}

export class RecentRosterReads {
  private readonly reads = new Map<string, { at: number; rosterVersion: number }>();

  constructor(
    private readonly windowMs: number = RECENT_ROSTER_READ_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** The time to pass to `noteRefresh`, taken just BEFORE the refresh is asked. */
  stamp(): number {
    return this.now();
  }

  /**
   * A refresh of `userId`'s roster, asked at `began` (`stamp()`), answered. Noted only when it
   * verified a roster and left the copy level with the announcement (`held`, read after the
   * refresh); any other answer forgets what was noted, so a refusal is never followed by a seal
   * that skips its read. Every note already out of its window goes too.
   */
  noteRefresh(
    userId: string,
    result: RefreshPeerTrustResult,
    held: HeldRosterVersions | null,
    began: number,
  ): void {
    const now = this.now();
    for (const [id, read] of this.reads) {
      if (this.expired(read.at, now)) this.reads.delete(id);
    }
    // MUTATION: `stalled` or a substituted anchor noted — a seal leans on a roster a gateway may
    //   be withholding a revocation from, or that another key signed.
    const verified =
      (result.roster === "accepted" || result.roster === "unchanged") &&
      result.anchor !== "substituted" &&
      result.stalled !== true;
    // MUTATION: a copy behind its announcement noted — the seal skips the read that catches up.
    if (!verified || !held || held.announced_version > held.roster_version) {
      this.reads.delete(userId);
      return;
    }
    if (this.expired(began, now)) {
      this.reads.delete(userId);
      return;
    }
    this.reads.set(userId, { at: began, rosterVersion: held.roster_version });
  }

  /** Outside the window either way: too old, or "younger than now" on a clock that stepped back. */
  private expired(at: number, now: number): boolean {
    const age = now - at;
    // MUTATION: only `age > windowMs` — a clock set back an hour keeps a read good for an hour.
    return age < 0 || age > this.windowMs;
  }

  /**
   * Whether a read made moments ago still stands for the copy held now (`held`, read fresh by
   * the caller): inside the window, the same version, nothing newer announced.
   * MUTATION: the version not compared — a device added between the read and the seal is missed.
   */
  covers(userId: string, held: HeldRosterVersions | null): boolean {
    const read = this.reads.get(userId);
    if (!read) return false;
    if (this.expired(read.at, this.now())) {
      this.reads.delete(userId);
      return false;
    }
    return (
      held !== null &&
      held.roster_version === read.rosterVersion &&
      held.announced_version <= held.roster_version
    );
  }
}
