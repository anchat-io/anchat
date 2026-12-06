/**
 * Refuse to build one app variant, or one distribution channel, into another's
 * native project.
 *
 * `expo run:ios` / `expo run:android` build whatever is already in `ios/` and
 * `android/`. They do NOT re-run prebuild because APP_VARIANT changed — so
 * `pnpm android:direct` against a native project generated for the production
 * variant silently produces the PRODUCTION app carrying the dev variant's
 * JavaScript and environment. That is worse than an obvious failure: the wrong
 * app installs, points at the wrong namespace, and applies its local migrations
 * to the wrong databases, while the terminal says the build succeeded. It has
 * already cost one test run.
 *
 * This does NOT prebuild for you. `expo prebuild --clean` deletes the native
 * directory, which is destructive and slow, and must stay something a person
 * chooses. The guard only refuses to build the wrong thing, and names the
 * command that fixes it.
 *
 * A missing native directory is fine — `expo run:*` will generate it, from the
 * variant currently in the environment, which is by definition correct.
 *
 * The expected identifier comes from `app.config.js` itself, evaluated under
 * the same APP_VARIANT the build will use. There is no second
 * table of bundle ids here to fall out of step with the first.
 *
 * The channel (ANCHAT_CHANNEL) is checked the same way: the native
 * project carries the one it was prebuilt for (plugins/withChannel.js: Info.plist
 * `AnChatChannel`, manifest meta-data `io.anchat.channel`), and a project prebuilt
 * for another channel, or before channels existed, is refused. Building the APK
 * from a Play project would ship Google Play Billing in it; building Play from an
 * APK project would ship a store build that cannot sell.
 *
 * The Expo SDK too (Expo SDK 57 upgrade): the project carries the expo major it
 * was generated for (plugins/withExpoSdkStamp.js: Info.plist `AnChatExpoSdk`,
 * manifest meta-data `io.anchat.expo_sdk`), and a project of another SDK, or one
 * with no stamp (generated before the stamp existed), is refused: it would build
 * the old SDK's AppDelegate, MainApplication and Gradle setup against the
 * installed packages.
 */

import { createRequire } from "node:module";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const ROOT = process.cwd();

const platform = process.argv[2];
if (platform !== "ios" && platform !== "android") {
  console.error("usage: node scripts/check-native-variant.mjs <ios|android>");
  process.exit(2);
}

const config = require(join(ROOT, "app.config.js"));
const expected = platform === "android" ? config.android?.package : config.ios?.bundleIdentifier;

if (!expected) {
  console.error(`[variant-guard] app.config.js declares no ${platform} identifier.`);
  process.exit(2);
}

/** What the native project on disk will actually install. */
function actualIdentifiers() {
  if (platform === "android") {
    const gradle = join(ROOT, "android/app/build.gradle");
    if (!existsSync(gradle)) return null;
    const m = readFileSync(gradle, "utf8").match(/applicationId\s+['"]([^'"]+)['"]/);
    return m ? [m[1]] : [];
  }
  const iosDir = join(ROOT, "ios");
  if (!existsSync(iosDir)) return null;
  const proj = readdirSync(iosDir).find(f => f.endsWith(".xcodeproj"));
  if (!proj) return null;
  const pbx = join(iosDir, proj, "project.pbxproj");
  if (!existsSync(pbx)) return null;
  return [
    ...readFileSync(pbx, "utf8").matchAll(/PRODUCT_BUNDLE_IDENTIFIER = "?([^";\n]+)"?;/g),
  ].map(m => m[1].trim());
}

/** The channel the native project on disk was prebuilt for, or null for none recorded. */
function actualChannel() {
  if (platform === "android") {
    const manifest = join(ROOT, "android/app/src/main/AndroidManifest.xml");
    if (!existsSync(manifest)) return null;
    const m = readFileSync(manifest, "utf8").match(
      /android:name="io\.anchat\.channel"\s+android:value="([^"]+)"/,
    );
    return m ? m[1] : null;
  }
  const iosDir = join(ROOT, "ios");
  for (const dir of readdirSync(iosDir)) {
    const plist = join(iosDir, dir, "Info.plist");
    if (!existsSync(plist)) continue;
    const m = readFileSync(plist, "utf8").match(
      /<key>AnChatChannel<\/key>\s*<string>([^<]+)<\/string>/,
    );
    if (m) return m[1];
  }
  return null;
}

/** The expo major installed for this project ("57"). */
function installedSdk() {
  const pkg = require(require.resolve("expo/package.json", { paths: [ROOT] }));
  return String(pkg.version).split(".")[0];
}

/** The expo major the native project on disk was generated for, or null for none recorded. */
function actualSdk() {
  if (platform === "android") {
    const manifest = join(ROOT, "android/app/src/main/AndroidManifest.xml");
    if (!existsSync(manifest)) return null;
    const m = readFileSync(manifest, "utf8").match(
      /android:name="io\.anchat\.expo_sdk"\s+android:value="([^"]+)"/,
    );
    return m ? m[1] : null;
  }
  const iosDir = join(ROOT, "ios");
  for (const dir of readdirSync(iosDir)) {
    const plist = join(iosDir, dir, "Info.plist");
    if (!existsSync(plist)) continue;
    const m = readFileSync(plist, "utf8").match(
      /<key>AnChatExpoSdk<\/key>\s*<string>([^<]+)<\/string>/,
    );
    if (m) return m[1];
  }
  return null;
}

