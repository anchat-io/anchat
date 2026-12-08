/**
 * A bounded number of turns, handed out first come first served. A turn is held only for the
 * step it bounds (never across a sleep or a wait for a door), and taken inside the `try` that
 * gives it back.
 *
 * Used where a bound counts work in the air, not the queues that feed it: the delivery plane's
 * pairwise steps (`DepositScheduler`) and the outbox's awaited calls (`OutboxFlusher`).
 */
export class Turns {
  private held = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly bound: number) {}

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.held >= this.bound) await new Promise<void>(resolve => this.waiting.push(resolve));
    else this.held += 1;
    try {
      return await work();
    } finally {
      // The turn passes to the next waiter as it is; with none, it is given back.
      const next = this.waiting.shift();
      if (next) next();
      else this.held -= 1;
    }
  }
}
