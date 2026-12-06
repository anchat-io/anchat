/**
 * "View plans" from a prompt shown inside another modal: the host closes, and the Plans
 * screen opens once it has FINISHED closing. Pushed under an open modal it was unseen;
 * pushed while one still closed it was black on iOS.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (p: string) => readFileSync(join(__dirname, "..", "..", "src", p), "utf8");

it("the prompt closes first, then hands the host the opening of the Plans screen", () => {
  const modal = read("features/subscription/components/UpgradeRequiredModal.tsx");
  // MUTATION: the host closed together with the prompt — a frozen black screen on iOS.
  expect(modal).toMatch(
    /if \(onLeaveForPlans\) selfDismissed\.then\(\(\) => onLeaveForPlans\(openPlans\)\);\s*else selfDismissed\.then\(openPlans\);\s*onClose\(\);/,
  );
  expect(modal).toMatch(/onDismiss=\{selfDismissed\.onDismiss\}/);
});

it("each host opens it from its own modal's dismissal", () => {
  for (const file of [
    "features/chats/components/CreateGroupModal/CreateGroupModal.tsx",
    "features/chats/components/PublicGroupsModal.tsx",
  ]) {
    const src = read(file);
    expect(src).toMatch(/onDismiss=\{afterDismiss\.onDismiss\}/);
    expect(src).toMatch(/afterDismiss\.then\(openPlans\);\s*onClose\(\);/);
  }
});

it("waits for the dismissal on iOS, where it is reported, and a tick elsewhere", () => {
  const hook = read("shared/hooks/useAfterModalDismiss.ts");
  expect(hook).toMatch(
    /if \(Platform\.OS === "ios"\) pending\.current = work;\s*else setTimeout\(work, 0\);/,
  );
});
