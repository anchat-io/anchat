/**
 * The facts on which this account's primary tells its contacts what it shows
 * them of its wallets.
 *
 * A contact that answered is never asked again, so a change reaches it only by
 * an announce: its tier, its settings (Wallet Cloak), its addresses, a device
 * that became primary, and a contact that became active while the app runs
 * (a request accepted on either side — told now, not at the next
 * start). `announceWallets` tells only the contacts whose last answer differs
 * or is missing, so a fact that changed nothing for a contact tells it nothing.
 *
 * One place, so the wiring the composition root runs is the wiring a spec runs.
 *
 * A contact record is laid one transaction at a time, so a snapshot or a records pull
 * emits `CONTACTS_CHANGED` once per contact: each used to start a whole pass over every
 * active contact on the write lane. Those are COALESCED: one pass per
 * settle window, single flight (a contact laid during a pass runs ONE more pass after
 * it), and the coalescer is disposed with the other unsubscribers — at the infra's
 * teardown nothing is scheduled and no further pass starts.
 */

import type { ChangeHandler } from "@/infrastructure/db/changeEmitter";
import type { ChangePayload } from "@/infrastructure/db/types";
import { CONTACTS_CHANGED } from "@/infrastructure/records/recordProjections";
import { OWN_PRIMARY_MOVED } from "@/core/use-cases/deviceIdentity/reviewOwnRoster";

/** Why an announce ran, for its log line (`wallets.announced`). */
export type WalletAnnounceReason = "tier" | "settings" | "addresses" | "became-primary" | "contact";

interface Subscriber {
  on(topic: string, handler: ChangeHandler<ChangePayload>): () => void;
}

/**
 * How long a contact burst settles before its one pass: the presence coalescer's window
 * (`presenceCoalescer.ts`), long enough to fold a pull's per-record commits, short
 * against "a friend accepted while the app runs".
 */
export const CONTACT_ANNOUNCE_SETTLE_MS = 1_500;

interface AnnounceTimers {
  set: (fn: () => void, ms: number) => unknown;
  clear: (handle: unknown) => void;
}

const GLOBAL_TIMERS: AnnounceTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * One announce per settle window, single flight. `announce` may answer the pass's
 * promise (then a request during it is one rerun after it) or nothing (then the pass is
 * taken as started and done). After `dispose`, nothing is scheduled or run.
 */
function coalescedAnnounce(
  announce: (why: WalletAnnounceReason) => void | Promise<unknown>,
  why: WalletAnnounceReason,
  timers: AnnounceTimers,
  settleMs: number,
): { request: () => void; dispose: () => void } {
  let timer: unknown = null;
  let inFlight = false;
  let rerun = false;
  let disposed = false;
  const run = async (): Promise<void> => {
    inFlight = true;
    try {
      do {
        rerun = false;
        // A failed pass is the announce's own to say (`wallets.announce_failed`); the next
        // request runs a pass again.
        await Promise.resolve(announce(why)).catch(() => undefined);
      } while (rerun && !disposed);
    } finally {
      inFlight = false;
    }
  };
  return {
    request() {
      if (disposed) return;
      if (inFlight) {
        rerun = true;
        return;
      }
      if (timer !== null) return;
      timer = timers.set(() => {
        timer = null;
        if (disposed) return;
        void run();
      }, settleMs);
    },
    dispose() {
      disposed = true;
      rerun = false;
      if (timer !== null) timers.clear(timer);
      timer = null;
    },
  };
}

/**
 * Subscribe `announce` to every fact that can change what a contact is owed.
 * Returns the unsubscribers. The start announce is the caller's: it runs once,
 * for a change made while the app was not running.
 */
export function onWalletAnnounceFacts(
  emitter: Subscriber,
  selfUserId: string,
  announce: (why: WalletAnnounceReason) => void | Promise<unknown>,
  opts: { timers?: AnnounceTimers; settleMs?: number } = {},
): Array<() => void> {
  const contacts = coalescedAnnounce(
    announce,
    "contact",
    opts.timers ?? GLOBAL_TIMERS,
    opts.settleMs ?? CONTACT_ANNOUNCE_SETTLE_MS,
  );
  return [
    emitter.on("subscription_changed", payload => {
      if (payload?.userId === selfUserId) announce("tier");
    }),
    emitter.on(`user_settings_changed:${selfUserId}`, () => announce("settings")),
    emitter.on("wallets_changed", payload => {
      if (payload?.userId === selfUserId) announce("addresses");
    }),
    // The primary is the one device that answers, so one that BECOMES
    // primary (the old one lost or removed) tells its contacts what it shows them,
    // compared with what THIS device last sent (nothing, for a device never primary).
    emitter.on(OWN_PRIMARY_MOVED, () => announce("became-primary")),
    // Emitted after the commit that lays a contact record (`projectRecord`), on the
    // requester's side and the accepter's. A change that is not a new active contact
    // tells nobody (`wallet_answers_sent` already matches).
    // MUTATION: not subscribed — a friend accepted while the app runs has no address
    // in the picker until the next start or a pull.
    // MUTATION: not coalesced — a pull that lays N contacts runs N passes.
    emitter.on(CONTACTS_CHANGED, () => contacts.request()),
    // Disposed with the listeners: nothing scheduled outlives the infra.
    // MUTATION: not disposed — a pass starts on a database being torn down.
    () => contacts.dispose(),
  ];
}
