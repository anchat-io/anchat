import {
  MAILBOX_CATCHING_UP,
  MAILBOX_ORIGIN,
  mailboxCatchingUpNow,
} from "@/infrastructure/delivery/mailboxCatchUp";
import type { ChangeHandler } from "@/infrastructure/db/changeEmitter";

interface CatchUpEmitter {
  on<P>(topic: string, handler: ChangeHandler<P>): () => void;
}

/**
 * A list-level re-read held while the mailbox catches up: the mailbox's own changes
 * (`MAILBOX_ORIGIN`) only mark it owed, and it runs once, with no payload, when the catch-up ends
 * (`MAILBOX_CATCHING_UP {active:false}`), so a long catch-up never replays its backlog on the
 * list. Outside a catch-up, and for any other origin (a person's own act), it runs at once.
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
  const off = emitter.on<{ active?: boolean }>(MAILBOX_CATCHING_UP, p => {
    if (p?.active === true || !owed) return;
    owed = false;
    handler();
  });
  const held: ChangeHandler<P> = (payload, origin) => {
    if (origin === MAILBOX_ORIGIN && mailboxCatchingUpNow(emitter)) {
      owed = true;
      return;
    }
    handler(payload);
  };
  return { handler: held, off };
}
