/**
 * What a user lookup may ask.
 *
 * `user.search` used to answer an empty query with the 50 newest accounts, avatar
 * keys included, and a part of a name with everyone it was part of. A stranger is
 * now found by their EXACT username (any case) or by a pair code, through
 * the private lookup (`privateLookup.ts`), and by nothing else: part of a name is looked for on the device,
 * among the people it already knows. The answer is a bare `user_id` — the
 * searcher typed the name, so it needs no echo; the card with a name and an
 * avatar comes when the request is accepted and a grant arrives. The server
 * refuses an empty or blank query by name (`VALIDATION_FAILED`, reason
 * `query_too_short`), charges every other query to the caller's lookup budget,
 * and the client never sends an empty one: there is no browse list, only a box
 * that is searched once something is typed.
 *
 * The length is stated once here and once on the server
 * (`oramahost.MinUserSearchQueryLength`); a spec holds the two equal.
 */
export const MIN_USER_SEARCH_QUERY_LENGTH = 1;

/**
 * The username a typed query names, or `null` when there is nothing to search:
 * spaces around it are ignored and so is one leading `@`, the way a handle is
 * written (the server strips both too, `oramahost.UserSearchQuery`). Length
 * counts characters, not UTF-16 units, as the server does.
 */
export function searchableUserQuery(raw: string): string | null {
  const query = raw.trim().replace(/^@/, "").trim();
  return [...query].length >= MIN_USER_SEARCH_QUERY_LENGTH ? query : null;
}

/** What the empty list says before anything searchable is typed. */
export const USER_SEARCH_HINT = "Type their exact username (like @maria) or an invite code";

/**
 * What the server reads a typed text as: a username when it has
 * a username's shape (`oramahost.NormalizeUsername`: a letter, then letters,
 * digits or `_`, at most 32), a pair code when it has a code's shape
 * (`oramahost.IsPairCodeShape`: 6 symbols of A-Z without I and O and 2-9, case
 * ignored, no `@`), BOTH when it has both (`abc234`), neither otherwise. One
 * call asks every reading the text has, so the empty result has to say which
 * were asked: "no one has the username" of a code that was searched is a
 * different fact from "no one has that code".
 */
const USERNAME_SHAPE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const PAIR_CODE_SHAPE = /^[A-HJ-NP-Z2-9]{6}$/;

export function searchedAsUsername(raw: string): boolean {
  const name = searchableUserQuery(raw);
  return name !== null && USERNAME_SHAPE.test(name);
}

export function searchedAsPairCode(raw: string): boolean {
  return PAIR_CODE_SHAPE.test(raw.trim().toUpperCase());
}

/** What the list says after a search found no one: the username as it was typed. */
export function noOneHasUsernameText(query: string): string {
  return `No one has the username "${searchableUserQuery(query) ?? query.trim()}"`;
}

/** What the list says after a search of a pair code found no one. */
export function noOneHasCodeText(query: string): string {
  return `No one has the invite code "${query.trim()}"`;
}

/** What the list says after a text that is both a username and a code found no one. */
export function noOneHasUsernameOrCodeText(query: string): string {
  return `No one has the username or invite code "${searchableUserQuery(query) ?? query.trim()}"`;
}

/** The "no one" text for what was asked: the username, the code, or both readings. */
export function noOneFoundText(query: string): string {
  const asCode = searchedAsPairCode(query);
  if (!asCode) return noOneHasUsernameText(query);
  return searchedAsUsername(query) ? noOneHasUsernameOrCodeText(query) : noOneHasCodeText(query);
}

/** What the list says when a searchable name is typed and no search for it was sent yet. */
export function pressSearchText(query: string): string {
  return `Press Search to find "${searchableUserQuery(query) ?? query.trim()}"`;
}

