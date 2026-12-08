/**
 * userDisplay — the SINGLE source of truth for how a user's name renders,
 * including vanished (deleted) accounts.
 *
 * When a user vanishes (account-vanish serverless), their `users` row is
 * ghosted, not deleted: on the OWNER's server DB the username tag is cleared
 * and the profile row deleted; on every PEER device `account.purged` (live) or
 * `users.reconcile` (at boot) sets `username = "[deleted]"`, `display_name = null`,
 * avatar null. Their DM, messages, reactions, receipts and call rows stay
 * behind (kept history). Without a single formatter each render
 * site invented its own fallback — the user saw a MIX of "Unknown",
 * "[deleted]", "Deleted User" and "Deleted Account" for the same vanished
 * person. This unifies all of them to ONE label + lets avatars show a ghost.
 *
 * Detection keys on the USERNAME marker (present in almost every projection),
 * NOT on is_active — a not-yet-finalized onboarding user is is_active=0 but is
 * NOT deleted, and the vanish wire doesn't even send is_active to peers. The
 * two canonical vanish markers are the wire `"[deleted]"` and the server-DB
 * `deleted_<uuid>` prefix; `deleted_at` covers rows read with that column.
 */

export const DELETED_ACCOUNT_LABEL = "Deleted Account";

/** True when this username belongs to a vanished (deleted) account. */
function isDeletedUsername(username?: string | null): boolean {
  if (!username) return false;
  return username === "[deleted]" || username.startsWith("deleted_");
}

/**
 * True when the given user row/profile is a vanished account. Accepts any
 * shape that carries `username` and optionally `deleted_at` — the render sites
 * project users in several shapes.
 */
export function isDeletedUser(
  user?: { username?: string | null; deleted_at?: string | null } | null,
): boolean {
  if (!user) return false;
  if (user.deleted_at != null) return true;
  return isDeletedUsername(user.username);
}

/**
 * The `@handle` to draw for an account, or null when none may be drawn.
 *
 * The `username` inside a profile blob is the owner's CLAIM:
 * it is a handle only once `verifyHandle` confirmed it (its private tag equals the
 * one the account's door states), which
 * stamps `handle_verified_for` with the username it confirmed. Until then — a
 * mismatch, a refusal, no answer yet — the UI shows the display name alone
 * (`username-unverified`), and this is the one place every `@name` of another
 * person goes through. A vanished account has no handle.
 */
export function verifiedHandle(
  user?: {
    username?: string | null;
    handle_verified_for?: string | null;
    deleted_at?: string | null;
  } | null,
): string | null {
  if (!user || isDeletedUser(user)) return null;
  if (!user.username || user.handle_verified_for !== user.username) return null;
  return `@${user.username}`;
}

/**
 * True only when the row HOLDS a profile: a version was
 * applied and no named state says otherwise. A stub, a row whose key is missing
 * or stale-without-a-copy, and a projection that did not select the columns all
 * read as NOT holding one — an unknown flag must never read as off, so
 * the readers that act on a peer's flags (member lists hiding Ghost Trail
 * members, mention suggestions, the chat list status) draw only members for
 * whom this is true.
 */
export function holdsProfile(
  user?: { profile_state?: string | null; profile_version?: number | null } | null,
): boolean {
  if (!user) return false;
  return user.profile_state === null && typeof user.profile_version === "number";
}

/**
 * What a row WITHOUT a profile says in place of a name. The
 * named state, not "Unknown": "Unknown" read as "this person has no name" when the
 * truth was "their profile has not reached this device yet" (seen on
 * phones) — two facts, two texts. A row with no state and no profile is just a
 * person this device has only an id for: "User".
 */
export function profilePlaceholder(state?: string | null, inGroup = false): string {
  switch (state) {
    case "profile-grant-missing":
      // Only a device of the profile's owner hands its key over, so this can last for as
      // long as that owner has no device online: the text promises nothing. In a
      // group the person is a member; anywhere else this device has only an id for them.
      return inGroup ? "Group member" : "User";
    case "profile-from-sibling":
      // A sibling device's last read that held no name: nothing to draw but who they are.
      return inGroup ? "Group member" : "User";
    case "profile-key-stale":
      // The key for the newer profile reaches a co-member when its owner next acts, which has
      // no bound under Ghost Trail: the text promises nothing, as for a key on its way.
      // MUTATION: a waiting text brought back — a promise of a profile that may not come.
      return inGroup ? "Group member" : "User";
    case "profile-not-published":
      // The server held no profile when this device asked: one server answer, also true in the
      // moment before a new account's first publish lands, so it says nothing about the person
      // — the neutral placeholder, as for a key on its way.
      // MUTATION: a sentence about the person — "hasn't set up a profile" on someone who has.
      return inGroup ? "Group member" : "User";
    case undefined:
    case null:
      return "User";
    default:
      // signer-unknown, signature-invalid, decrypt-failed, malformed, rolled-back,
      // unsupported-suite, no_shared_conversation: the profile exists and cannot be shown.
      return "Profile unavailable";
  }
}

