/**
 * Whether a chat on screen may mark itself read now.
 *
 * A chat's read is inferred from "the user is looking at it": the open
 * (`handleBoundaryResolved`) and every new message that lands while it is in
 * front. With App Lock on, the chat stays MOUNTED under the lock overlay, so a
 * message arriving while the lock stood — or a chat that was open when the app
 * re-locked — was marked read and a read receipt went to the sender although
 * nobody had seen it.
 *
 * No read receipt while the lock stands. The read is
 * withheld, not dropped: when the lock comes down with the chat still in front
 * it is sent, once.
 *
 * The same for an app that is not in front. A chat left open when the app went to
 * the background stays focused, and the app keeps receiving there: a message that
 * landed then was marked read and the sender saw "read" while the phone was in a
 * pocket. Only an ACTIVE app reads what is on screen; a read withheld while it was
 * not is sent once when it comes back with the chat still in front.
 *
 * The lock is NOT modelled a second time here. The question "does the lock let
 * this account be shown as present" is `standingAllowsOnline` in presenceGate,
 * and this module reuses it as it is: `resolving` (the lock is not known yet)
 * is not permission, exactly as for presence.
 *
 * Not covered, on purpose: a read that is a USER action (the list's mark-read,
 * a reply) is not inferred from being on screen and does not pass through here.
 *
 * One read at a time. A request fixes what it reads when it is made: the newest
 * incoming message of the conversation in front and its position (the target). A
 * request whose target is the same as that of a read already in flight for the
 * same conversation is that read, and starts nothing; anything else, an older target
 * included, starts its own read at once. A read in flight may settle without reading
 * through its target (its message gone before its transaction ran), so it answers
 * only for that target. Targets are positions of messages, written once and read on a
 * connection whose view only moves forward, so no cursor (which that connection may
 * show before this device's own write commits) enters the decision. A newer read is
 * never made to wait for an older one, and a read never goes further than the target
 * fixed when its request was judged in front and unlocked.
 *
 * Pure of React and the SDK: ChatScreen supplies the transport, a spec drives
 * it with a store of its own.
 */

import type { ReadTarget } from "@/core/use-cases/messages/markAsRead";
import { logger } from "@/infrastructure/logger";
import {
  standingAllowsOnline,
  type LockStanding,
  type LockStandingListener,
} from "@/shared/presenceGate";

/** "locked" and "resolving" are two facts: one is a lock that stands, the other is not knowing. */
type ReadWithheldReason = "not_focused" | "background" | "resolving" | "locked";

/** Whether the app is in front (`active`), and its changes. */
export interface AppActivity {
  isActive(): boolean;
  subscribe(listener: (active: boolean) => void): () => void;
}

type OnScreenReadVerdict = { allowed: true } | { allowed: false; reason: ReadWithheldReason };

/** May a read inferred from the chat being on screen be sent now? `reason` names the first thing that says no. */
export function onScreenReadVerdict(input: {
  focused: boolean;
  active: boolean;
  standing: LockStanding;
}): OnScreenReadVerdict {
  if (!input.focused) return { allowed: false, reason: "not_focused" };
  // MUTATION: not asked — a message landing while the app is in the background is read.
  if (!input.active) return { allowed: false, reason: "background" };
  if (standingAllowsOnline(input.standing)) return { allowed: true };
  return { allowed: false, reason: input.standing === "resolving" ? "resolving" : "locked" };
}

/**
 * The conversation in front when a read is asked for, bound to that conversation,
 * that user and that account's database: a read started on it never runs against
 * another room.
 */
export interface ConversationOnScreen {
  /** Which conversation: reads are folded only within one. Never logged. */
  key: string;
  /** The newest incoming message and its position now; null when there is nothing to read. */
  readTarget: () => Promise<ReadTarget | null>;
  /** Reads the conversation through `target`. Rejects when it could not. */
  markAsRead: (target: ReadTarget) => Promise<void>;
}

interface OnScreenReaderDeps {
  /** The conversation on screen now, or null when there is none to read. */
  onScreen: () => ConversationOnScreen | null;
  standing: { get(): LockStanding; subscribe(listener: LockStandingListener): () => void };
  /** Whether the app is in front: only an active app reads what is on screen. */
  activity: AppActivity;
  /** Where a failed read is reported; a read that fails is never silent. */
  onFailed: (error: unknown) => void;
}

/** A read in flight: its target, and whether a later request was folded into it. */
interface Flight {
  messageId: string;
  through: number;
  covered: boolean;
}

/**
 * One per chat screen. `request()` stands in for every read the screen infers
 * from being on screen.
 */
