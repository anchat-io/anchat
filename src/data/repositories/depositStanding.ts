/**
 * The standing facts one deposit's transaction asks about its subject — is the conversation
 * closed (erased from this device), is the sender purged (vanished), which roster of the sender
 * this device holds — each read ONCE through that transaction and handed down to every check of
 * the deposit's open and write that asks it.
 *
 * WHY: a text deposit's open and its applier each guard their own write, so the same facts were
 * read again at every layer of one transaction — the conversation's closure five times, the
 * sender's purge four, the sender's roster twice (the session's device judged by it, the
 * certificate's version compared with it) — each a statement holding the one write connection.
 * Inside one transaction nothing else can commit, so the first answer is the answer for all.
 *
 * NEVER ACROSS TWO TRANSACTIONS. A wipe or a purge may commit between two deposits of a page,
 * and the check is what stops a late deposit from writing rows back. So a standing is made inside
 * the deposit's transaction, is bound to that `tx`, and refuses to answer for any other: a
 * standing carried into the next deposit's transaction throws instead of answering stale.
 *
 * Handed only to the readers of a deposit's content (the opener, the content appliers, the
 * message writer). A writer that CHANGES one of these facts (an erase, a purge) is never handed
 * one; it reads for itself.
 */
import type { ReadVia, Tx } from "@/infrastructure/db";
import { isConversationClosed } from "./conversationWipes";
import { isUserPurged } from "./purgedUsers";

export class DepositStanding {
  private readonly closed = new Map<string, boolean>();
  private readonly purged = new Map<string, boolean>();
  private readonly rosters = new Map<string, Promise<unknown>>();

  constructor(private readonly tx: Tx) {}

  /** Whether `via` is this standing's own transaction: the only one it answers for. */
  answersFor(via: ReadVia): boolean {
    return via === this.tx;
  }

  /** `isConversationClosed`, read once in this transaction. */
  async conversationClosed(tx: Pick<Tx, "get">, conversationId: string): Promise<boolean> {
    this.own(tx);
    const known = this.closed.get(conversationId);
    if (known !== undefined) return known;
    const closed = await isConversationClosed(this.tx, conversationId);
    this.closed.set(conversationId, closed);
    return closed;
  }

  /** `isUserPurged`, read once in this transaction. */
  async userPurged(tx: Pick<Tx, "get">, userId: string): Promise<boolean> {
    this.own(tx);
    const known = this.purged.get(userId);
    if (known !== undefined) return known;
    const purged = await isUserPurged(this.tx, userId);
    this.purged.set(userId, purged);
    return purged;
  }

  /**
   * The roster row of `userId`'s this device holds (`whose`: the account's own, or a peer's),
   * read once in this transaction by `read` — the same repository read for every asker, so one
   * answer stands for all of them. Asked only by the open, before anything of the deposit is
   * written.
   */
  heldRoster<T>(
    tx: Pick<Tx, "get">,
    whose: "own" | "peer",
    userId: string,
    read: () => Promise<T>,
  ): Promise<T> {
    this.own(tx);
    const key = `${whose}:${userId}`;
    const known = this.rosters.get(key);
    if (known !== undefined) return known as Promise<T>;
    const reading = read();
    this.rosters.set(key, reading);
    return reading;
  }

  // MUTATION: not checked — a standing kept for a page answers the second deposit with the
  //   first's facts, and a deposit after a wipe writes its rows back.
  private own(tx: Pick<Tx, "get">): void {
    if (tx !== this.tx) {
      throw new Error("a deposit's standing facts were asked in another transaction");
    }
  }
}

/** `isConversationClosed`, through the deposit's standing when one is handed down. */
export function conversationClosedIn(
  tx: Pick<Tx, "get">,
  conversationId: string,
  standing?: DepositStanding,
): Promise<boolean> {
  return standing
    ? standing.conversationClosed(tx, conversationId)
    : isConversationClosed(tx, conversationId);
}

/** `isUserPurged`, through the deposit's standing when one is handed down. */
export function userPurgedIn(tx: Tx, userId: string, standing?: DepositStanding): Promise<boolean> {
  return standing ? standing.userPurged(tx, userId) : isUserPurged(tx, userId);
}
