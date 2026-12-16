/**
 * AnChat's notice that announces a new build (`update:<build>`): the phone's
 * half and the admin script's. The server's half (the action's shape, a held id
 * with another build refused) is held by Go tests
 * (serverless/oramahost/systemnotices_test.go, serverless/system-notice-admin),
 * and the shape by the one case table all three read
 * (tests/specs/system-notices.test.ts).
 *
 * - the action is read as its build, and a bad build draws nothing;
 * - the card offers the build's OWN way to update: the store page on the App
 *   Store and Play builds, a line and the latest release on the APK, nothing on
 *   the development app or on a build at or past the announced one;
 * - such a build lists no card at all: the list, the unread count and the
 *   banner all read the one list that leaves it out;
 * - the Chats banner has no button and opens the Notices list.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SystemNoticeRow } from "@/data/repositories/SystemNoticeRepository";
import { systemNoticeActionOf, systemNoticesOf } from "@/features/notices/systemNotices";
import { noticeBannerTap } from "@/features/notices/notices";
import {
  LATEST_RELEASE_URL,
  hasAnnouncedBuild,
  installedBuildNumberOf,
  noticesForThisBuildOf,
  updateOfferOf,
  type BuildFacts,
} from "@/features/notices/updateOffer";

interface Lib {
  publishRequest(o: Record<string, unknown>): Record<string, unknown>;
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const lib: Lib = require("../../scripts/system-notice-lib.cjs");

const ROOT = join(__dirname, "..", "..");
const NOW = Date.UTC(2026, 10, 23, 12, 0, 0);

const wire = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  notice_id: "n-1",
  user_id: "user-1",
  title: "AnChat 1.0.2",
  body: "A new version is out.",
  action: null,
  published_at: NOW - 1000,
  expires_at: NOW + 7 * 86_400_000,
  withdrawn_at: null,
  ...over,
});

describe("a notice that announces a new build (update:<build>)", () => {
  const APP_STORE = "itms-apps://apps.apple.com/app/id1";
  const PLAY = "market://details?id=io.example";
  const row = (over: Partial<SystemNoticeRow> = {}): SystemNoticeRow =>
    ({ ...wire(), ...over }) as SystemNoticeRow;
  const build = (over: Partial<BuildFacts> = {}): BuildFacts => ({
    CHANNEL: "appstore",
    IS_DEVELOPMENT_VARIANT: false,
    STORE_PAGE: APP_STORE,
    installedBuild: "114",
    ...over,
  });

  it("the parser takes update:<build> as its number, and refuses a bad build", () => {
    // MUTATION: the update form not parsed — the card draws no button.
    expect(systemNoticeActionOf("update:115")).toEqual({ kind: "update", build: 115 });
    expect(systemNoticeActionOf("update:1")).toEqual({ kind: "update", build: 1 });
    expect(systemNoticeActionOf("update:999999999")).toEqual({ kind: "update", build: 999999999 });
    for (const bad of [
      "update:",
      "update:0",
      "update:0115",
      "update:-1",
      "update:+115",
      "update:1.5",
      "update:1e3",
      "update: 115",
      "update:115 ",
      "update:115 Update",
      "update:1234567890",
      "update:https://anchat.io",
      "Update:115",
    ]) {
      // MUTATION: a loose number read (parseInt) — a button for a build nobody announced.
      expect(systemNoticeActionOf(bad)).toBeUndefined();
    }
    const [n] = systemNoticesOf([row({ action: "update:115" })], NOW);
    expect(n.action).toEqual({ kind: "update", build: 115 });
  });

  it("App Store and Play builds: a button to the build's own store page", () => {
    // MUTATION: the store page not the build's — the button opens another app's page.
    expect(updateOfferOf(115, build())).toEqual({ kind: "store", url: APP_STORE });
    expect(updateOfferOf(115, build({ CHANNEL: "play", STORE_PAGE: PLAY }))).toEqual({
      kind: "store",
      url: PLAY,
    });
  });

  it("the APK: the line and the latest release, a fixed address", () => {
    // MUTATION: the APK given a store button, or nothing — it cannot update from the card.
    expect(updateOfferOf(115, build({ CHANNEL: "direct", STORE_PAGE: null }))).toEqual({
      kind: "release",
      url: "https://github.com/anchat-io/anchat/releases/latest",
    });
    expect(LATEST_RELEASE_URL).toBe("https://github.com/anchat-io/anchat/releases/latest");
  });

  it("the development app: nothing, on every channel", () => {
    for (const CHANNEL of ["appstore", "play", "direct"] as const) {
      // MUTATION: the variant not read — the development app offers a release over itself.
      expect(
        updateOfferOf(115, build({ CHANNEL, IS_DEVELOPMENT_VARIANT: true, STORE_PAGE: null })),
      ).toBeNull();
    }
  });

  it("an installed build at or past the announced one: no button", () => {
    for (const CHANNEL of ["appstore", "play", "direct"] as const) {
      // MUTATION: > for >= — the build announced is offered to itself.
      expect(updateOfferOf(115, build({ CHANNEL, installedBuild: "115" }))).toBeNull();
      expect(updateOfferOf(115, build({ CHANNEL, installedBuild: "200" }))).toBeNull();
      expect(updateOfferOf(115, build({ CHANNEL, installedBuild: "114" }))).not.toBeNull();
    }
    // Compared as numbers, never as text ("99" > "115" as text).
    expect(updateOfferOf(115, build({ installedBuild: "99" }))).not.toBeNull();
    // A build that cannot read its own number is offered the update.
    expect(updateOfferOf(115, build({ installedBuild: null }))).not.toBeNull();
    expect(installedBuildNumberOf("1.0.1")).toBeNull();
    expect(installedBuildNumberOf("115")).toBe(115);
  });

  it("a build that already has the announced one lists no card at all; other notices stay", () => {
    const update = systemNoticesOf([row({ notice_id: "u", action: "update:118" })], NOW);
    const other = systemNoticesOf([row({ notice_id: "o", action: "plans:PREMIUM" })], NOW);
    const plain = systemNoticesOf([row({ notice_id: "p" })], NOW);
    const all = [...update, ...other, ...plain];
    const keys = (facts: BuildFacts) => noticesForThisBuildOf(all, facts).map(n => n.key);

    expect(keys(build({ installedBuild: "117" }))).toEqual(["system:u", "system:o", "system:p"]);
    expect(keys(build({ installedBuild: "118" }))).toEqual(["system:o", "system:p"]);
    expect(keys(build({ installedBuild: "119" }))).toEqual(["system:o", "system:p"]);
    // The development app is updated by no release.
    expect(keys(build({ installedBuild: "1", IS_DEVELOPMENT_VARIANT: true }))).toEqual([
      "system:o",
      "system:p",
    ]);
    // A build that cannot read its own number keeps the card: a missed update is worse.
    expect(keys(build({ installedBuild: null }))).toEqual(["system:u", "system:o", "system:p"]);
    expect(keys(build({ installedBuild: "1.1.1" }))).toEqual(["system:u", "system:o", "system:p"]);
    // The card and the button agree: a listed update card always has its button.
    expect(hasAnnouncedBuild(118, build({ installedBuild: "117" }))).toBe(false);
    expect(updateOfferOf(118, build({ installedBuild: "117" }))).not.toBeNull();
  });

  it("the list's one source leaves it out, so the unread count and the banner agree", () => {
    const hook = readFileSync(join(ROOT, "src/presentation/hooks/useNotices.ts"), "utf8");
    // MUTATION: filtered on the screen only — the badge would count a card nobody sees.
    expect(hook).toMatch(/notDeletedNoticesOf\(\s*noticesForThisBuildOf\(/);
    expect(hook).toContain("thisBuild(),");
  });

  it("the Chats banner has no button: a tap opens the Notices list", () => {
    const [n] = systemNoticesOf([row({ action: "update:115" })], NOW);
    // MUTATION: the banner sends the user to the store — the card's button outside its card.
    expect(noticeBannerTap(n)).toEqual({ target: { kind: "notices" } });
    const banner = readFileSync(
      join(ROOT, "src/features/notices/components/NoticeBanner.tsx"),
      "utf8",
    );
    expect(banner).not.toMatch(/updateOffer|openURL|handleLinkPress/);
  });

  it("the card draws the texts and opens the store page or the release page the safe way", () => {
    const screen = readFileSync(
      join(ROOT, "src/features/notices/screens/NoticesScreen.tsx"),
      "utf8",
    );
    expect(screen).toContain("<Text style={styles.ctaText}>Update</Text>");
    expect(screen).toContain(
      "<Text style={styles.cardBody}>Update AnChat from where you installed it.</Text>",
    );
    expect(screen).toContain("<Text style={styles.ctaText}>Latest release</Text>");
    // The installed build as AppRefusalBanner reads it; the channel from the build's configuration.
    const facts = readFileSync(join(ROOT, "src/features/notices/thisBuild.ts"), "utf8");
    expect(facts).toContain("installedBuild: Application.nativeBuildVersion");
    expect(facts).toContain("STORE_PAGE: ENV.STORE_PAGE");
    expect(facts).toContain("IS_DEVELOPMENT_VARIANT: ENV.IS_DEVELOPMENT_VARIANT");
    expect(screen).toContain("updateOfferOf(action.build, thisBuild())");
    // MUTATION: the release page opened straight — a web page with no "Leave AnChat?".
    expect(screen).toContain('if (offer.kind === "store") openStorePage(offer.url);');
    expect(screen).toContain("else handleLinkPress(offer.url);");
    expect(screen).toContain("Linking.openURL(url)");
    // MUTATION: the update action drawn as an in-app button too — a label it has not.
    expect(screen).toContain('action && action.kind !== "update"');
  });

  it("the script sends --open update:<build>, and refuses a bad build or a label", () => {
    const base = {
      id: "0b7f3c1e-2a4d-4e8f-9c10-5d6e7f8a9b0c",
      to: "everyone",
      title: "T",
      body: "B",
      nowMs: NOW,
    };
    expect(lib.publishRequest({ ...base, open: "update:115" }).target).toBe("update:115");
    for (const open of ["update:", "update:0", "update:0115", "update:abc", "update:1234567890"]) {
      expect(() => lib.publishRequest({ ...base, open })).toThrow(/update:<build>/);
    }
    expect(() => lib.publishRequest({ ...base, open: "update:115", label: "Update" })).toThrow(
      /--label goes with --open group/,
    );
    const src = readFileSync(join(ROOT, "scripts/system-notice.mjs"), "utf8");
    expect(src).toContain("[--open update:<build>]");
  });
});
