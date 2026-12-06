/**
 * A device arriving in an existing account before its account is listed, as the
 * arrival screen reads it: a running QR link (the new
 * device's half) — which phase it is in, and the device and account it imported once it
 * did — or a typed 12-word phrase being imported and signed in (`words`).
 *
 * One fact for the places that draw the SAME arrival screen: the login screen's
 * link step and the typed phrase's step before the sign-in, and the admission
 * gate after it (`admissionCover`, `arrivalView`) — so the screen does not turn
 * into a blank cover or "Setting up your account…" at the sign-in. The link
 * session (`linkSessions.ts`) and the typed restore (`useAuthFlow`) write it;
 * it is kept apart from both so the gate, the permissions step and the trial
 * welcome read it without pulling in the link's crypto.
 *
 * A link is present only while it is receiving, importing, finishing (its other
 * phone approves it), or joined. A link that fell to an ordinary join, failed,
 * or waits for its sign-in to be tried again is no arrival: the join's own
 * screen, or the link step's, follows. A typed phrase is present from the
 * import until it fails, or — once signed in — until its account is no longer
 * the one signed in; past its sign-in it covers only a standing not read or not
 * decided yet, and the join's choice is its own screen. A joined link, and a
 * signed-in phrase, go when the account they name is no longer signed in (a
 * sign-out, a switch), so a later sign-in on this phone never reads them.
 */

import { useSyncExternalStore } from "react";

import { authStore } from "@/state/stores/authStore";
import type { LinkArrivalKind } from "@/shared/arrivalView";

export type { LinkArrivalKind };

export interface LinkArrival {
  kind: LinkArrivalKind;
  /** The device the link drew, once it was imported (null while receiving). */
  deviceId: string | null;
  /** The account the link imported, once it did. */
  userId: string | null;
}

let current: LinkArrival | null = null;
const listeners = new Set<() => void>();

function publish(next: LinkArrival | null): void {
  if (next?.userId) watchAccount();
  current = next;
  for (const l of [...listeners]) l();
}

export const linkArrivalStore = {
  get: (): LinkArrival | null => current,
  set: publish,
  subscribe(l: () => void): () => void {
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  },
};

// A joined link, or a signed-in phrase, belongs to the account it imported: once another account
// (or none) is signed in, it is no arrival of theirs. Never a link still importing — the auth
// store has not named its account yet. Watched from the first entry that names its account, not
// at import time: nothing here runs for a phone that never arrives.
let watching = false;
function watchAccount(): void {
  if (watching) return;
  watching = true;
  authStore.subscribe(auth => {
    if (
      (current?.kind === "joined" ||
        current?.kind === "words" ||
        current?.kind === "words-account") &&
      current.userId !== null &&
      auth.userId !== current.userId
    ) {
      publish(null);
    }
  });
}

/** A typed phrase's import starts: the arrival screen until it signs in, or fails. */
export function wordsArrivalStarted(): void {
  publish({ kind: "words", deviceId: null, userId: null });
}

const isWords = (a: LinkArrival | null): boolean =>
  a?.kind === "words" || a?.kind === "words-account";

/**
 * The server answered that the typed phrase has an account (`user.find-by-wallet`): the join's
 * title from here. None: the new account's signup follows, and this is no arrival.
 */
export function wordsArrivalLookedUp(accountFound: boolean): void {
  if (!isWords(current)) return;
  publish(accountFound ? { kind: "words-account", deviceId: null, userId: null } : null);
}

/** The typed phrase signed in to `userId` (null: it did not, and the arrival ends). */
export function wordsArrivalEnded(userId: string | null): void {
  if (!isWords(current)) return;
  publish(userId && current ? { ...current, userId } : null);
}

export function useLinkArrival(): LinkArrival | null {
  return useSyncExternalStore(
    linkArrivalStore.subscribe,
    linkArrivalStore.get,
    linkArrivalStore.get,
  );
}

/**
 * The standing read a member with nothing left to restore: the way in is over. A joined link or a
 * typed phrase is no arrival from here — a later stack (a rebuild whose standing is not read yet)
 * must not draw "Adding this phone" again.
 */
export function arrivalSettled(): void {
  if (current?.kind === "joined" || isWords(current)) publish(null);
}
