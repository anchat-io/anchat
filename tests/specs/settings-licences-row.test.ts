/**
 * Settings' Licences row: right after the website row, it opens the website's
 * licences page through the same link handler, so the same "Leave AnChat?"
 * prompt comes first. NOTICE says where the app points.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const read = (f: string) => readFileSync(join(ROOT, f), "utf8");

/** The source of the SettingsCard element that starts at or after `from`. */
function cardAfter(source: string, from: number): string {
  const start = source.indexOf("<SettingsCard", from);
  return start === -1 ? "" : source.slice(start, source.indexOf("/>", start) + 2);
}

describe("Settings' Licences row", () => {
  const settings = read("src/features/settings/screens/SettingsScreen.tsx");
  const website = settings.indexOf('label="Website"');

  it("comes right after the website row", () => {
    expect(website).toBeGreaterThan(-1);
    const websiteEnd = settings.indexOf("/>", website) + 2;
    const row = cardAfter(settings, websiteEnd);
    // MUTATION: the row moved elsewhere, or another row put between them.
    expect(row).toContain('label="Licences"');
    expect(settings.slice(websiteEnd, settings.indexOf("<SettingsCard", websiteEnd))).not.toMatch(
      /<[A-Z]/,
    );
    expect(row).toContain("showChevron");
    expect(row).toContain("compact");
  });

  it("opens the website's licences page through the link handler", () => {
    const row = cardAfter(settings, settings.indexOf("/>", website) + 2);
    // MUTATION: another URL, or a direct open that skips the prompt.
    expect(row).toContain("onPress={() => handleLinkPress(`${ENV.WEBSITE_URL}/licences`)}");
    expect(row).not.toMatch(/Linking|WebBrowser|openURL/);
  });

  it("is the only place Settings names the licences page", () => {
    expect(settings.match(/\/licences/g)).toHaveLength(1);
  });
});

describe("NOTICE", () => {
  it("says where the app points for the licences", () => {
    const notice = read("NOTICE");
    expect(notice).not.toContain("is to come");
    expect(notice).toContain("Settings > Licences");
  });
});
