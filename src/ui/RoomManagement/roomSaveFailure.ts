/**
 * What the room sheet tells the user when saving a room failed.
 *
 * `useGroupRooms.createRoom` refuses a FREE owner's group beyond the Free limits
 * with `TIER_GATE_GROUP_MANAGEMENT` (the same lock every other management action
 * of the group meets: rename, avatar, join list). The sheet used to say "Failed
 * to save room" for that and for everything else, so a paywall read as a fault.
 * That code gets the management lock's own copy; any other error keeps the
 * sheet's message, and the caller logs the error itself — none is swallowed.
 */
import { copyFor } from "@/features/subscription/components/upgradeCopy";

export const TIER_GATE_GROUP_MANAGEMENT = "TIER_GATE_GROUP_MANAGEMENT";

export interface RoomSaveFailure {
  title: string;
  message: string;
}

export function roomSaveFailure(error: unknown): RoomSaveFailure {
  if ((error as { code?: string } | null)?.code === TIER_GATE_GROUP_MANAGEMENT) {
    // The lock is a FREE account's (canManageGroup); its copy does not vary with the tier asked.
    const copy = copyFor("group-management", "FREE");
    return { title: copy.title, message: copy.body };
  }
  return { title: "Error", message: "Failed to save room. Please try again." };
}
