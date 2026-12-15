/**
 * When the send picker's friend list is read again, apart from React so
 * a spec runs the same wiring the hook runs (`useFriendWallets`).
 *
 * The list is two facts joined: who is a friend (a users row, an accepted DIRECT
 * chat, a contact record) and what address each friend's answer gave (`wallets`).
 * Either can land after the other, so the list is read again on each:
 *
 *   - `wallets_changed`: at once, through the write connection (the read
 *     connection lags a just-committed write);
 *   - `contacts_changed`, `conversations_changed`, `users_changed`, `doors_changed`:
 *     coalesced, one read per burst (a snapshot or a records pull emits one per row), fresh too.
 *
 * Reads overlap (a mount read, an event's, the sheet opening), and a read on the
 * lagging connection can finish after a fresher one: the latest read started wins,
 * an older one finishing later is dropped.
 *
 * The mount's ask of the contacts reaches the delivery plane's doors, which exist
 * only once the relations are wired (the device admitted, its mailbox registered):
 * asked at launch it failed `relations-not-wired` and was never asked again. It
 * waits for that fact (`whenRelationsWired`) instead.
 */

import type { ChangeHandler } from "@/infrastructure/db/changeEmitter";
import type { ChangePayload } from "@/infrastructure/db/types";
import { CONTACTS_CHANGED } from "@/infrastructure/records/recordProjections";
import { WALLETS_CHANGED } from "@/core/use-cases/wallets/contactWallets";
import { DOORS_CHANGED } from "@/infrastructure/delivery/doorKeeper";
import type { FriendWalletRow } from "./friendRows";

interface Subscriber {
  on(topic: string, handler: ChangeHandler<ChangePayload>): () => void;
}

interface ReadTimers {
  set: (fn: () => void, ms: number) => unknown;
  clear: (handle: unknown) => void;
}

const GLOBAL_TIMERS: ReadTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * How long a burst of friend-row changes settles before its one read: long enough
 * to fold a pull's per-record commits, short against a friend accepted while the
 * picker is on screen.
 */
export const FRIEND_ROWS_SETTLE_MS = 250;

/**
 * The topics that change who is a friend, how a friend is shown, or whether a friend may
 * receive a send (a door handed over or recorded closed: `recipientStanding.ts`).
 */
// MUTATION: DOORS_CHANGED not listed — a friend who returns stays unreachable until a reload.
export const FRIEND_ROW_TOPICS = [
  CONTACTS_CHANGED,
  "conversations_changed",
  "users_changed",
  DOORS_CHANGED,
];

export interface FriendWalletsWatchDeps {
  emitter: Subscriber;
  /** One read of the list; `fresh` reads through the write connection. */
  load: (fresh: boolean) => Promise<FriendWalletRow[]>;
  publish: (rows: FriendWalletRow[]) => void;
  fail: (err: unknown) => void;
  /** Every read that ends, landed or dropped (the hook's `loading`). */
  settled?: () => void;
  timers?: ReadTimers;
  settleMs?: number;
}

export interface FriendWalletsWatch {
  read: (fresh: boolean) => Promise<void>;
  dispose: () => void;
}

export function watchFriendWallets(deps: FriendWalletsWatchDeps): FriendWalletsWatch {
  const timers = deps.timers ?? GLOBAL_TIMERS;
  const settleMs = deps.settleMs ?? FRIEND_ROWS_SETTLE_MS;
  let started = 0;
  let landed = 0;
  let disposed = false;
  let burst: unknown = null;

  const read = async (fresh: boolean): Promise<void> => {
    if (disposed) return;
    const mine = ++started;
    try {
      const rows = await deps.load(fresh);
      // MUTATION (1416-A1): no guard — a lagging read landing late overwrites a fresher list.
      if (disposed || mine < landed) return;
      landed = mine;
      deps.publish(rows);
    } catch (err) {
      if (disposed || mine < landed) return;
      landed = mine;
      deps.fail(err);
    } finally {
      if (!disposed) deps.settled?.();
    }
  };

  const requestBurstRead = (): void => {
    if (disposed || burst !== null) return;
    // MUTATION (1416-A1): a read per emit — a pull laying N contacts reads the list N times.
    burst = timers.set(() => {
      burst = null;
      void read(true);
    }, settleMs);
  };

  const offs = [
    // MUTATION: `read(false)` — the read connection has not seen the answer just stored.
    deps.emitter.on(WALLETS_CHANGED, () => void read(true)),
    // MUTATION: not subscribed — a friend row landing after the address stays unlisted.
    ...FRIEND_ROW_TOPICS.map(topic => deps.emitter.on(topic, requestBurstRead)),
  ];

  return {
    read,
    dispose() {
      disposed = true;
      for (const off of offs) off();
      if (burst !== null) timers.clear(burst);
      burst = null;
    },
  };
}

/**
 * Ask once the relations are wired, never before (they throw `RelationsNotWiredError`
 * until then). Settled false (the stack torn down first) or disposed: nothing is asked.
 * Returns the disposer.
 */
export function askWhenRelationsWired(deps: {
  whenRelationsWired: () => Promise<boolean>;
  ask: () => Promise<void>;
  failed: (err: unknown) => void;
}): () => void {
  let disposed = false;
  // MUTATION: `deps.ask()` at once — at launch it fails relations-not-wired, never asked again.
  void deps.whenRelationsWired().then(wired => {
    if (!wired || disposed) return;
    deps.ask().catch(deps.failed);
  });
  return () => {
    disposed = true;
  };
}