/**
 * The Play build's two Android files that make FCM link (plugins/withPushChannel.js):
 * the `../modules-play` autolinking search path and `google-services.json`; and
 * the APK's Gradle exclusion of ML Kit / Play Services (plugins/withChannel.js). A
 * project prebuilt for another channel with `--clean` lacks them, and one
 * prebuilt for `play` and then re-prebuilt for `direct` without `--clean` could
 * keep them. The `io.anchat.channel` value alone does not say so: it is written
 * by another plugin. Returns what is wrong, by name, or [].
 */
function pushChannelProblems() {
  if (platform !== "android") return [];
  const settings = join(ROOT, "android/settings.gradle");
  const services = join(ROOT, "android/app/google-services.json");
  const hasSearchPath =
    existsSync(settings) &&
    /searchPaths\s*=\s*\[[^\]]*\.\.\/modules-play/.test(readFileSync(settings, "utf8"));
  const hasServices = existsSync(services);
  const channel = process.env.ANCHAT_CHANNEL ?? "";
  const problems = [];
  if (channel === "play") {
    if (!hasSearchPath)
      problems.push(
        "android/settings.gradle has no ../modules-play search path (FCM would not link)",
      );
    if (!hasServices)
      problems.push("android/app/google-services.json is missing (Firebase could not start)");
  } else if (channel === "direct") {
    if (hasSearchPath)
      problems.push(
        "android/settings.gradle has the ../modules-play search path (FCM would link into the APK)",
      );
    if (hasServices)
      problems.push(
        "android/app/google-services.json is present (the APK must hold no Google file)",
      );
  }
  if (channel === "direct" || channel === "play") {
    // The APK's exclusion of ML Kit / Play Services (plugins/withChannel.js): the
    // marker is the one the plugin writes, held equal by tests/specs/qr-channel-seam.test.ts.
    const appGradle = join(ROOT, "android/app/build.gradle");
    const appGradleText = existsSync(appGradle) ? readFileSync(appGradle, "utf8") : "";
    const hasBlock = appGradleText.includes("// ANCHAT-DIRECT-NO-GOOGLE-BEGIN");
    // Every Android build leaves react-native-compressor's MP3 encoder and
    // decoder out (plugins/withChannel.js NO_MP3_GRADLE_BEGIN).
    if (!appGradleText.includes("// ANCHAT-NO-MP3-BEGIN"))
      problems.push(
        "android/app/build.gradle does not exclude the MP3 encoder and decoder (LAME and JLayer would link)",
      );
    if (channel === "direct" && !hasBlock)
      problems.push(
        "android/app/build.gradle does not exclude ML Kit and Google Play Services (expo-camera's scanner would link into the APK)",
      );
    if (channel === "play" && hasBlock)
      problems.push(
        "android/app/build.gradle excludes ML Kit and Google Play Services (the Play build's scanner would not work)",
      );
  }
  return problems;
}

const actual = actualIdentifiers();
if (actual === null) {
  // No native project yet. expo run:* prebuilds from the current environment,
  // so there is nothing that can be wrong.
  process.exit(0);
}
const wantChannel = process.env.ANCHAT_CHANNEL ?? "";
const onDiskChannel = actualChannel();
const pushProblems =
  actual.includes(expected) && onDiskChannel === wantChannel ? pushChannelProblems() : [];
const wantSdk = installedSdk();
const onDiskSdk = actualSdk();
if (
  actual.includes(expected) &&
  onDiskChannel === wantChannel &&
  pushProblems.length === 0 &&
  onDiskSdk === wantSdk
) {
  process.exit(0);
}

/**
 * Which prebuild script rebuilds the native project for THIS environment.
 *
 * Read out of package.json by matching the APP_VARIANT the caller is using,
 * rather than hardcoded, so adding a variant does not silently leave the guard
 * pointing at the wrong command. The variant is the only input: it also picks
 * the environment (app.config.js).
 */
function prebuildCommand() {
  const { scripts = {} } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const wantVariant = process.env.APP_VARIANT ?? "";
  for (const [name, body] of Object.entries(scripts)) {
    if (!name.startsWith(`prebuild:${platform}:`)) continue;
    const variant = body.match(/APP_VARIANT=(\S+)/)?.[1] ?? "";
    const channel = body.match(/ANCHAT_CHANNEL=(\S+)/)?.[1] ?? "";
    if (variant === wantVariant && channel === wantChannel) return `pnpm ${name}`;
  }
  return `APP_VARIANT=${wantVariant} ANCHAT_CHANNEL=${process.env.ANCHAT_CHANNEL ?? "<channel>"} npx expo prebuild --platform ${platform} --clean`;
}

console.error(
  [
    "",
    `  The ${platform} project in this repo builds the wrong app.`,
    "",
    `    wanted:  ${expected}, channel ${wantChannel || "(none)"}, Expo SDK ${wantSdk}`,
    `    on disk: ${actual.join(", ") || "(none found)"}, channel ${onDiskChannel ?? "(none recorded)"}, Expo SDK ${onDiskSdk ?? "(none recorded)"}`,
    ...pushProblems.map(p => `    push:    ${p}`),
    "",
    `  expo run:${platform} builds whatever is already there — it does not`,
    "  regenerate the native project when APP_VARIANT, ANCHAT_CHANNEL or the Expo SDK changes.",
    "  Building now would install the wrong app, or the right app with another",
    "  channel's native code (Play Billing in the APK, none in the Play build), or an",
    "  old SDK's generated project compiled against the installed packages.",
    "",
    "  Regenerate it first (this DELETES the native directory):",
    "",
    `    ${prebuildCommand()}`,
    "",
  ].join("\n"),
);
process.exit(1);
