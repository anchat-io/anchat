/**
 * This device's mailbox and how far it has read it (local
 * migration 0207).
 *
 * One row: the mailbox `mailbox.register` answered, `after_seq`, the last
 * position this device settled, and `acked_through` (local 0266), the end of the
 * last window the server answered an ack of (selective
 * acknowledgement): the next ack's window is (acked_through, after_seq], so the
 * held seqs it names are bounded by that window. A loss the server named — a
 * page whose `pruned_below` lies past the cursor — is stored as itself
 * (`lost_from` / `lost_to`, MAILBOX_DEPOSITS_LOST) in the transaction that
 * moves the cursor over it: "the cursor moved" and "nothing was there" are two
 * facts, and the second is never what a loss reads as.
 */

import type { Tx } from "@/infrastructure/db";

/**
 * The topic of a change of this device's mailbox state (the mailbox registered,
 * the cursor moved, a loss recorded), emitted after the transaction that made it
 * commits. The iPhone extension's share (`PeekShareWriter`) reads it: the cursor
 * is its `told_through`.
 */
export const MAILBOX_STATE_CHANGED = "mailbox_state_changed";

export interface MailboxStateRow {
  mailbox_id: string;
  after_seq: number;
  acked_through: number;
  pruned_seen: number | null;
  lost_from: number | null;
  lost_to: number | null;
  registered_at: number;
}

/** Positions that never arrived: the server pruned them before this device read them. */
export interface MailboxLoss {
  from: number;
  to: number;
}

interface DbHandle {
  getFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
}

export class MailboxStateRepository {
  constructor(private readonly db: DbHandle) {}

  /** The mailbox, fresh: read right after the register or a page moved it. */
  async current(): Promise<MailboxStateRow | null> {
    return this.db.getFresh<MailboxStateRow>(`SELECT * FROM mailbox_state LIMIT 1`);
  }

  /**
   * The mailbox the server answered. A device has one; an answer naming another
   * (a register after the account's mailboxes were purged) replaces it, with
   * its cursor from the start: the positions of one mailbox say nothing of
   * another's.
   */
  async register(tx: Tx, mailboxId: string, nowMs: number): Promise<void> {
    await tx.execute(`DELETE FROM mailbox_state WHERE mailbox_id <> ?`, [mailboxId]);
    // Releases owed to another mailbox are moot: that mailbox is gone with its deposits.
    await tx.execute(`DELETE FROM mailbox_releases WHERE mailbox_id <> ?`, [mailboxId]);
    await tx.execute(
      `INSERT INTO mailbox_state (mailbox_id, after_seq, registered_at) VALUES (?, 0, ?)
       ON CONFLICT(mailbox_id) DO NOTHING`,
      [mailboxId, nowMs],
    );
    tx.emit(MAILBOX_STATE_CHANGED);
  }

  /** The cursor moves forward only, in the transaction of what it settled. */
  async advance(tx: Tx, mailboxId: string, throughSeq: number): Promise<void> {
    await tx.execute(
      `UPDATE mailbox_state SET after_seq = MAX(after_seq, ?) WHERE mailbox_id = ?`,
      [throughSeq, mailboxId],
    );
    tx.emit(MAILBOX_STATE_CHANGED);
  }

  /** The server answered the ack of a window through `throughSeq`: it moves forward only. */
  async acknowledged(tx: Tx, mailboxId: string, throughSeq: number): Promise<void> {
    await tx.execute(
      `UPDATE mailbox_state SET acked_through = MAX(acked_through, ?) WHERE mailbox_id = ?`,
      [throughSeq, mailboxId],
    );
  }

  /**
   * A loss the server named: the positions `[from, to]` were pruned before this
   * device read them. Stored with the cursor moved past them, in one statement.
   */
  async recordLoss(
    tx: Tx,
    mailboxId: string,
    loss: MailboxLoss,
    prunedBelow: number,
  ): Promise<void> {
    await tx.execute(
      `UPDATE mailbox_state
          SET lost_from = ?, lost_to = ?, pruned_seen = ?, after_seq = MAX(after_seq, ?)
        WHERE mailbox_id = ?`,
      [loss.from, loss.to, prunedBelow, loss.to, mailboxId],
    );
    tx.emit(MAILBOX_STATE_CHANGED);
  }
}
