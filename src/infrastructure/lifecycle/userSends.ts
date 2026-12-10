/**
 * The sends the user started that are still on their way: from the tap (the message written,
 * its files sealed, its own copy owed) until the outbox has nothing of them left to send.
 *
 * Every step of a send needs the account's history: the row's ratchet state, its planned event,
 * an attachment's key. A screen turned off right after a tap closed the vault under it, and the
 * message waited for the unlock, or was not written at all. At a device lock the outbox guard
 * asks here (`userSendsInFlight`) and, when one is, holds the vault through the lock for it in
 * the background time the OS grants (`OutboxLifecycleGuard.holdThroughLock`).
 *
 * Two parts: the preparations (the tap's own work, `trackUserSend`), and the delivery after them
 * (`awaitingDelivery`), which ends when the outbox has no row left to send, none due, in flight
 * or backing off (`userSendsDelivered`).
 */

const preparing = new Set<Promise<unknown>>();
let awaitingDelivery = false;
const preparedListeners = new Set<() => void>();

/**
 * Track the tap's own work (`work`, the preparation that writes the message and queues its rows):
 * in flight until it settles, then its rows until the outbox has sent them. Returns `work`.
 */
export function trackUserSend<T>(work: Promise<T>): Promise<T> {
  let entry: Promise<unknown> | null = null;
  const done = (ok: boolean) => {
    // Forgotten meanwhile (the account's stack went): its rows are not this account's to wait for.
    if (!entry || !preparing.delete(entry)) return;
    if (ok) awaitingDelivery = true;
    // The last tap's work settled: whoever answers for delivery checks the outbox now, since its
    // rows may all have gone while the work still ran (no settle of the outbox follows).
    if (preparing.size === 0) for (const cb of [...preparedListeners]) cb();
  };
  const settled = work.then(
    () => done(true),
    () => done(false),
  );
  entry = settled;
  preparing.add(settled);
  return work;
}

/** Hear the last tap's work settle (none still running). Returns the unsubscribe. */
export function onUserSendsPrepared(cb: () => void): () => void {
  preparedListeners.add(cb);
  return () => {
    preparedListeners.delete(cb);
  };
}

/**
 * Forget every send: the account's stack goes (logout, a switch of account), and with it its
 * outbox. A tap still settling after this counts no more.
 */
export function resetUserSends(): void {
  preparing.clear();
  awaitingDelivery = false;
}

/** Whether a send the user started is still on its way (being prepared, or its rows to send). */
export function userSendsInFlight(): boolean {
  return preparing.size > 0 || awaitingDelivery;
}

/** Whether a tap's own work is still running. */
export function userSendsPreparing(): boolean {
  return preparing.size > 0;
}

/**
 * Settles when every preparation running now has, true; or false after `boundMs` (a timer that
 * runs only in background time the OS grants, which is where this is asked).
 */
export async function whenUserSendsPrepared(boundMs: number): Promise<boolean> {
  if (preparing.size === 0) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.all([...preparing]).then(() => true),
      new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(false), boundMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The outbox has nothing left to send: every row of the sends started so far is sent. */
export function userSendsDelivered(): void {
  awaitingDelivery = false;
}
