/**
 * Where a gift code may be entered: the "Redeem a gift code" card exists only in
 * the APK channel (`direct`) and in the development build, never in the App Store
 * or Google Play builds. One rule, one build fact.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ENV, parseChannel, type Channel } from "@/config/env";
import { giftCodeEntryAllowed } from "@/features/subscription/giftEntry";

const ROOT = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

describe("the channel a build carries", () => {
  it("is one of the three, and has no default", () => {
    for (const c of ["appstore", "play", "direct"]) expect(parseChannel(c)).toBe(c);
    // MUTATION: an absent channel read as direct (or as a store) - a build that lost it guesses.
    for (const v of [undefined, null, "", "store", "Direct", "apk"]) {
      expect(() => parseChannel(v)).toThrow(/anchatChannel/);
    }
    // The suite runs as the development APK (tests/stubs/expo-constants.js).
    expect(ENV.CHANNEL).toBe("direct");
  });

  it("app.config.js refuses an unset or unknown channel and writes the one it was given", () => {
    const config = read("app.config.js");
    expect(config).toContain('const CHANNELS = ["appstore", "play", "direct"];');
    expect(config).toMatch(/if \(!CHANNELS\.includes\(ANCHAT_CHANNEL\)\) \{\s*throw new Error/);
    expect(config).toMatch(/extra: \{[\s\S]*?anchatChannel: ANCHAT_CHANNEL,/);
  });

  it("every script that builds or runs the app names it", () => {
    const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    const names = Object.entries(pkg.scripts).filter(
      ([, body]) => body.includes("APP_VARIANT=") && /expo (start|run|prebuild)/.test(body),
    );
    expect(names.length).toBeGreaterThanOrEqual(9);
    for (const [name, body] of names) {
      // MUTATION: one script without it - app.config.js throws for whoever runs it.
      expect([name, /ANCHAT_CHANNEL=(appstore|play|direct)\b/.test(body)]).toEqual([name, true]);
      // IOS is the App Store build; Android is Play or the APK.
      if (/ios/.test(name))
        expect([name, body.includes("ANCHAT_CHANNEL=appstore")]).toEqual([name, true]);
      if (/android/.test(name))
        expect([name, body.includes("ANCHAT_CHANNEL=appstore")]).toEqual([name, false]);
    }
  });
});

describe("giftCodeEntryAllowed", () => {
  const cases: [Channel, boolean, boolean][] = [
    ["direct", false, true],
    ["direct", true, true],
    ["appstore", true, true],
    ["play", true, true],
    ["appstore", false, false],
    ["play", false, false],
  ];
  it.each(cases)(
    "channel %s, development build %s: %s",
    (CHANNEL, IS_DEVELOPMENT_VARIANT, want) => {
      // MUTATION: store channels allowed, or the development build excluded.
      expect(giftCodeEntryAllowed({ CHANNEL, IS_DEVELOPMENT_VARIANT })).toBe(want);
    },
  );

  it("reads the running build when given none", () => {
    expect(giftCodeEntryAllowed()).toBe(true);
  });

  it("is the Settings row's only gate", () => {
    // MUTATION: the row drawn without the rule — a store build offers a code.
    expect(read("src/features/settings/screens/SettingsScreen.tsx")).toMatch(
      /giftCodeEntryAllowed\(\) && \(\s*<SettingsCard\s+icon="gift\.fill"/,
    );
    // The rule is not copied: nothing else decides it from the channel.
    const users = [
      "src/features/settings/components/PremiumSection/RedeemGiftCode.tsx",
      "src/features/settings/screens/RedeemGiftCodeScreen.tsx",
    ];
    for (const p of users) expect(read(p)).not.toMatch(/CHANNEL/);
  });
});
