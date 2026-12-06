/**
 * The update-required banner opens the build's own store page.
 *
 * Decided by the build, never by the server:
 * - production App Store build: the App Store page of the app (its id in the
 *   config overlay's app-identity.json; the example overlay's 100000001 here);
 * - production Google Play build: the Play page (`market://details?id=com.example.anchat`),
 *   no in-app update flow;
 * - the APK (`direct`): nothing, Obtainium updates it;
 * - the development app (com.example.anchat.dev): nothing, it has no store page.
 *
 * app.config.js decides it (scripts/store-page.cjs) into `extra.storePage`,
 * src/config/env.ts reads it (`ENV.STORE_PAGE`), and the banner shows it only
 * while an update is required (`updatePageOf`).
 *
 * "No store page" is the string "none", never null: Expo's config serializer
 * turns a null in `extra` into `{}` (every development
 * build failed at launch). The config is therefore checked as Expo serves it
 * (`getConfig`, the public config), not only as app.config.js returns it.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { parseStorePage } from "@/config/env";
import { updatePageOf, type AppRefusal } from "@/state/stores/appRefusal";

const ROOT = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

// eslint-disable-next-line @typescript-eslint/no-require-imports -- app.config.js's helper is CommonJS
const { storePageFor, NO_STORE_PAGE } = require("../../scripts/store-page.cjs") as {
  storePageFor(build: {
    variant: string;
    channel: string;
    appStoreId?: string;
    androidPackage: string;
  }): string;
  NO_STORE_PAGE: string;
};

const APP_STORE = "itms-apps://apps.apple.com/app/id100000001";
const PLAY = "market://details?id=com.example.anchat";

/** What each variant × channel gets: the whole decision, in one table. */
const EXPECTED: Array<[variant: string, channel: string, page: string]> = [
  ["production", "appstore", APP_STORE],
  ["production", "play", PLAY],
  ["production", "direct", "none"],
  ["development", "appstore", "none"],
  ["development", "play", "none"],
  ["development", "direct", "none"],
];

describe("storePageFor (scripts/store-page.cjs)", () => {
  const ids: Record<string, { appStoreId?: string; androidPackage: string }> = {
    production: { appStoreId: "100000001", androidPackage: "com.example.anchat" },
    development: { androidPackage: "com.example.anchat.dev" },
  };

  it.each(EXPECTED)("%s × %s → %s", (variant, channel, page) => {
    expect(storePageFor({ variant, channel, ...ids[variant] })).toBe(page);
  });

  it("refuses a production App Store build without a valid App Store id", () => {
    for (const appStoreId of [undefined, "", "id100000001", "10000 0001"]) {
      expect(() =>
        storePageFor({
          variant: "production",
          channel: "appstore",
          appStoreId,
          androidPackage: "com.example.anchat",
        }),
      ).toThrow(/App Store id/);
    }
  });

  it("refuses a production Play build without a valid package", () => {
    for (const androidPackage of ["", "anchat", "com.example.anchat&x=1"]) {
      expect(() =>
        storePageFor({ variant: "production", channel: "play", androidPackage }),
      ).toThrow(/Android package/);
    }
  });

  it("refuses a variant or a channel it does not know", () => {
    expect(() =>
      storePageFor({ variant: "staging", channel: "play", androidPackage: "com.example.anchat" }),
    ).toThrow(/unknown variant/);
    expect(() =>
      storePageFor({ variant: "production", channel: "web", androidPackage: "com.example.anchat" }),
    ).toThrow(/unknown channel/);
  });
});

describe("app.config.js as it builds", () => {
  /**
   * The config's `extra.storePage` for one build, in a clean process: as
   * app.config.js returns it, or (`served`) as Expo resolves and serializes the
   * public config the app receives (@expo/config `getConfig`, what Metro's
   * manifest and the embedded app.config carry).
   */
  function storePageOfBuild(variant: string, channel: string, served = false): unknown {
    const script = served
      ? 'const path = require("path"); const { getConfig } = require(require.resolve("@expo/config", { paths: [path.dirname(require.resolve("expo/package.json"))] })); const c = getConfig(process.cwd(), { skipSDKVersionRequirement: true, isPublicConfig: true }).exp; process.stdout.write("\\nSTORE_PAGE=" + JSON.stringify(c.extra.storePage));'
      : 'const c = require("./app.config.js"); process.stdout.write("\\nSTORE_PAGE=" + JSON.stringify(c.extra.storePage));';
    const out = execFileSync(process.execPath, ["-e", script], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        APP_VARIANT: variant,
        ANCHAT_CHANNEL: channel,
        ANCHAT_CONFIG_DIR: process.env.ANCHAT_CONFIG_DIR,
        NODE_ENV: "test",
      },
      encoding: "utf8",
    });
    // dotenv announces itself on stdout; the answer is the marked line.
    const line = out.split("\n").find(l => l.startsWith("STORE_PAGE="));
    if (!line) throw new Error(`app.config.js printed no storePage: ${out}`);
    return JSON.parse(line.slice("STORE_PAGE=".length));
  }

  it.each(EXPECTED)("%s × %s carries %s", (variant, channel, page) => {
    expect(storePageOfBuild(variant, channel)).toBe(page);
  });

  it.each(EXPECTED)(
    "%s × %s reaches the app as %s through Expo's config",
    (variant, channel, page) => {
      const served = storePageOfBuild(variant, channel, true);
      expect(served).toBe(page);
      expect(() => parseStorePage(served)).not.toThrow();
    },
  );

  it("names the no-page value once", () => {
    expect(NO_STORE_PAGE).toBe("none");
  });

  it("holds the App Store id on the production variant only, and passes the decision to the JS", () => {
    const config = read("app.config.js");
    const variants = config.slice(
      config.indexOf("const VARIANTS = {"),
      config.indexOf("const CHANNELS"),
    );
    const dev = variants.slice(
      variants.indexOf("development: {"),
      variants.indexOf("production: {"),
    );
    const prod = variants.slice(variants.indexOf("production: {"));
    expect(prod).toMatch(/appStoreId: identity\.appStoreId,/);
    // The overlay's own (app-identity.json, scripts/app-identity.cjs), never a built-in one.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { appIdentity } = require("../../scripts/app-identity.cjs");
    expect(appIdentity().appStoreId).toBe("100000001");
    expect(dev).not.toMatch(/appStoreId/);
    expect(config).toMatch(/extra: \{[\s\S]*?storePage: storePageFor\(\{/);
    // The Play page is of the package this build installs as (`android.package`).
    expect(config).toMatch(/package: variant\.id,/);
    expect(config).toMatch(/storePageFor\(\{[^}]*androidPackage: variant\.id,[^}]*\}\)/);
  });
});