/** Which of the four things an empty list can say, and the text to say it with. */
type UserSearchEmpty =
  | { kind: "hint"; text: string }
  | { kind: "ready"; text: string }
  | { kind: "none-found"; text: string }
  | { kind: "failed"; text: string };

/**
 * The empty state of the Add friends list. Four facts, four states, never one
 * for another: nothing searchable typed, a name typed
 * that no search has answered yet, a search that was sent and found no one, and a
 * search that did not happen — over the lookup budget, offline, a failure —
 * which must never read as "no one". `answeredQuery` is the query of the last
 * lookup that was sent and answered, or `null` (typing, or a new search, clears
 * it); `failure` is the user-facing text of the search's error, or `null`.
 */
export function userSearchEmptyState(
  typedQuery: string,
  answeredQuery: string | null,
  failure: string | null,
): UserSearchEmpty {
  const typed = searchableUserQuery(typedQuery);
  if (typed === null) return { kind: "hint", text: USER_SEARCH_HINT };
  if (failure !== null) return { kind: "failed", text: failure };
  if (answeredQuery !== typed) return { kind: "ready", text: pressSearchText(typedQuery) };
  return { kind: "none-found", text: noOneFoundText(typedQuery) };
}

/**
 * What this account already is to an account the add-friend search found
 *a friend, someone it asked, or someone who asked it. Such an
 * account used to be left out of the result, so a lookup that found it drew
 * "No one has the username…" about someone the user already has a chat or a
 * request with. It is listed now, with its line, and cannot be selected: there
 * is no chat to start and no second request to send.
 */
export type FoundRelation = "active" | "requested-in" | "requested-out";

/** The line under a found account this account already has something with. */
export const FOUND_RELATION_NOTE: Record<FoundRelation, string> = {
  active: "Already in your chats",
  "requested-in": "Wants to chat with you",
  "requested-out": "Request sent. Waiting for them to accept",
};

/**
 * Who the add-friend search never shows, and who it shows as already related.
 * The ONE place that decides both, so the two can never overlap and the two
 * hosts of the search can never disagree.
 *
 * Never shown, found or not (the result is "No one has…"): this account
 * itself, and a block in either direction. A block never appears in the
 * add-friend search, and it wins over everything else the pair has: a blocked
 * friend is not shown as a friend.
 *
 * Shown as found, with a line: friends, the requests this account sent, the
 * requests it received. One account, one relation: a chat before a request,
 * and a request they sent before one this account sent (crossed requests
 * become a chat).
 */
export function addFriendSearchRule(input: {
  selfUserId: string | null;
  blockedUserIds: readonly string[];
  blockedByUserIds: readonly string[];
  friendUserIds: readonly string[];
  requestedInUserIds: readonly string[];
  requestedOutUserIds: readonly string[];
}): { excludedUserIds: string[]; relations: ReadonlyMap<string, FoundRelation> } {
  const excluded = new Set<string>();
  if (input.selfUserId) excluded.add(input.selfUserId);
  for (const id of input.blockedUserIds) excluded.add(id);
  for (const id of input.blockedByUserIds) excluded.add(id);

  const relations = new Map<string, FoundRelation>();
  // Weakest first: each later fact replaces an earlier one of the same account.
  const layers: [readonly string[], FoundRelation][] = [
    [input.requestedOutUserIds, "requested-out"],
    [input.requestedInUserIds, "requested-in"],
    [input.friendUserIds, "active"],
  ];
  for (const [ids, relation] of layers) {
    for (const id of ids) if (!excluded.has(id)) relations.set(id, relation);
  }
  return { excludedUserIds: [...excluded], relations };
}

/**
 * The line under a found account: what it already is to this account. A
 * stranger's row has no line. It used to say "Name appears when they accept"; it was taken out: a person found by the
 * name they were searched by needs no telling that a name is coming.
 */
export function foundRowNote(relation: FoundRelation | undefined): string | null {
  return relation ? FOUND_RELATION_NOTE[relation] : null;
}
