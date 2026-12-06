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
 * The lock is NOT modelled a second time here. The question "does the lock let
 * this account be shown as present" is `standingAllowsOnline` in presenceGate,
 * and this module reuses it as it is: `resolving` (the lock is not known yet)
 * is not permission, exactly as for presence.
 *
 * Not covered, on purpose: a read that is a USER action (the list's mark-read,
 * a reply) is not inferred from being on screen and does not pass through here.
 *
 * Pure of React and the SDK: ChatScreen supplies the transport, a spec drives
 * it with a store of its own.
 */

import { logger } from "@/infrastructure/logger";
import {
  standingAllowsOnline,
  type LockStanding,
  type LockStandingListener,
} from "@/shared/presenceGate";

/** "locked" and "resolving" are two facts: one is a lock that stands, the other is not knowing. */
type ReadWithheldReason = "not_focused" | "resolving" | "locked";

type OnScreenReadVerdict = { allowed: true } | { allowed: false; reason: ReadWithheldReason };

/** May a read inferred from the chat being on screen be sent now? `reason` names the first thing that says no. */
export function onScreenReadVerdict(input: {
  focused: boolean;
  standing: LockStanding;
}): OnScreenReadVerdict {
  if (!input.focused) return { allowed: false, reason: "not_focused" };
  if (standingAllowsOnline(input.standing)) return { allowed: true };
  return { allowed: false, reason: input.standing === "resolving" ? "resolving" : "locked" };
}

interface OnScreenReaderDeps {
  /** Marks the conversation now on screen as read. Rejects when it could not. */
  markAsRead: () => Promise<void>;
  standing: { get(): LockStanding; subscribe(listener: LockStandingListener): () => void };
  /** Where a failed read is reported; a read that fails is never silent. */
  onFailed: (error: unknown) => void;
}

/**
 * One per chat screen. `request()` stands in for every read the screen infers
 * from being on screen.
 */
export class OnScreenReader {
  private focused = false;
  /** A read was asked for while the lock stood and has not been sent. */
  private pending = false;
  /** The withheld read of this lock period has been logged. */
  private withheldLogged = false;
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly deps: OnScreenReaderDeps) {}

  /** The chat came in front: from here it hears the lock come down. */
  focus(): void {
    this.focused = true;
    this.unsubscribe?.();
    this.unsubscribe = this.deps.standing.subscribe((_previous, next) =>
      this.standingChanged(next),
    );
  }

  /** The chat left the front (or unmounted): a read withheld meanwhile is not owed. */
  blur(): void {
    this.focused = false;
    this.pending = false;
    this.withheldLogged = false;
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** The screen would mark itself read now. */
  request(): void {
    const verdict = onScreenReadVerdict({
      focused: this.focused,
      standing: this.deps.standing.get(),
    });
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
    this.withheldLogged = false;
    if (!this.pending) return;
    this.pending = false;
    logger.debug("chat.read_released", { standing: next });
    this.send();
  }

  private send(): void {
    this.deps.markAsRead().catch(err => this.deps.onFailed(err));
  }
}
