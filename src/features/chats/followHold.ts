/**
 * The hold a jump puts on the chat's AUTOMATIC follow of the newest message.
 *
 * Follow-the-newest scrolls the list to the bottom when a message arrives. It
 * used to be held back only by a REMOTE jump (the window being replaced), so a
 * mention or reaction pill tapped on a message the list already showed — an
 * in-window jump — could be overrun by a message landing in the same beat (the
 * mention's own arrival arms it): the follow scrolled to the bottom on top of
 * the landing.
 *
 * What is held is the automatic follow and nothing else: the scroll-to-bottom
 * button and the scroll after sending call `scrollToBottom` directly and are
 * never suppressed.
 *
 * ── WHO RELEASES IT ─────────────────────────────────────────────────────────
 *
 * Each `take` is a new owner, and its release only ends ITS hold. Two jumps in
 * a row (a mention pill, then a reaction pill within a second): the second
 * takes the hold over, and the first jump's release, landing in the middle of
 * the second, does nothing.
 *
 * A hold that is never released would stop the chat following new messages for
 * the rest of the session — worse than the bug. So it ends by a fact, whichever
 * comes first:
 *   - the jump that took it landed (its own release),
 *   - the reader dragged the list (`releaseAll`),
 *   - a newer jump took it over,
 *   - the bound passed to `take`, justified where it is chosen.
 *
 * A message that arrives while the hold stands is not lost below the fold: the
 * suppressed follow is remembered (`markOwed`) and handed back when the hold
 * ends by its own jump, for the caller to run if the reader is still at the
 * bottom. A newer jump carries it to its own end; a drag drops it.
 *
 * Pure (timers injected) so the rules above are specified without React.
 */

type Schedule = (fn: () => void, ms: number) => unknown;
type Cancel = (handle: unknown) => void;

/** One jump's hold on the follow. */
export interface FollowHoldTicket {
  /** End this jump's hold; does nothing once a newer jump took it over. */
  release(): void;
  /**
   * Hold again for the same jump, its bound restarted — where its scroll is
   * issued, so a slow fetch before it cannot use the bound up. Refused (false)
   * once a newer jump took the hold.
   */
  renew(): boolean;
}

export class FollowHold {
  private owner = 0;
  private seq = 0;
  private boundTimer: unknown = null;
  private owed = false;

  constructor(
    /**
     * Run when a hold ends by its own jump (its release, or its bound) while a
     * follow it suppressed is owed: the message that arrived during the jump.
     * The caller decides whether the reader is still at the bottom.
     */
    private readonly onOwedFollow: () => void = () => undefined,
    private readonly schedule: Schedule = (fn, ms) => setTimeout(fn, ms),
    private readonly cancel: Cancel = handle =>
      clearTimeout(handle as ReturnType<typeof setTimeout>),
  ) {}

  /** True while some jump holds the automatic follow. */
  get held(): boolean {
    return this.owner !== 0;
  }

  /** A follow was suppressed by the hold: owed when the hold ends by its jump. */
  markOwed(): void {
    if (this.held) this.owed = true;
  }

  /** Hold the follow for a new owner, ended at the latest after `boundMs`. */
  take(boundMs: number): FollowHoldTicket {
    const token = ++this.seq;
    this.own(token, boundMs);
    return {
      release: () => this.release(token),
      renew: () => {
        if (this.seq !== token) return false;
        this.own(token, boundMs);
        return true;
      },
    };
  }

  /**
   * The reader took over (a drag): whatever jump held the follow, it ends now,
   * and nothing owed is followed — the reader is driving.
   */
  releaseAll(): void {
    this.clearBound();
    this.owner = 0;
    this.owed = false;
  }

  /** Unmount: no timer outlives the list. */
  dispose(): void {
    this.releaseAll();
  }

  private own(token: number, boundMs: number): void {
    this.clearBound();
    this.owner = token;
    this.boundTimer = this.schedule(() => {
      this.boundTimer = null;
      this.end(token);
    }, boundMs);
  }

  private release(token: number): void {
    if (this.owner !== token) return;
    this.clearBound();
    this.end(token);
  }

  private end(token: number): void {
    if (this.owner !== token) return;
    this.owner = 0;
    if (this.owed) {
      this.owed = false;
      this.onOwedFollow();
    }
  }

  private clearBound(): void {
    if (this.boundTimer !== null) {
      this.cancel(this.boundTimer);
      this.boundTimer = null;
    }
  }
}
