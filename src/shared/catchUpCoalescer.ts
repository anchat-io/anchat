/**
 * The chat list's re-reads while the mailbox catches up:
 * one per commit of a page or a retry pass, never one per row.
 *
 * Opened after a long time, the phone lays its missed history in deposit by deposit, each its own
 * transaction, each a change the list re-read on. While the catch-up stands (`MAILBOX_CATCHING_UP`)
 * a change is HELD here (`hold`): the conversations it names are gathered, or "all" for one that
 * names none, and re-read once when a page's cursor or a pass commits (`committed`) — and, so the
 * last state is never lost, when the catch-up ends (`setCatchingUp(false)`). Outside a catch-up
 * nothing is held: the caller's own debounce runs as before.
 *
 * Pure: no React, no I/O. `useSummaries` owns one per mount.
 */

/** What a release re-reads: every row, or the rows of these conversations. */
export type CatchUpReRead = { kind: "all" } | { kind: "rows"; conversationIds: string[] };

export class CatchUpCoalescer {
  private catchingUp = false;
  private all = false;
  private readonly ids = new Set<string>();

  constructor(
    private readonly reRead: (what: CatchUpReRead) => void,
    /** The origin the mailbox's transactions tell their changes with (`MAILBOX_ORIGIN`). */
    private readonly mailboxOrigin: string,
  ) {}

  /** The catch-up stands, or ended: its end releases what was held. */
  setCatchingUp(active: boolean): void {
    this.catchingUp = active;
    // MUTATION: not released at the end — the last rows laid in stay unread on the list.
    if (!active) this.release();
  }

  /**
   * A change, naming its conversation or none (null: every row), and the origin of the
   * transaction that told it. Only the MAILBOX's own changes are held (`mailboxOrigin`): a
   * person's act (a read, a mute, a send's preview) re-reads at once, catch-up or not. Answers
   * whether it was held; when not, the caller re-reads as it always does.
   * MUTATION: every change held — a mute made during a catch-up waits for the next page.
   */
  hold(conversationId: string | null, origin: string | null | undefined): boolean {
    if (!this.catchingUp || origin !== this.mailboxOrigin) return false;
    if (conversationId === null) this.all = true;
    else this.ids.add(conversationId);
    return true;
  }

  /** A page's cursor or a retry pass committed: one re-read of what was held. */
  committed(): void {
    if (this.catchingUp) this.release();
  }

  private release(): void {
    if (!this.all && this.ids.size === 0) return;
    const what: CatchUpReRead = this.all
      ? { kind: "all" }
      : { kind: "rows", conversationIds: Array.from(this.ids) };
    this.all = false;
    this.ids.clear();
    this.reRead(what);
  }
}
