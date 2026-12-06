/**
 * A public group's Report row is not offered to the group's owner or admins
 *they run the group. Members and visitors keep it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

it("Report is gated on not being the group's owner or an admin", () => {
  const src = readFileSync(
    join(__dirname, "..", "..", "src", "features", "profile", "screens", "GroupProfileScreen.tsx"),
    "utf8",
  );
  // `isAdmin` is the owner or an admin (`isOwner || role OWNER/ADMIN`).
  expect(src).toMatch(
    /const isAdmin = isOwner \|\| currentUserRole === "OWNER" \|\| currentUserRole === "ADMIN";/,
  );
  const at = src.indexOf('testID="report-group"');
  const guard = src.lastIndexOf("{isPublic", at);
  // MUTATION: the `!isAdmin` dropped — an admin is offered to report their own group.
  expect(src.slice(guard, at)).toMatch(
    /^\{isPublic && !isAdmin && conversation\?\.conversation_id && \(/,
  );
});
