/**
 * What the header's "Updating…" stands for: the account sync's replay (`sync_replay_active`) OR the mailbox catching up (`MAILBOX_CATCHING_UP`). Two
 * facts, one label: each is tracked apart and the label stands while either does.
 *
 * `watchUpdating` tells `onChange` the joined value, at once with what stands now (the mailbox's
 * fact is read as it stands, `mailboxCatchingUpNow`; a replay in flight is learned at its next
 * signal, as before), then on every change of it. The header keeps its own show-debounce, so a
 * short pull or a small sync never flashes the label.
 */
import {
  MAILBOX_CATCHING_UP,
  mailboxCatchingUpNow,
} from "@/infrastructure/delivery/mailboxCatchUp";

interface UpdatingEmitter {
  on<P = unknown>(topic: string, handler: (payload: P | undefined) => void): () => void;
}

export const SYNC_REPLAY_ACTIVE = "sync_replay_active";

export function watchUpdating(
  emitter: UpdatingEmitter | null,
  onChange: (updating: boolean) => void,
): () => void {
  // No infra (before it is built, once it is torn down): nothing is updating, said at once, so a
  // label raised by the last account's stack does not stand over the next screen.
  // MUTATION: not said — "Updating…" left up after a teardown mid catch-up.
  if (emitter === null) {
    onChange(false);
    return () => undefined;
  }
  let replay = false;
  let mailbox = mailboxCatchingUpNow(emitter);
  let said = replay || mailbox;
  onChange(said);
  const judge = () => {
    const next = replay || mailbox;
    if (next === said) return;
    said = next;
    onChange(next);
  };
  const offReplay = emitter.on<{ active?: boolean }>(SYNC_REPLAY_ACTIVE, p => {
    replay = Boolean(p?.active);
    judge();
  });
  // MUTATION: not listened to — a mailbox backlog read for minutes with nothing on screen.
  const offMailbox = emitter.on<{ active?: boolean }>(MAILBOX_CATCHING_UP, p => {
    mailbox = p?.active === true;
    judge();
  });
  return () => {
    offReplay();
    offMailbox();
  };
}
