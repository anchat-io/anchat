import {
  MAILBOX_LISTS_HELD,
  MAILBOX_ORIGIN,
  mailboxListsHeldNow,
} from "@/infrastructure/delivery/mailboxCatchUp";
import type { ChangeHandler } from "@/infrastructure/db/changeEmitter";

interface CatchUpEmitter {
  on<P>(topic: string, handler: ChangeHandler<P>): () => void;
}

/**
 * A list-level re-read held while the mailbox catches up or settles a page
 * (`MAILBOX_LISTS_HELD`): the mailbox's own changes (`MAILBOX_ORIGIN`) only mark it owed, and it
 * runs once, with no payload, when the hold ends, so neither a long catch-up nor a one-page
 * backlog replays its deposits on the list. Outside a catch-up, and for any other origin (a person's own act), it runs at once.
 * Nothing held: nothing runs at the end. No timers.
 *
 * Answers the handler to subscribe and the unsubscribe of the catch-up's end.
 * Pure over the emitter; `hold-while-catching-up.test.ts`.
 * MUTATION: every origin held — a mute made during a catch-up waits for its end.
 * MUTATION: not run at the end — the list shows the state from before the catch-up.
 */
export function holdWhileCatchingUp<P>(
  emitter: CatchUpEmitter,
  handler: (payload?: P) => void,
): { handler: ChangeHandler<P>; off: () => void } {
  let owed = false;
  const off = emitter.on<{ active?: boolean }>(MAILBOX_LISTS_HELD, p => {
    if (p?.active === true || !owed) return;
    owed = false;
    handler();
  });
  const held: ChangeHandler<P> = (payload, origin) => {
    if (origin === MAILBOX_ORIGIN && mailboxListsHeldNow(emitter)) {
      owed = true;
      return;
    }
    handler(payload);
  };
  return { handler: held, off };
}
