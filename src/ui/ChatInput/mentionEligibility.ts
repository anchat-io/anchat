/**
 * Who the @-mention list offers.
 * Pure, so a spec holds the rule.
 *
 * Ghost Trail members are not offered: being listed is something that happens TO
 * you; posting is something you chose. And an UNKNOWN flag never reads as off: a
 * member whose profile this device does not hold has no Ghost Trail flag and no
 * name, so they are not offered until it arrives (a lifted exception is a fact of
 * the participant row and stands without one).
 */
import { holdsProfile } from "@/shared/formatters/userDisplay";

interface Mentionable {
  user_id?: string;
  username?: string | null;
  display_name?: string | null;
  ghost_trail_enabled?: boolean;
  ghost_trail_exempt?: boolean;
  profile_state?: string | null;
  profile_version?: number | null;
}

export function isMentionCandidate(p: Mentionable, selfUserId: string | null | undefined): boolean {
  const username = (p.username || "").toLowerCase();
  const displayName = (p.display_name || "").toLowerCase();
  if (p.ghost_trail_enabled && !p.ghost_trail_exempt) return false;
  if (!p.ghost_trail_exempt && !holdsProfile(p)) return false;
  // Exclude current user and "System" user
  return p.user_id !== selfUserId && username !== "system" && displayName !== "system";
}
