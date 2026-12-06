/**
 * The toast after an unban: what lifting the ban gives
 * back, in the words of what a ban stops in that kind of group. A public group's
 * ban stops asking to join; a private group has no requests, and its ban stops an
 * invitation (`GROUP_INVITEE_BANNED`).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { unbanToastText } from "@/features/profile/unbanToast";

describe("unbanToastText", () => {
  it("a public group: the person can ask to join again", () => {
    expect(unbanToastText("Lena", "public")).toBe("Lena can ask to join again");
  });

  it("a private group: the person can be invited again", () => {
    // MUTATION: the public wording in a group with no join requests.
    expect(unbanToastText("Lena", "private")).toBe("Lena can be invited again");
  });

  it("a kind not read (or whose read failed) says nothing kind-specific", () => {
    expect(unbanToastText("Lena", null)).toBe("Lena is no longer banned");
    expect(unbanToastText(null, null)).toBe("They are no longer banned");
  });

  it("a person with no known name is 'They', never a placeholder", () => {
    expect(unbanToastText(null, "public")).toBe("They can ask to join again");
    expect(unbanToastText(null, "private")).toBe("They can be invited again");
  });
});

describe("the screen shows it once the unban is written", () => {
  const screen = readFileSync(
    join(__dirname, "..", "..", "src/features/profile/screens/GroupProfileScreen.tsx"),
    "utf8",
  );

  it("after `unban` returns, named as the banned row names the person", () => {
    const handler = screen.slice(
      screen.indexOf("const handleUnban"),
      screen.indexOf("[groupBans, isPrivateGroup, groupKindFailed, showToast]"),
    );
    expect(handler).toMatch(
      /await groupBans\.unban\(targetUserId\);[\s\S]*showToast\(\s*unbanToastText\(\s*knownPeerName\(person\)/,
    );
    // The name is shielded on the toast too.
    expect(handler).toMatch(/\{ shielded: true \}/);
    // A throw keeps the alert.
    expect(handler).toMatch(/catch \(err\) \{\s*showAlert\(/);
  });

  it("a shielded toast draws its text inside a PrivacyShield kind text", () => {
    const toast = readFileSync(join(__dirname, "..", "..", "src/ui/Toast/Toast.tsx"), "utf8");
    expect(toast).toMatch(
      /toast\.shielded \? \(\s*<PrivacyShield kind="text">\s*<Text[^>]*>\{toast\.text\}/,
    );
  });

  it("the wallet's toast is the shared one, and its copy is gone", () => {
    for (const rel of ["screens/ChainDetailScreen.tsx", "screens/TokenDetailScreen.tsx"]) {
      const src = readFileSync(join(__dirname, "..", "..", "src/features/wallet", rel), "utf8");
      expect(src).toMatch(/import \{ Toast, useToast \} from "@\/ui\/Toast";/);
      expect(src).not.toMatch(/WalletToast/);
    }
  });
});
