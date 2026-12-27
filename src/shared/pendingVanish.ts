/**
 * A duress (or N-wrong-PINs) Vanish that could not be SENT — kept until it
 * can be.
 *
 * A vanish is signed by this device against its roster as the server holds it
 * now, so with no connection it cannot even be made. Vanish must do what it
 * says: it is not quietly turned into "Forget this device" (the owner who
 * wants a phone wiped offline chooses Forget, and the setup screen says so).
 * Instead the intent is kept here, the app lock stays exactly as it was, and
 * the vanish runs by itself — signed, sent, and then the erase of every device
 * — as soon as this phone is back online (`usePendingVanishRetry`).
 *
 * THE TRADE-OFF, stated: until then everything stays on this phone, and this
 * entry records that a destruction was asked for — new information for a
 * forensic reader. It is kept in the phone store, encrypted at rest (a copy of
 * the app's files does not read it; code that runs as the app on a phone
 * unlocked since boot does). It holds only ids, is removed the moment the vanish
 * is sent, and goes with the account's storage when the erase runs.
 *
 * One entry at most: a vanish is for the account signed in, and a second
 * request replaces the first.
 */
import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";

export const PENDING_VANISH_KEY = "@anchat:pending-vanish:v1";

export interface PendingVanish {
  rootId: string;
  userId: string;
  armedAt: number;
}

/** Every write queues on one chain, so a disarm can never overwrite a newer arm. */
let chain: Promise<unknown> = Promise.resolve();
function serial<T>(work: () => Promise<T>): Promise<T> {
  const next = chain.then(work, work);
  chain = next.catch(() => undefined);
  return next;
}

export function armPendingVanish(v: PendingVanish): Promise<void> {
  return serial(() => phoneStorage.setItem(PENDING_VANISH_KEY, JSON.stringify(v)));
}

/** Removes the entry only if it is still the one for `rootId`. */
export function disarmPendingVanish(rootId: string): Promise<void> {
  return serial(async () => {
    const current = await readRaw();
    if (current && current.rootId === rootId) await phoneStorage.removeItem(PENDING_VANISH_KEY);
  });
}

export function readPendingVanish(): Promise<PendingVanish | null> {
  return serial(readRaw);
}

async function readRaw(): Promise<PendingVanish | null> {
  const raw = await phoneStorage.getItem(PENDING_VANISH_KEY);
  if (!raw) return null;
  const v = JSON.parse(raw) as Partial<PendingVanish>;
  if (typeof v.rootId !== "string" || typeof v.userId !== "string") {
    throw new Error("pendingVanish: the stored entry is malformed");
  }
  return { rootId: v.rootId, userId: v.userId, armedAt: Number(v.armedAt) || 0 };
}