/**
 * The name of someone who ASKED to message this account, where nothing may be
 * known yet: their display name, else their verified handle, else the named
 * state of their missing profile — never "Unknown".
 */
export function requesterDisplayName(
  user?: {
    display_name?: string | null;
    username?: string | null;
    handle_verified_for?: string | null;
    profile_state?: string | null;
  } | null,
  inGroup = false,
): string {
  if (!user) return profilePlaceholder(null);
  if (isDeletedUsername(user.username)) return DELETED_ACCOUNT_LABEL;
  if (user.display_name) return user.display_name;
  if (verifiedHandle(user) !== null) return user.username as string;
  return profilePlaceholder(user.profile_state, inGroup);
}

/**
 * The name of ANOTHER person, drawn as text: their display name, else their
 * username only if it is a VERIFIED handle (the claim inside a blob is not a
 * name, `verifiedHandle`), else the NAMED state of the missing profile
 * (`profilePlaceholder`) — never a caller's "Unknown", "Chat" or blank: "Unknown" and "their profile has not reached this device" are two
 * facts, and one text per call site made each screen invent its own. A vanished
 * account is `DELETED_ACCOUNT_LABEL` here too, so no caller tests for it first.
 * The query feeding it selects `profile_state` (and `handle_verified_for`); a
 * projection that did not reads as "a person this device has only an id for".
 *
 * Not for an avatar's initials or a sort key: those take `knownPeerName`.
 */
export function peerDisplayName(
  user?: {
    display_name?: string | null;
    username?: string | null;
    handle_verified_for?: string | null;
    profile_state?: string | null;
    deleted_at?: string | null;
  } | null,
  inGroup = false,
): string {
  // No row at all is what a stub is, an account known by its id alone, so it draws the stub's
  // text: in a group the person is a member ("Group member"), not a stranger ("User").
  if (!user) return profilePlaceholder("profile-grant-missing", inGroup);
  if (isDeletedUser(user)) return DELETED_ACCOUNT_LABEL;
  return knownPeerName(user) ?? profilePlaceholder(user.profile_state, inGroup);
}

/**
 * The name of another person when one is KNOWN, else null: the display name,
 * else a verified handle's username. For what is not drawn as the person's name
 * — an avatar's initials (a placeholder's "W" is no one's initial), a sort or
 * match key, an optional label. Null for a vanished account.
 */
export function knownPeerName(
  user?: {
    display_name?: string | null;
    username?: string | null;
    handle_verified_for?: string | null;
    deleted_at?: string | null;
  } | null,
): string | null {
  if (!user || isDeletedUser(user)) return null;
  if (user.display_name) return user.display_name;
  return verifiedHandle(user) !== null ? (user.username as string) : null;
}

/**
 * What a tap on the placeholder of a missing profile explains.
 * The one place these texts live; a screen shows them through `@/shared/alert`.
 */
export const NAME_NOT_SHARED_TITLE = "Name not shared yet";
export const NAME_NOT_SHARED_MESSAGE =
  "This member's name is shared only by their own device. It appears when they next open AnChat.";

/**
 * True when `peerDisplayName` draws the placeholder of a profile this device does not
 * hold ("Group member" / "User"): no display name, no verified handle, a vanished
 * account excluded, and the named state `profile-grant-missing`. The one decision
 * every screen that makes that label tappable goes through.
 */
export function isMissingProfilePlaceholder(
  user?: {
    display_name?: string | null;
    username?: string | null;
    handle_verified_for?: string | null;
    profile_state?: string | null;
    deleted_at?: string | null;
  } | null,
): boolean {
  if (!user || isDeletedUser(user)) return false;
  return knownPeerName(user) === null && user.profile_state === "profile-grant-missing";
}
