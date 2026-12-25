/**
 * The action that ends a conversation itself is drawn in the Vanish button's
 * red (a stronger fill, no border) on both profiles: Leave Group on a group's,
 * Delete friend on a person's. The quieter red actions beside them (Report,
 * Clear chat) keep the faint bordered card. Held as source: the screens cannot be rendered in this suite.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (rel: string) => readFileSync(join(__dirname, "../../src", rel), "utf8");

const VANISH_RED =
  /dangerCard: \{[^}]*backgroundColor: "rgba\(255, 59, 48, 0\.25\)",\s*\},\s*dangerCardText: \{\s*color: "#FF3B30",/;

describe("the profiles' ending action", () => {
  it("the red is the Vanish button's own", () => {
    // MUTATION: either side's fill changed alone — the two drift apart.
    expect(read("features/settings/screens/SettingsScreen.styles.ts")).toMatch(
      /vanishButton: \{[^}]*backgroundColor: "rgba\(255, 59, 48, 0\.25\)",/,
    );
  });

  it("Leave Group takes the Vanish red; Report keeps the faint card", () => {
    const screen = read("features/profile/screens/GroupProfileScreen.tsx");
    // MUTATION: Leave back on the faint card — it reads like Report.
    expect(screen).toMatch(
      /style=\{styles\.dangerCard\}\s*>\s*<IconSymbol name="rectangle\.portrait\.and\.arrow\.right" size=\{16\} color="#FF3B30" \/>\s*<Text style=\{styles\.dangerCardText\}>/,
    );
    expect(screen).toMatch(/style=\{styles\.deleteCard\}[\s\S]{0,400}>Report</);
    expect(read("features/profile/screens/GroupProfileScreen.styles.ts")).toMatch(VANISH_RED);
  });

  it("Delete friend takes the Vanish red; Clear chat keeps the faint card", () => {
    const screen = read("features/profile/screens/UserProfileScreen.tsx");
    expect(screen).toMatch(
      /style=\{styles\.dangerCard\}\s*>\s*<IconSymbol name="trash\.fill" size=\{18\} color="#FF3B30" \/>\s*<Text style=\{styles\.dangerCardText\}>Delete friend</,
    );
    expect(screen).toMatch(/style=\{styles\.deleteCard\}[\s\S]{0,200}>Clear chat</);
    expect(screen).toMatch(VANISH_RED);
  });
});