export class OnScreenReader {
  private focused = false;
  /** Per conversation, the reads in flight. A settled one is removed. */
  private readonly flights = new Map<string, Flight[]>();
  /** A read was asked for while the lock stood or the app was not in front, and has not been sent. */
  private pending = false;
  /** The withheld read of this period has been logged. */
  private withheldLogged = false;
  private unsubscribe: (() => void) | null = null;
  private unsubscribeActivity: (() => void) | null = null;

  constructor(private readonly deps: OnScreenReaderDeps) {}

  /** The chat came in front: from here it hears the lock come down. */
  focus(): void {
    this.focused = true;
    this.unsubscribe?.();
    this.unsubscribe = this.deps.standing.subscribe((_previous, next) =>
      this.standingChanged(next),
    );
    this.unsubscribeActivity?.();
    this.unsubscribeActivity = this.deps.activity.subscribe(active => {
      if (active) this.release("active");
    });
  }

  /** The chat left the front (or unmounted): a read withheld meanwhile is not owed. */
  blur(): void {
    this.focused = false;
    this.pending = false;
    this.withheldLogged = false;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.unsubscribeActivity?.();
    this.unsubscribeActivity = null;
  }

  private verdict(): OnScreenReadVerdict {
    return onScreenReadVerdict({
      focused: this.focused,
      active: this.deps.activity.isActive(),
      standing: this.deps.standing.get(),
    });
  }

  /** The screen would mark itself read now. */
  request(): void {
    const verdict = this.verdict();
    if (verdict.allowed) {
      this.pending = false;
      this.send();
      return;
    }
    // Not being in front is not a lock period and owes nothing later.
    if (verdict.reason === "not_focused") return;
    this.pending = true;
    if (!this.withheldLogged) {
      this.withheldLogged = true;
      logger.debug("chat.read_withheld", { reason: verdict.reason });
    }
  }

  private standingChanged(next: LockStanding): void {
    if (!standingAllowsOnline(next)) return;
    this.release("unlocked");
  }

  /**
   * The lock came down or the app came back in front: a read withheld meanwhile is sent,
   * once, only when nothing else still withholds it (the app still away, the lock still up).
   */
  private release(why: "unlocked" | "active"): void {
    if (!this.verdict().allowed) return;
    this.withheldLogged = false;
    if (!this.pending) return;
    this.pending = false;
    logger.debug("chat.read_released", { why });
    this.send();
  }

  /**
   * The conversation is taken and its target read now, when the request was judged.
   * Focus, blur and the lock do not reach a read once it is sent: it was allowed when
   * it was asked for, as a read already running always was.
   */
  private send(): void {
    let chat: ConversationOnScreen | null;
    try {
      chat = this.deps.onScreen();
    } catch (err) {
      this.deps.onFailed(err);
      return;
    }
    if (chat === null) return;
    const bound = chat;
    bound
      .readTarget()
      .then(target => {
        if (target === null) return;
        const flights = this.flights.get(bound.key) ?? [];
        // MUTATION: the fold dropped — an open runs two transactions.
        // MUTATION: every conversation's flights searched — another room's read answers this one.
        // MUTATION: `f.through >= target.created_seq` — an older target folded into a read
        // that moves nothing (its message gone) stays unread.
        const covering = flights.find(
          f => f.through === target.created_seq && f.messageId === target.message_id,
        );
        if (covering) {
          covering.covered = true;
          return;
        }
        const flight: Flight = {
          messageId: target.message_id,
          through: target.created_seq,
          covered: false,
        };
        flights.push(flight);
        this.flights.set(bound.key, flights);
        void this.fly(bound, target, flight);
      })
      .catch(err => this.deps.onFailed(err));
  }

  /**
   * Run the read, then take the flight down whatever happened: a flight left behind
   * would answer every later request with a read that never comes.
   */
  private async fly(chat: ConversationOnScreen, target: ReadTarget, flight: Flight): Promise<void> {
    try {
      try {
        await chat.markAsRead(target);
      } catch (err) {
        this.deps.onFailed(err);
        // The requests folded into it are owed: on their own they would each have run.
        // Once more, through the same target — never the newest message at retry time,
        // which may have landed under the lock or after the chat left the front. A
        // second failure is reported and ends it.
        if (!flight.covered) return;
        try {
          await chat.markAsRead(target);
        } catch (again) {
          this.deps.onFailed(again);
        }
      }
    } finally {
      const flights = this.flights.get(chat.key);
      const rest = flights?.filter(f => f !== flight) ?? [];
      if (rest.length > 0) this.flights.set(chat.key, rest);
      else this.flights.delete(chat.key);
    }
  }
}
