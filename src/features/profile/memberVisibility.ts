/**
 * Which members of a group a member list DRAWS. Pure, so the rule is held by a spec.
 *
 * The COUNT of a group is never derived from this list: it is a public fact about
 * the group and identifies nobody (MembersSection). A row is about a person.
 *
 * AN UNKNOWN FLAG NEVER READS AS OFF. Ghost Trail travels in the encrypted
 * profile. A member whose profile this device does not hold has no flag to read
 * and no name to draw, so a non-admin does not see them until it arrives — the
 * old default ("not a ghost") would have listed a Ghost Trail member on a fresh
 * device. Absence is a placeholder, not a default.
 */
import { holdsProfile } from "@/shared/formatters/userDisplay";

interface ListedMember {
  user_id?: string;
  ghost_trail_enabled?: boolean;
  ghost_trail_exempt?: boolean;
  profile_state?: string | null;
  profile_version?: number | null;
}

export function drawnMembers<T extends ListedMember>(
  members: readonly T[],
  who: { currentUserId: string | null | undefined; canEdit: boolean },
): T[] {
  return members.filter(member => {
    // You always see yourself, Ghost Trail or not.
    if (member.user_id && member.user_id === who.currentUserId) return true;
    // Admins and owners see everyone: you cannot moderate a member you cannot
    // see — removing them, changing a role, all of it needs the row. This
    // weakens the guarantee against the two or three people who run the group,
    // and is accepted deliberately; without it the group becomes unmanageable.
    // A member whose profile has not arrived is drawn as the placeholder.
    if (who.canEdit) return true;
    // …or they lifted it for this conversation. Read from the
    // PARTICIPANT row: Ghost Trail is account-wide, the exception is about one
    // conversation, and only the second is a decision they made about here.
    if (member.ghost_trail_exempt) return true;
    if (!holdsProfile(member)) return false;
    return !member.ghost_trail_enabled;
  });
}
