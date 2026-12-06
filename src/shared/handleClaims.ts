/**
 * Which handles on a screen still need confirming. Pure, so a spec holds the bound.
 *
 * Each confirmation spends one of the day's lookup tokens (a private evaluation
 * of the claimed name), and a list of five hundred members must not spend them
 * on rows nobody is looking at: a screen asks for at most
 * `MAX_HANDLES_VERIFIED_PER_SCREEN` of the people it shows.
 */

export const MAX_HANDLES_VERIFIED_PER_SCREEN = 12;

export interface HandleClaim {
  user_id?: string | null;
  username?: string | null;
  handle_verified_for?: string | null;
  profile_version?: number | null;
}

/** The users whose handle is claimed and not confirmed, as a stable key. */
export function unverifiedClaimsKey(users: ReadonlyArray<HandleClaim | null | undefined>): string {
  const wanted: string[] = [];
  for (const u of users) {
    if (!u?.user_id || !u.username || u.handle_verified_for === u.username) continue;
    wanted.push(`${u.user_id}|${u.username}|${u.profile_version ?? "none"}`);
    if (wanted.length === MAX_HANDLES_VERIFIED_PER_SCREEN) break;
  }
  return wanted.join(",");
}
