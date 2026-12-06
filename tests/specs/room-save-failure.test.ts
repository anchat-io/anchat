/**
 * What the room sheet says when saving a room failed.
 *
 * `useGroupRooms.createRoom` throws `TIER_GATE_GROUP_MANAGEMENT` for a FREE
 * owner's group beyond the Free limits; the sheet said "Failed to save room" for
 * that and for everything else, so a paywall read as a fault. The code gets the
 * management lock's own copy (the one `UpgradeRequiredModal` shows for rename,
 * avatar and the join list); every other error keeps the sheet's message.
 */
import { roomSaveFailure } from "@/ui/RoomManagement/roomSaveFailure";
import { copyFor } from "@/features/subscription/components/upgradeCopy";

const tierLock = () =>
  Object.assign(new Error("Upgrade required to create rooms"), {
    code: "TIER_GATE_GROUP_MANAGEMENT",
  });

describe("roomSaveFailure", () => {
  it("the management lock is told as the management lock, with its own copy", () => {
    const copy = copyFor("group-management", "FREE");

    // MUTATION: the code branch dropped — the paywall reads "Failed to save room".
    expect(roomSaveFailure(tierLock())).toEqual({ title: copy.title, message: copy.body });
    expect(copy.title).toBe("Upgrade to manage this group");
  });

  it.each([
    ["an ordinary error", new Error("boom")],
    ["another code", Object.assign(new Error("x"), { code: "NOT_ALLOWED" })],
    ["a refusal of the admin-only rule", new Error("Only admins can create rooms")],
    ["a non-error throw", "boom"],
    ["null", null],
  ])("%s keeps the sheet's own message", (_name, error) => {
    // MUTATION: every failure told as the lock.
    expect(roomSaveFailure(error)).toEqual({
      title: "Error",
      message: "Failed to save room. Please try again.",
    });
  });
});
