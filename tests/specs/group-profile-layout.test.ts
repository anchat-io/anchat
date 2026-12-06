/**
 * The group screen's layout asked for by the owner: Spaces is
 * the first action card, beside Mute; the membership check is a badge among the
 * group's pills ("MEMBERSHIP SIGNED", its meaning on a tap) and only a FINDING is a
 * card; the public link sits under the badges as its text and a copy button.
 */
import { readFileSync } from "fs";
import { join } from "path";

import { isMembershipAlarm, membershipPillCopy } from "../../src/features/profile/membershipBadge";

const ROOT = join(__dirname, "../..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const SCREEN = "src/features/profile/screens/GroupProfileScreen.tsx";

describe("the membership check: a badge, or a finding's card", () => {
  it("says signed only for a verified membership", () => {
    expect(membershipPillCopy("verified")?.label).toBe("MEMBERSHIP SIGNED");
    // MUTATION: a default branch that draws every other answer as signed.
    for (const s of ["unknown-member", "error", "unwritten"] as const) {
      const copy = membershipPillCopy(s);
      expect(copy).not.toBeNull();
      expect(copy?.label).not.toBe("MEMBERSHIP SIGNED");
      expect(copy?.tone).toBe("neutral");
    }
  });

  it("draws a pending badge while loading, and none for a finding, which is the card's", () => {
    // MUTATION: null while loading — the badge appears late and moves everything under it.
    expect(membershipPillCopy("loading")).toMatchObject({
      tone: "neutral",
      label: "CHECKING MEMBERSHIP",
    });
    for (const s of ["unattested-members", "broken"] as const) {
      expect(membershipPillCopy(s)).toBeNull();
      expect(isMembershipAlarm(s)).toBe(true);
    }
    expect(isMembershipAlarm("verified")).toBe(false);
    expect(isMembershipAlarm("error")).toBe(false);
  });

  it("a failed read of the group's kind is caught, logged by name, its own state", () => {
    const screen = readFileSync(
      join(__dirname, "..", "..", "src/features/profile/screens/GroupProfileScreen.tsx"),
      "utf8",
    );
    expect(screen).toMatch(/logger\.error\("group_profile\.group_kind_read_failed"/);
    // The live Space is joined from the red button alone: no strip under it.
    expect(screen).not.toMatch(/LiveSpaceStrip/);
  });

  it("the screen reads the state once and hands it to the badge and the card", () => {
    const screen = read(SCREEN);
    expect(screen.match(/useGroupState\(/g)).toHaveLength(1);
    expect(screen).toContain("<GroupMembershipPill view={membership} canManage={isAdmin} />");
    expect(screen).toMatch(/<GroupSafetySection\s+view=\{membership\}/);
    const section = read("src/features/profile/components/GroupSafetySection.tsx");
    expect(section).not.toMatch(/=\s*useGroupState\(/);
  });
});

describe("the group screen's order", () => {
  const screen = read(SCREEN);

  it("Spaces is the first action card, before Mute", () => {
    const row = screen.slice(screen.indexOf("<View style={styles.actionRow}>"));
    const join = row.indexOf('label: "Join Live"');
    const start = row.indexOf('label: "Space"');
    const mute = row.indexOf('label: isMuted ? "Muted" : "Mute"');
    expect(join).toBeGreaterThan(0);
    expect(start).toBeGreaterThan(0);
    expect(mute).toBeGreaterThan(start);
    expect(mute).toBeGreaterThan(join);
    expect(screen).not.toContain("SPACES");
  });

  // Spaces only in public groups. A private group's screen draws no Space
  // card (neither Start nor Join Live), and the start has no private-group branch left.
  it("draws no Space card for a private group, and none before the kind is read", () => {
    const row = screen.slice(screen.indexOf("<View style={styles.actionRow}>"));
    const gate = row.indexOf("isPrivateGroup !== false");
    expect(gate).toBeGreaterThan(0);
    expect(gate).toBeLessThan(row.indexOf('label: "Join Live"'));
    expect(gate).toBeLessThan(row.indexOf('label: "Space"'));
    expect(screen).not.toContain("not available in private groups");
  });

  it("the link sits under the handle, as text and a copy button, and the badge among the pills", () => {
    const handle = screen.indexOf("<View style={styles.identityRow}>");
    const link = screen.indexOf("<View style={styles.shareLinkRow}>");
    const pills = screen.indexOf("<View style={styles.metaRow}>");
    const badge = screen.indexOf("<GroupMembershipPill");
    const actions = screen.indexOf("<View style={styles.actionRow}>");
    expect(handle).toBeGreaterThan(0);
    expect(link).toBeGreaterThan(handle);
    expect(pills).toBeGreaterThan(link);
    expect(badge).toBeGreaterThan(pills);
    expect(actions).toBeGreaterThan(badge);
    const linkBlock = screen.slice(link, pills);
    expect(linkBlock).toContain("onPress={handleCopyLink}");
    expect(linkBlock).toContain('name="doc.on.doc"');
    expect(screen).not.toContain("Tap to copy share link");
  });

  it("the badge opens the app's own alert, as the other pills do", () => {
    const section = read("src/features/profile/components/GroupSafetySection.tsx");
    expect(section).toContain('import { showAlert } from "@/shared/alert";');
    expect(section).not.toMatch(/import \{[^}]*\bAlert\b[^}]*\} from "react-native"/);
  });

  it("the badge's tint is a hex colour, so its alpha suffix stays a valid colour", () => {
    const section = read("src/features/profile/components/GroupSafetySection.tsx");
    // MUTATION: theme.colors.textSecondary (an rgba() string in the dark theme).
    expect(section).toMatch(/const tint = copy\.tone === "success" \? SIGNED_TINT : NEUTRAL_TINT;/);
    expect(section).toMatch(/const NEUTRAL_TINT = "#[0-9A-Fa-f]{6}";/);
    expect(section).toMatch(/const SIGNED_TINT = "#[0-9A-Fa-f]{6}";/);
  });

  it("the action cards span the sections' width: no side padding of their own", () => {
    const styles = read("src/features/profile/screens/GroupProfileScreen.styles.ts");
    const row = styles.slice(
      styles.indexOf("actionRow: {"),
      styles.indexOf("},", styles.indexOf("actionRow: {")),
    );
    expect(row).not.toContain("paddingHorizontal");
  });
});
