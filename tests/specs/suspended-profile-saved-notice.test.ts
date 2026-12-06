/**
 * A profile change saved while the account was suspended was held
 * correctly (published at the lift) but nothing said so when it was saved. Every own-profile
 * save asks `tellIfProfileChangeHeld` once its rows are written.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const read = (rel: string) => fs.readFileSync(path.join(__dirname, "../../src", rel), "utf8");

describe("a profile change held by a suspension is said when it is saved", () => {
  it("the notice reads the suspension and says it only while one holds", () => {
    const notice = read("features/settings/services/heldProfileNotice.ts");
    expect(notice).toMatch(/accountSuspensionRepo\.held\(userId\)/);
    expect(notice).toMatch(/if \(held\) showAlert\(SUSPENDED_PROFILE_SAVED_TITLE/);
    expect(notice).toMatch(/logger\.error\(\s*"profile\.held_notice_read_failed"/);
  });

  it("the bio, the name and the username ask it after a save, never after a failed one", () => {
    const flow = read("features/settings/hooks/useSettingsFlow.ts");
    // MUTATION: one of the three saves without the notice.
    expect(flow.match(/await tellIfProfileChangeHeld\(userId\)/g)?.length).toBe(3);
    expect(flow).toMatch(
      /showAlert\("Error", "Failed to update bio"\);\s*return;\s*\}\s*await tellIfProfileChangeHeld/,
    );
    expect(flow).toMatch(
      /showAlert\("Error", "Failed to update name"\);\s*return;\s*\}\s*await tellIfProfileChangeHeld/,
    );
  });

  it("every avatar choice asks it, through the one writer", () => {
    const avatar = read("features/settings/services/ownAvatarActions.ts");
    expect(avatar).toMatch(
      /discardPendingFiles: discardPendingAvatarFiles,\s*\},\s*\);\s*await tellIfProfileChangeHeld\(userId\);/,
    );
  });
});
