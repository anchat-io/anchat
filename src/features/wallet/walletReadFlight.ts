/**
 * One chain read in flight per chain and address (F18b).
 *
 * The wallet's chain data is read by several hook instances at once: the Wallet
 * tab stays mounted under a chain screen, the chain and token routes each run the
 * balance hook, and the NFT list runs on the chain screen and the profile. Two
 * kinds of asker, two rules:
 *
 *  - an EDGE (`"join"`: a focus, a foreground, a mount, a pause's end) asks for the
 *    chain as it is now; a read of the same chain and address already in flight
 *    answers that, so it is JOINED and no second request goes out;
 *  - a CHANGE (`"fresh"`: this device's own confirmed transfer, a new incoming
 *    transfer the activity read saw, the person's pull or Retry) says the chain
 *    moved, possibly after the read in flight was sent: that read may answer the
 *    state before the change. It gets ONE more read, issued after the one in
 *    flight settles; every change during the same flight shares that one
 *    follow-up — the rule `enqueueNftReconcile` applies to an INFLIGHT row.
 *
 * It is not a cache. The entry is dropped the moment the last read settles
 * (success or failure), so the next caller issues a fresh read: no staleness
 * window, no TTL, nothing to invalidate.
 */

export type WalletReadMode = "join" | "fresh";

interface Flight {
  promise: Promise<unknown>;
  /** The one read owed after this one, for the changes heard during it. */
  followUp: Promise<unknown> | null;
  startFollowUp: (() => void) | null;
}

const flights = new Map<string, Flight>();

function begin<T>(key: string, start: () => Promise<T>): Flight {
  const flight: Flight = { promise: Promise.resolve(), followUp: null, startFollowUp: null };
  let p: Promise<T>;
  try {
    p = start();
  } catch (err) {
    p = Promise.reject(err);
  }
  flight.promise = p.finally(() => {
    if (flights.get(key) !== flight) return;
    if (flight.startFollowUp) flight.startFollowUp();
    else flights.delete(key);
  });
  flights.set(key, flight);
  return flight;
}

/**
 * The read of `key`: a new one from `start` when none is in flight; otherwise the
 * one in flight (`"join"`), or the one follow-up owed after it (`"fresh"`).
 */
export function joinWalletRead<T>(
  key: string,
  start: () => Promise<T>,
  mode: WalletReadMode = "join",
): Promise<T> {
  const held = flights.get(key);
  if (!held) return begin(key, start).promise as Promise<T>;
  if (mode === "join") return held.promise as Promise<T>;
  if (!held.followUp) {
    held.followUp = new Promise<unknown>(resolve => {
      held.startFollowUp = () => resolve(begin(key, start).promise);
    });
  }
  return held.followUp as Promise<T>;
}

/** The key of a chain read: what is read, on which chain, for which address. */
export function walletReadKey(what: "balance" | "nfts", chain: string, address: string): string {
  return `${what}:${chain}:${address}`;
}

/** Reads in flight now (tests). */
export function walletReadsInFlight(): number {
  return flights.size;
}
