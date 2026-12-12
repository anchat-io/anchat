/**
 * The mailbox is catching up: one fact, raised and cleared by the facts it stands for. An iPhone opened after a long time took minutes to lay its missed history in,
 * and nothing on screen said so: the header's "Updating…" stood only during the account sync's
 * replay (`sync_replay_active`), never while the mailbox's backlog was read and opened.
 *
 * It stands while either holds:
 *   - the PULL is not at the tip: a pull is reading pages and the last page said there are more
 *     (`more: true`); cleared when a page says none, or when the pull's run ends (stopped short,
 *     failed or stopped: no catch-up is running then);
 *   - woken HELD rows remain: a retry pass is working through held deposits whose senders became
 *     readable (`woken_ms`, `DepositWaitingRepository.wokenHeldCount`), counted as each pass
 *     begins; cleared when the passes end.
 *
 * Every change is said once, at once (`MAILBOX_CATCHING_UP` `{ active }`, emitted immediately: a
 * coalescing batch must not swallow the control signal, as `sync_replay_active`). A screen that
 * mounts during a catch-up reads the fact as it stands (`mailboxCatchingUpNow`), so it never waits
 * for the next change to learn it. The header's own debounce keeps a short pull from flashing it.
 *
 * While it stands the chat list orders by recency alone, and the list-level screens re-read
 * nothing: they re-read once when it ends (`CatchUpCoalescer`, `holdWhileCatchingUp`), so a long
 * catch-up never draws every state on its way.
 */

import { logger } from "@/infrastructure/logger";

/**
 * The origin of every transaction the mailbox's pipeline runs (`TxOptions.origin`): its changes are
 * told with it (`ChangeHandler`'s second argument), so a screen that holds its re-reads during a
 * catch-up holds the mailbox's alone and never a person's own act (a read, a mute, a send).
 */
export const MAILBOX_ORIGIN = "mailbox";

/** `{ active: boolean }`, emitted immediately on every change. */
export const MAILBOX_CATCHING_UP = "mailbox_catching_up";

/**
 * `{ active: boolean }`: the list-level screens hold their re-reads (`holdWhileCatchingUp`,
 * `CatchUpCoalescer`) — while the mailbox catches up, AND while any page of a pull is being
 * settled. A short backlog is one page and never raises the catch-up (nor "Updating…"), and its
 * deposits land one transaction each: without this the list drew them one by one. Emitted
 * immediately on every change; the header follows `MAILBOX_CATCHING_UP` alone.
 */
export const MAILBOX_LISTS_HELD = "mailbox_lists_held";

interface CatchUpEmitter {
  emitImmediate(topic: string, payload?: Record<string, unknown>): void;
}

/** The fact of each account's stack, by its emitter (one emitter per account's infra). */
const byEmitter = new WeakMap<object, MailboxCatchUp>();

export class MailboxCatchUp {
  private pullNotAtTip = false;
  private heldWokenLeft = false;
  private active = false;
  /** A page of a pull is being settled (`pageSettling`). */
  private settlingPage = false;
  private listsHeld = false;

  constructor(private readonly emitter: CatchUpEmitter) {
    byEmitter.set(emitter, this);
  }

  /** What the last page said: `more` = the pull is not at the tip. False when the run ends. */
  pullBehind(more: boolean): void {
    this.pullNotAtTip = more;
    this.judge();
  }

  /** Whether woken held rows remain as a retry pass begins. False when the passes end. */
  heldWoken(left: boolean): void {
    this.heldWokenLeft = left;
    this.judge();
  }

  isActive(): boolean {
    return this.active;
  }

  /**
   * A page of a pull is being settled (true), or settled and its cursor committed (false): the
   * lists hold their re-reads meanwhile and read once at its end, whatever the catch-up says.
   * MUTATION: not told — a one-page backlog replays its deposits on the list one by one.
   */
  pageSettling(on: boolean): void {
    this.settlingPage = on;
    this.judgeLists();
  }

  /** Whether the list-level screens hold their re-reads now (`MAILBOX_LISTS_HELD`). */
  listsHeldNow(): boolean {
    return this.listsHeld;
  }

  /** The stack is torn down: nothing catches up any more, said if it stood. */
  dispose(): void {
    this.pullNotAtTip = false;
    this.heldWokenLeft = false;
    this.settlingPage = false;
    this.judge();
    if (byEmitter.get(this.emitter) === this) byEmitter.delete(this.emitter);
  }

  private judge(): void {
    const next = this.pullNotAtTip || this.heldWokenLeft;
    // MUTATION: said on every call — the header and the list re-render on every page.
    if (next === this.active) {
      this.judgeLists();
      return;
    }
    this.active = next;
    // Each change once, with the clause that holds it: the list's order follows this fact, so a
    // device log that shows the order moving must also show when and why the fact moved.
    logger.info("mailbox.catching_up", {
      active: next,
      pull: this.pullNotAtTip,
      held: this.heldWokenLeft,
    });
    this.emitter.emitImmediate(MAILBOX_CATCHING_UP, { active: next });
    this.judgeLists();
  }

  /** The lists' hold: the catch-up, or a page being settled. Said once per change. */
  private judgeLists(): void {
    const next = this.active || this.settlingPage;
    if (next === this.listsHeld) return;
    this.listsHeld = next;
    this.emitter.emitImmediate(MAILBOX_LISTS_HELD, { active: next });
  }
}

/**
 * Whether the mailbox of the stack built on `emitter` is catching up now. False when no stack is
 * built on it (nothing reads a mailbox: nothing catches up).
 */
export function mailboxCatchingUpNow(emitter: object): boolean {
  return byEmitter.get(emitter)?.isActive() ?? false;
}

/** Whether the list-level screens of the stack built on `emitter` hold their re-reads now. */
export function mailboxListsHeldNow(emitter: object): boolean {
  return byEmitter.get(emitter)?.listsHeldNow() ?? false;
}
