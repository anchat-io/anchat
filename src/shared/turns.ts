/**
 * A bounded number of turns, handed out first come first served. A turn is held only for the
 * step it bounds (never across a sleep or a wait for a door), and taken inside the `try` that
 * gives it back.
 *
 * Used where a bound counts work in the air, not the queues that feed it: the delivery plane's
 * pairwise steps (`DepositScheduler`) and the outbox's awaited calls (`OutboxFlusher`).
 *
 * A step that must wait on something that is not its work (a door socket's upgrade waiting for
 * its turn in the pool) gives its turn back for the wait (`HeldTurn.aside`) and queues for one
 * again after it: four steps waiting for upgrades held every turn, and a person's message waited
 * for a turn behind work that was doing nothing.
 *
 * A step asked `behind` (work nobody waits on to see: this account's own copies) is never in
 * front of the others: a turn given back goes to a waiting step that is not `behind` first, and
 * `behind` steps hold at most `bound − 1` turns together, so one is always free for the others.
 * With a bound of one, a `behind` step may take the only turn (it would never run otherwise), and
 * still yields it to the others first when it is given back.
 */

/** The turn a step holds, as the step can lend it out. */
export interface HeldTurn {
  /**
   * Give the turn back while `wait` settles, then take one again (behind whoever queued
   * meanwhile) before answering what it settled with, a failure included.
   */
  aside<T>(wait: Promise<T>): Promise<T>;
}

/** How a step asks for its turn. */
export interface TurnAsk {
  /** Work nobody waits on: after every other waiter, and never on the last free turn. */
  behind?: boolean;
}

export class Turns {
  private held = 0;
  /** The turns `behind` steps hold now. */
  private heldBehind = 0;
  private readonly waiting: Array<() => void> = [];
  private readonly waitingBehind: Array<() => void> = [];
  /** At most this many turns go to `behind` steps at once. */
  private readonly behindBound: number;

  constructor(private readonly bound: number) {
    this.behindBound = Math.max(1, bound - 1);
  }

  async run<T>(work: (turn: HeldTurn) => Promise<T>, ask: TurnAsk = {}): Promise<T> {
    const behind = ask.behind === true;
    await this.take(behind);
    // Whether this step holds its turn now; how many waits it lent it to; whether it ended.
    let holding = true;
    let lent = 0;
    let done = false;
    const turn: HeldTurn = {
      aside: async <U>(wait: Promise<U>): Promise<U> => {
        lent += 1;
        // The first wait gives the turn back; a wait beside it has nothing more to give.
        if (lent === 1 && holding) {
          holding = false;
          this.give(behind);
        }
        try {
          return await wait;
        } finally {
          lent -= 1;
          // The last wait takes a turn again, unless the step ended meanwhile (it was not
          // awaited): a turn taken then is given straight back, never kept.
          // MUTATION: retaken after the step ended — a turn held for ever.
          if (lent === 0 && !holding && !done) {
            await this.take(behind);
            if (done) this.give(behind);
            else holding = true;
          }
        }
      },
    };
    try {
      return await work(turn);
    } finally {
      done = true;
      if (holding) {
        holding = false;
        this.give(behind);
      }
    }
  }

  private mayTake(behind: boolean): boolean {
    if (this.held >= this.bound) return false;
    // MUTATION: no bound for `behind` — four own copies hold every turn and the person's waits.
    return !behind || this.heldBehind < this.behindBound;
  }

  private async take(behind: boolean): Promise<void> {
    if (this.mayTake(behind)) {
      this.held += 1;
      if (behind) this.heldBehind += 1;
      return;
    }
    // Granted by `pass`, which counts the turn for this waiter before it resolves.
    await new Promise<void>(resolve => (behind ? this.waitingBehind : this.waiting).push(resolve));
  }

  /** The turn is given back; the next waiter that may take one gets it. */
  private give(behind: boolean): void {
    this.held -= 1;
    if (behind) this.heldBehind -= 1;
    this.pass();
  }

  /**
   * Hand free turns to waiters: a step that is not `behind` first, in the order they came,
   * then `behind` ones while their bound allows.
   * MUTATION: one queue in arrival order — a person's step waits behind an own copy that came first.
   */
  private pass(): void {
    for (;;) {
      if (this.waiting.length > 0 && this.mayTake(false)) {
        this.held += 1;
        this.waiting.shift()!();
        continue;
      }
      if (this.waitingBehind.length > 0 && this.mayTake(true)) {
        this.held += 1;
        this.heldBehind += 1;
        this.waitingBehind.shift()!();
        continue;
      }
      return;
    }
  }
}
