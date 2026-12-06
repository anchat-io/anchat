/**
 * The permission step's "shown once" latch, per account.
 *
 * It lives here, outside React, because the step is drawn under AuthProvider's
 * gate: a cover (the arrival screen, a rebuild, the teardown gate) unmounts the
 * tree that holds `usePermSetupGate`, and a latch in component state came back
 * empty on the remount — the cards decided again, and a step whose prompts were
 * all granted closed itself without Continue.
 *
 * Set the first time the step shows for an account (`nextShownLatch`), kept
 * across any unmount, and cleared only when that account is no longer the one
 * signed in: signed out, or another account's root signed in (`clearsLatch`). A
 * status between (`loading`, `pending_encryption` during a rebuild of the stack)
 * is the same account still: the latch stands. Watched from the first latch, as `linkArrival.ts` does: nothing
 * here runs for a phone that never shows the step.
 */

import { useSyncExternalStore } from "react";

import { authStore } from "@/state/stores/authStore";
import { nextShownLatch, type ShownLatch } from "./permSetupDecision";

const EMPTY: ShownLatch = { rootId: null };

let current: ShownLatch = EMPTY;
const listeners = new Set<() => void>();

function publish(next: ShownLatch): void {
  if (next === current) return;
  current = next;
  for (const l of [...listeners]) l();
}

let watching = false;
function watchAccount(): void {
  if (watching) return;
  watching = true;
  authStore.subscribe(auth => {
    if (clearsLatch(current, auth)) publish(EMPTY);
  });
}

/**
 * Whether the auth state ends the latch: signed out, or another root signed in. Any other status
 * (a restore, a rebuild's `pending_encryption`) with no root, or the same root, keeps it.
 * MUTATION: any status but `authenticated` clears — a rebuild under the step reopens the
 *   cards' verdict, and the step closes without Continue.
 */
export function clearsLatch(
  latch: ShownLatch,
  auth: { status: string; rootId?: string | null },
): boolean {
  if (latch.rootId === null) return false;
  if (auth.status === "unauthenticated") return true;
  return auth.rootId != null && auth.rootId !== latch.rootId;
}

export const shownLatchStore = {
  get: (): ShownLatch => current,
  /** The verdict for `rootId` said show (`shown`), or not: the latch after it. */
  record(rootId: string | null, shown: boolean): void {
    const next = nextShownLatch(current, rootId, shown);
    if (next !== current) watchAccount();
    publish(next);
  },
  subscribe(l: () => void): () => void {
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  },
};

export function useShownLatch(): ShownLatch {
  return useSyncExternalStore(shownLatchStore.subscribe, shownLatchStore.get, shownLatchStore.get);
}
