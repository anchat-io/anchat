/**
 * The main tabs' header: ST-1's pill. The own avatar is not drawn in the
 * title, and there is no tier glow at the top of Chats, Calls or Friends (on
 * Android the glow read as a muddy band, worst in VIP and over the
 * pinned chats). The tier shows by the tick beside names and the ring on the profile.
 *
 * - The tier colours are unchanged (#09ced2 / #FBBF24).
 * - The pill keeps its states (updating, tap-to-reconnect, inert offline) and adds the dot.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { TIER_COLORS } from "@/features/subscription/constants";
import { showsWaitingCount, statusMarkOf, waitingCountLabel } from "@/ui/GlassHeader/headerStatus";

const SRC = path.join(__dirname, "..", "..", "src");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

describe("no own avatar and no tier glow in the header", () => {
  it("the header draws neither", () => {
    const header = read("ui/GlassHeader/GlassHeader.tsx");
    // MUTATION: the avatar or the glow drawn again.
    expect(header).not.toMatch(/HeaderOwnAvatar|UserAvatar|HeaderTierGlow|ownAvatar/);
    expect(fs.existsSync(path.join(SRC, "ui/GlassHeader/HeaderTierGlow.tsx"))).toBe(false);
    for (const rel of [
      "features/chats/screens/ChatsScreen.tsx",
      "features/calls/screens/CallsScreen.tsx",
      "features/friends/screens/FriendsScreen.tsx",
    ]) {
      expect(read(rel)).not.toMatch(/<GlassHeader\b[^>]*?\bownAvatar\b/);
    }
  });

  it("keeps the tier colours", () => {
    expect(TIER_COLORS.PREMIUM).toBe("#09ced2");
    expect(TIER_COLORS.VIP).toBe("#FBBF24");
    expect(TIER_COLORS.FREE).toBeNull();
  });
});

describe("the status pill (ST-1)", () => {
  it("no mark while connected, the small spinner in every other state", () => {
    // MUTATION: a dot (or any mark) while connected; a dot instead of the spinner elsewhere.
    expect(statusMarkOf("ok")).toBe("none");
    expect(statusMarkOf("reconnecting")).toBe("spinner");
    expect(statusMarkOf("offline")).toBe("spinner");
    expect(statusMarkOf("updating")).toBe("spinner");
    const mark = read("ui/GlassHeader/HeaderStatusMark.tsx");
    expect(mark).not.toMatch(/backgroundColor|STATUS_DOT/);
  });

  it("draws a count only once read and above zero", () => {
    expect(showsWaitingCount(null)).toBe(false);
    expect(showsWaitingCount(0)).toBe(false);
    expect(showsWaitingCount(1)).toBe(true);
    expect(waitingCountLabel(1)).toBe("1 waiting to send");
    expect(waitingCountLabel(4)).toBe("4 waiting to send");
  });

  it("opens the drawer in every state, and reconnects too while reconnecting", () => {
    const header = read("ui/GlassHeader/GlassHeader.tsx");
    // MUTATION: inert while a status shows (it opened only on the location).
    expect(header).toMatch(
      /statusMode === "reconnecting"\s*\? \(\) => \{\s*reconnect\(\);\s*onLocationPress\?\.\(\);\s*\}\s*: onLocationPress/,
    );
    expect(header).toMatch(/disabled=\{statusMode !== "reconnecting" && !onLocationPress\}/);
    // No waiting count on the pill.
    expect(header).not.toMatch(/useOutboxPendingCount|showsWaitingCount/);
    expect(header).not.toMatch(/ActivityIndicator/);
  });

  it("Settings hands the header its own avatar for the title, driven by its own scroll", () => {
    const settings = read("features/settings/screens/SettingsScreen.tsx");
    expect(settings).toMatch(/titleAvatar=\{\s*user \? \(\s*<OwnTitleAvatar\b/);
    // The header draws it in the title panel, before the title; there is no compact title.
    const header = read("ui/GlassHeader/GlassHeader.tsx");
    expect(header).toMatch(/<View style=\{styles\.titleRow\}>\s*\{titleAvatar\}\s*<Text/);
    expect(header).not.toMatch(/compactTitle/);
  });
});
