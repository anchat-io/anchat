/**
 * Which join requests on screen are still waiting for the requester's card.
 *
 * An admin sees a join request the moment its row lands; the requester's card (name and avatar)
 * follows it by device mail, usually a second or two later. Until then the row has nothing to
 * draw but the placeholder, which read as a nameless stranger ("User") and then changed under the
 * admin's eyes. While the card is EXPECTED the row says it is loading instead; when it lands the
 * name and avatar show at once (the list re-reads on `users_changed`); and when it has not come
 * after `REQUESTER_CARD_WAIT_MS` the row falls back to the placeholder, which stays the honest
 * answer for a card that is not coming.
 *
 * Expected means all of: no name of the requester is known (a name already held is drawn, never
 * hidden behind a spinner), the account has not vanished, its row holds no profile because no key
 * for it has arrived yet (`STUB_PROFILE_STATE`, the state a requester's stub is written with) or
 * the server held none when asked (`profile-not-published`: a first publish may land a moment
 * later), and this process first drew that request less than the wait ago. Any other named state
 * (a profile refused) is not waited for: it is drawn by its name at once. Counted from the
 * first time THIS process drew the request, not from the request's own time: an admin who comes
 * online hours later receives the card with the request, and is owed the same short wait.
 *
 * In memory only, for the account signed in (`drawnJoinRequests`): bounded, forgotten when
 * another account draws and when the account's stack is torn down. A restart draws the
 * placeholder at most one wait later.
 */
import { useEffect, useState } from "react";

import { STUB_PROFILE_STATE } from "@/data/repositories/userStub";
import { isDeletedUser, knownPeerName } from "@/shared/formatters/userDisplay";
import { joinRequestKey } from "@/shared/requestKeys";
import { drawnAt } from "@/shared/drawnJoinRequests";
import type { IncomingJoinRequest } from "./useMessageRequests";

/** How long a request's card is waited for before the row says the placeholder. */
export const REQUESTER_CARD_WAIT_MS = 15_000;

/** One request as the hook judges it. */
export interface RequesterCardRow {
  /** Which ask it is (`joinRequestKey`). */
  key: string;
  profileState: string | null | undefined;
  /** A name of the requester is held already (`knownPeerName`). */
  nameKnown: boolean;
  /** The requester's account vanished. */
  deleted: boolean;
}

/** An incoming join request as the hook judges it: the one projection both lists use. */
export function requesterCardRowOf(r: IncomingJoinRequest): RequesterCardRow {
  const user = {
    display_name: r.requester_display_name,
    username: r.requester_username,
    handle_verified_for: r.requester_handle_verified_for,
  };
  return {
    key: joinRequestKey(r.conversation_id, r.requester_user_id, r.join_mark),
    profileState: r.requester_profile_state,
    nameKnown: knownPeerName(user) !== null,
    deleted: isDeletedUser(user),
  };
}

/**
 * The states a card is still waited for in: no key for the profile yet (the stub's), and no
 * profile on the server yet — a new account's first publish may land moments after its request.
 */
const CARD_ON_ITS_WAY: ReadonlySet<string> = new Set([STUB_PROFILE_STATE, "profile-not-published"]);

/** Whether a row waits for a card at all, whatever the time. */
function waitsForCard(row: RequesterCardRow): boolean {
  // MUTATION: the name not consulted — a requester already known is hidden behind "Loading…".
  // MUTATION: the stub's state alone — a requester read before their publish shows "User" at once.
  return (
    !row.nameKnown &&
    !row.deleted &&
    typeof row.profileState === "string" &&
    CARD_ON_ITS_WAY.has(row.profileState)
  );
}

/**
 * Whether the card of a request first drawn at `firstDrawnAt` is still expected at `now`. Pure:
 * the hook and the specs share it.
 */
export function requesterCardExpected(
  row: RequesterCardRow,
  firstDrawnAt: number,
  now: number,
): boolean {
  return waitsForCard(row) && now - firstDrawnAt < REQUESTER_CARD_WAIT_MS;
}

/**
 * Wake the list when the earliest wait ends: `setNow` is handed at least `nextEnd`, so a timer
 * that fires a moment early (timers are not exact) still ends that wait instead of leaving the
 * spinner up. Returns the cleanup that cancels it.
 * MUTATION: `setNow(Date.now())` — fired a millisecond early, the spinner stays for good.
 */
export function wakeWhenWaitEnds(
  nextEnd: number,
  setNow: (now: number) => void,
  now: () => number = Date.now,
): () => void {
  const timer = setTimeout(() => setNow(Math.max(now(), nextEnd)), Math.max(0, nextEnd - now()));
  return () => clearTimeout(timer);
}

/**
 * The keys of the requests whose card is still expected, for `accountId`. Re-renders once when
 * the earliest of them runs out, so a card that never comes turns into the placeholder by itself.
 */
export function useRequesterCardsExpected(
  accountId: string | null | undefined,
  rows: readonly RequesterCardRow[],
): ReadonlySet<string> {
  const [now, setNow] = useState(() => Date.now());
  const expected = new Set<string>();
  let nextEnd: number | null = null;
  for (const row of rows) {
    if (!waitsForCard(row)) continue;
    const at = drawnAt(accountId, row.key, Date.now());
    if (!requesterCardExpected(row, at, now)) continue;
    expected.add(row.key);
    const end = at + REQUESTER_CARD_WAIT_MS;
    if (nextEnd === null || end < nextEnd) nextEnd = end;
  }
  useEffect(() => {
    if (nextEnd === null) return;
    return wakeWhenWaitEnds(nextEnd, setNow);
  }, [nextEnd]);
  return expected;
}
