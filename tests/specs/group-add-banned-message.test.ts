/**
 * A banned invitee is named when a private group's own rule refuses the invitation
 * (the admin saw "Failed to add members").
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const src = readFileSync(
  join(__dirname, "..", "..", "src", "features", "profile", "screens", "GroupProfileScreen.tsx"),
  "utf8",
);

it("tells the admin the person is banned, with the server refusal's own wording", () => {
  // MUTATION: the generic alert — the admin is not told the person is banned.
  expect(src).toMatch(
    /error instanceof GroupRuleError && error\.reason === "GROUP_INVITEE_BANNED"[\s\S]{0,200}formatUserError\(groupAddInviteeBanned\)/,
  );
});