describe("parseStorePage (src/config/env.ts)", () => {
  it('takes "none" and the two store links', () => {
    expect(parseStorePage("none")).toBeNull();
    expect(parseStorePage(APP_STORE)).toBe(APP_STORE);
    expect(parseStorePage(PLAY)).toBe(PLAY);
  });

  it("refuses a build that carries no decision, or anything but a store link", () => {
    for (const v of [
      undefined,
      null,
      {},
      "",
      "None",
      "https://anchat.io/download",
      "itms-apps://apps.apple.com/app/idabc",
      "market://details?id=com.example.anchat&referrer=x",
      `${APP_STORE} `,
      42,
    ]) {
      expect(() => parseStorePage(v)).toThrow(/storePage/);
    }
  });
});

describe("updatePageOf (src/state/stores/appRefusal.ts)", () => {
  it("gives the store page only while an update is required", () => {
    expect(updatePageOf("APP_UPDATE_REQUIRED", APP_STORE)).toBe(APP_STORE);
    expect(updatePageOf("APP_UPDATE_REQUIRED", PLAY)).toBe(PLAY);
    for (const r of [
      "ATTESTATION_INVALID",
      "DEVICE_CANNOT_ATTEST",
      null,
    ] as Array<AppRefusal | null>) {
      expect(updatePageOf(r, APP_STORE)).toBeNull();
    }
  });

  it("gives nothing where the build has no store page (the APK, the development app)", () => {
    expect(updatePageOf("APP_UPDATE_REQUIRED", null)).toBeNull();
  });
});

describe("AppRefusalBanner", () => {
  const banner = read("src/providers/AppRefusalBanner.tsx");

  it("opens what the build decided, behind the refusal, and lets the button take touches", () => {
    expect(banner).toMatch(/updatePageOf\(refusal, ENV\.STORE_PAGE\)/);
    expect(banner).toMatch(/Linking\.openURL\(url\)/);
    expect(banner).toMatch(/pointerEvents="box-none"/);
    expect(banner).not.toMatch(/pointerEvents="none"[^>]*accessibilityRole="alert"/);
  });

  // By design, an update required is a whole screen, not a
  // banner over every header; a device not verified stays a banner.
  it("an update required is a whole screen with the store button, the safety line and the version", () => {
    const screen = banner.slice(banner.indexOf('if (refusal === "APP_UPDATE_REQUIRED")'));
    // MUTATION: the update required drawn as the banner again — it covers every screen's header.
    expect(screen).toMatch(/StyleSheet\.absoluteFill/);
    expect(screen).toContain("Update AnChat");
    expect(screen).toContain("Your chats stay safe on this phone.");
    expect(screen).toMatch(/onPress=\{\(\) => openStorePage\(updatePage\)\}/);
    // No store page (the APK, the development app): where to update, never a dead button.
    expect(screen).toContain("Update it from where you installed it.");
    expect(screen).toMatch(/nativeApplicationVersion[\s\S]*nativeBuildVersion/);
    // No glow behind the mark (the owner's word).
    expect(banner).not.toMatch(/glow|LinearGradient|shadowColor/i);
  });

  it("names no store link or id anywhere in src/: the build's configuration is the one source", () => {
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap(name => {
        const p = join(dir, name);
        return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx|js)$/.test(name) ? [p] : [];
      });
    const offenders = walk(join(ROOT, "src")).filter(f =>
      /itms-apps:\/\/|market:\/\/details|apps\.apple\.com\/app\/id[0-9]/.test(
        readFileSync(f, "utf8"),
      ),
    );
    expect(offenders).toEqual([]);
  });
});
