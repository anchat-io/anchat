/**
 * The one link the system opened the app with, held until the app may open it
 * (`features/links/openedLink.ts` decides, `OpenedLinkHost` opens).
 *
 * IN MEMORY ONLY, and on purpose: a phone seized before its account was made, or
 * after a teardown, must hold no trace on disk that a group link or a friend code
 * was ever opened on it. A restart forgets it. One slot: a newer link replaces
 * the one held.
 *
 * It is dropped by every teardown (`authStore.setLoggingOut`), the duress wipe
 * included, before anything of the teardown is drawn.
 */

/** A link the app opens: a public group by its slug, or a friend code. */
export type OpenedLink = { kind: "group"; slug: string } | { kind: "friend"; query: string };

/** How long a parked link waits for the app to be the person's: 30 minutes. */
export const HELD_LINK_MS = 30 * 60 * 1000;

export interface HeldLink {
  link: OpenedLink;
  heldAt: number;
  /** The signed-out notice was read: not shown again for this link. */
  told: boolean;
}

let held: HeldLink | null = null;
let expiry: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function clearExpiry(): void {
  if (expiry !== null) clearTimeout(expiry);
  expiry = null;
}

function emit(): void {
  for (const listener of listeners) listener();
}

export const openedLink = {
  get: (): HeldLink | null => held,
  /** A link the system opened the app with: held, replacing any held before it. */
  park: (link: OpenedLink, now: number = Date.now()): void => {
    held = { link, heldAt: now, told: false };
    // Gone when its time is up, whether or not anything renders: it is not kept
    // in memory longer than it may wait.
    clearExpiry();
    expiry = setTimeout(() => {
      expiry = null;
      openedLink.drop();
    }, HELD_LINK_MS);
    emit();
  },
  /** The host opens it: taken out, so it opens once. */
  take: (): OpenedLink | null => {
    if (held === null) return null;
    const link = held.link;
    held = null;
    clearExpiry();
    emit();
    return link;
  },
  /** Gone: not now, expired, or a teardown. */
  drop: (): void => {
    if (held === null) return;
    held = null;
    clearExpiry();
    emit();
  },
  /** The signed-out notice was read; the link stays held for the sign-in. */
  markTold: (): void => {
    if (held === null || held.told) return;
    held = { ...held, told: true };
    emit();
  },
  subscribe: (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
