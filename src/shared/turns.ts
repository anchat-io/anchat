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
 */

/** The turn a step holds, as the step can lend it out. */
export interface HeldTurn {
  /**
   * Give the turn back while `wait` settles, then take one again (behind whoever queued
   * meanwhile) before answering what it settled with, a failure included.
   */
  aside<T>(wait: Promise<T>): Promise<T>;
}

export class Turns {
  private held = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly bound: number) {}

  async run<T>(work: (turn: HeldTurn) => Promise<T>): Promise<T> {
    await this.take();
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
          this.give();
        }
        try {
          return await wait;
        } finally {
          lent -= 1;
          // The last wait takes a turn again, unless the step ended meanwhile (it was not
          // awaited): a turn taken then is given straight back, never kept.
          // MUTATION: retaken after the step ended — a turn held for ever.
          if (lent === 0 && !holding && !done) {
            await this.take();
            if (done) this.give();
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
        this.give();
      }
    }
  }

  private async take(): Promise<void> {
    if (this.held >= this.bound) await new Promise<void>(resolve => this.waiting.push(resolve));
    else this.held += 1;
  }

  /** The turn passes to the next waiter as it is; with none, it is given back. */
  private give(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.held -= 1;
  }
}
