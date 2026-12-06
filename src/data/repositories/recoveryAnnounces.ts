/**
 * A co-member account back from a full recovery is owed a re-announce of the private groups this
 * account shares with it (migration 0294). Written in the commit that accepted the
 * roster advancing by a recovery link above the head this device held (`judgeServedChain`), so
 * the debt outlives the event, a stack that was not up, a device that was not the primary then,
 * and a failure: `GroupLogRuntime.announceOwed` pays it on every pass for 30 days.
 */

import type { Tx } from "@/infrastructure/db";

/** A re-announce is owed (and taken, on the recovered side) for this long. */
export const RECOVERY_ANNOUNCE_WINDOW_MS = 30 * 86_400_000;

export async function oweRecoveryAnnounce(
  tx: Tx,
  accountId: string,
  recoveryLink: string,
  nowMs: number,
): Promise<void> {
  await tx.execute(
    `INSERT INTO group_log_recovery_owed (account_id, recovery_link, owed_ms) VALUES (?, ?, ?)
     ON CONFLICT DO NOTHING`,
    [accountId, recoveryLink, nowMs],
  );
}
