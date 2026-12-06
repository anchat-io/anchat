#!/usr/bin/env node
/**
 * release-build — the production app's release builds, made on our own
 * machine, never by a hosted build service (tests/specs/build-custody.test.ts).
 * The order and what the operator does are in the operators' release notes.
 *
 *   node scripts/release-build.mjs prebuild --variant production --channel <play|direct|appstore>
 *   node scripts/release-build.mjs build    --variant production --channel <play|direct|appstore>
 *
 * (`pnpm prebuild:android:prod:play|direct`, `pnpm prebuild:ios:prod`,
 * `pnpm release:android:play|direct`, `pnpm release:ios`.) --variant and
 * --channel are required; `--variant development` makes the same build of the
 * development app into dist/rehearsal/, to rehearse the path with the dev key.
 *
 * Both refuse (exit 2), before anything is built, unless:
 *  - the variant's env file is scripts/env-pull.mjs's and every gateway in it is
 *    on the variant's network and its release namespace (the config overlay's
 *    networks.json and deployments.json `releases`; scripts/orama-network.cjs);
 *  - for Google Play, the variant's google-services file is its Firebase
 *    project's and names its package (the APK and iOS take none);
 *  - for production, BUILD_NUMBER was not released for this channel and is not
 *    below the newest release (the overlay's releases/builds.json, written by release:check);
 *  - for production, the checkout is outside the home directory (release-lib
 *    `releaseRootProblems`: Swift `#filePath` and dSYM paths would carry the user's name).
 *
 * `build` then also refuses a native project of another variant, channel or
 * Expo SDK (scripts/check-native-variant.mjs) or of another version or build
 * number than app.config.js, a missing or stale crypto core, and a channel's
 * JS bundle holding another channel's payment or push code
 * (scripts/channel-check.mjs), and native dependencies (the Android release
 * runtime classpath, `gradle :app:dependencies`, written beside the artifact;
 * the iOS Podfile.lock) other than the committed snapshots legal/THIRD_PARTY_NOTICES.md
 * is generated from, or not described for it (scripts/third-party-notices.mjs
 * --check --native-only); then builds:
 *  - Android: `bundleRelease` (play, an AAB) or `assembleRelease` (direct, an
 *    APK), signed through scripts/android-keystore.mjs, which checks the
 *    keystore's certificate first. Run it with the keystore's variables from
 *    your vault (scripts/android-keystore.mjs): no vault is named in the
 *    repository.
 *  - iOS: `xcodebuild archive`, then `-exportArchive` for App Store Connect,
 *    automatic signing for EVERY target (the app, NotificationService, the
 *    share extension: `CODE_SIGN_STYLE=Automatic DEVELOPMENT_TEAM=<app-identity.json apple_team_id>`
 *    on the command line, which xcodebuild applies to each target), with
 *    `-allowProvisioningUpdates` on both. The export is signed with the team's
 *    CLOUD-MANAGED Apple Distribution certificate, through an App Store Connect
 *    API key with the Admin role (ASC_API_KEY_ID, ASC_API_ISSUER_ID,
 *    ASC_API_KEY_P8 from your vault; scripts/asc-key.cjs: xcodebuild from a
 *    shell sees no Apple account since Xcode 26): no Distribution certificate is
 *    on this Mac, none is created or revoked (the team is at its limit), and no
 *    certificate or profile name is pinned (lib.exportOptionsPlist). It
 *    exports; the owner uploads.
 * The artifact goes to dist/release/<version>-<build>/ (gitignored) and is
 * judged again as built (`channel-check --artifact`). `pnpm release:check`
 * follows: the signatures, gitleaks, HASHES.txt.
 */

import { spawnSync } from "node:child_process";
import {
  closeSync,
  copyFileSync,
  existsSync,
  openSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  realpathSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const lib = require("./release-lib.cjs");
const asc = require("./asc-key.cjs");
const deployment = require("./deployment-config.cjs");
const minLib = require("./min-build-lib.cjs");

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const refuse = why => {
  console.error(`[release-build] ${why} — refusing`);
  process.exit(2);
};
const say = what => console.log(`[release-build] ${what}`);

const [step, ...argv] = process.argv.slice(2);
const opt = name => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
if (step !== "prebuild" && step !== "build") {
  refuse("usage: release-build.mjs <prebuild|build> --variant <v> --channel <c>");
}
const variant = opt("--variant");
const channel = opt("--channel");
if (!lib.VARIANT_NAMES.includes(variant)) {
  refuse(`--variant must be one of ${lib.VARIANT_NAMES.join(", ")}`);
}
const artifact = lib.ARTIFACTS[channel];
if (!artifact) refuse(`--channel must be one of ${Object.keys(lib.ARTIFACTS).join(", ")}`);
// The deployment's identity (the config overlay): read once the arguments are judged.
let v;
try {
  v = lib.VARIANTS[variant];
} catch (err) {
  refuse(err.message);
}
const platform = artifact.platform;

const readIf = path =>
  existsSync(join(ROOT, path)) ? readFileSync(join(ROOT, path), "utf8") : null;
const config = readFileSync(join(ROOT, "app.config.js"), "utf8");
const version = lib.repoVersion(config);
const build = minLib.repoBuildNumber(config);

// What the build reads, judged before anything runs.
const readConfig = name => {
  const path = deployment.configPath(name);
  return existsSync(path) ? readFileSync(path, "utf8") : null;
};
const problems = [...lib.envFileProblems(readConfig(v.envConfig), variant)];
if (channel === "play") {
  problems.push(...lib.googleServicesProblems(readConfig(v.googleServicesConfig), variant));
}
if (variant === "production") {
  problems.push(...lib.releaseRootProblems(realpathSync(ROOT), homedir()));
  problems.push(
    ...lib.ledgerProblems(JSON.parse(readConfig("releaseBuilds") ?? "{}"), build, channel),
  );
}
if (problems.length > 0) {
  for (const p of problems) console.error(`  ${p}`);
  refuse(`${problems.length} problem(s) for ${variant} ${channel}`);
}

// The keystore's variables reach scripts/android-keystore.mjs alone: no other
// step (an export, a prebuild, a check) carries them in its environment, where
// a tool that prints its environment on failure would print them.
const KEYSTORE_VARS = ["ANDROID_KEYSTORE_B64", "ANDROID_KEYSTORE_PASSWORD", "ANDROID_KEY_ALIAS"];
const keystoreEnv = Object.fromEntries(
  KEYSTORE_VARS.filter(name => process.env[name]).map(name => [name, process.env[name]]),
);
// Nor does an EXPO_PUBLIC_* of the shell: the values inlined into the bundle
// are the variant's env file's alone (app.config.js loads it), never one this
// shell happened to export (lib.buildEnv).
const env = {
  ...lib.buildEnv(process.env),
  APP_VARIANT: variant,
  ANCHAT_CHANNEL: channel,
  NODE_OPTIONS: "--max-old-space-size=8192",
};
const run = (what, cmd, args, opts = {}) => {
  say(what);
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: "inherit", env, ...opts });
  if (r.error) refuse(`${what}: could not run ${cmd} (${r.error.message})`);
  if (r.status !== 0) {
    console.error(`[release-build] ${what} failed (exit ${r.status ?? r.signal})`);
    process.exit(1);
  }
};

if (step === "prebuild") {
  run(
    `prebuild ${platform} for ${variant} ${channel} (deletes and regenerates ${platform}/)`,
    "npx",
    ["--no-install", "expo", "prebuild", "--platform", platform, "--clean"],
  );
  say(`prebuilt ${platform}/ for ${variant} ${channel}, ${version} (${build})`);
  process.exit(0);
}

// ── build ────────────────────────────────────────────────────────────────────
if (platform === "android") {
  for (const name of KEYSTORE_VARS) {
    if (!keystoreEnv[name]) {
      refuse(
        `${name} is not set: run it with the ${variant} ${channel} keystore's variables from your vault (scripts/android-keystore.mjs)`,
      );
    }
  }
}

const native =
  platform === "android"
    ? readIf("android/app/build.gradle")
    : (() => {
        if (!existsSync(join(ROOT, "ios"))) return null;
        const app = readdirSync(join(ROOT, "ios")).find(f => f.endsWith(".xcodeproj"));
        return app ? readIf(join("ios", app.replace(/\.xcodeproj$/, ""), "Info.plist")) : null;
      })();
const prebuildScript =
  platform === "ios"
    ? variant === "production"
      ? "pnpm prebuild:ios:prod"
      : "pnpm prebuild:ios:dev"
    : variant === "production"
      ? `pnpm prebuild:android:prod:${channel}`
      : `pnpm prebuild:android:dev:${channel}`;
if (native == null) refuse(`there is no ${platform}/ project: run \`${prebuildScript}\` first`);
const versionProblems = lib
  .nativeVersionProblems(platform, native, version, build)
  .map(p => p.replace("pnpm prebuild:<platform>:prod:…", prebuildScript));
if (versionProblems.length > 0) {
  for (const p of versionProblems) console.error(`  ${p}`);
  refuse("the native project builds another number");
}

run(`the native project is ${variant} ${channel}`, process.execPath, [
  join("scripts", "check-native-variant.mjs"),
  platform,
]);
if (platform === "ios")
  run("iOS framework markers", process.execPath, ["scripts/ios-rncore-marker.mjs"]);
run("the crypto core is built", process.execPath, ["scripts/crypto-core-check.mjs", platform]);
run(`the ${channel} bundle holds only its own channel's code`, process.execPath, [
  "scripts/channel-check.mjs",
  channel,
]);

const outDir = join(ROOT, lib.releaseDir(variant, version, build));
mkdirSync(outDir, { recursive: true });
const out = join(outDir, lib.artifactName(variant, version, build, channel));
const buildEnv = { ...env, NODE_ENV: "production" };

if (channel === "play") {
  // The copy Gradle reads (plugins/withPushChannel.js copied it at prebuild),
  // judged as the root one is and held equal to it: a prebuild from an older
  // file builds that file, whatever the root holds now.
  const copy = readIf("android/app/google-services.json");
  const copyProblems = lib.googleServicesCopyProblems(
    copy,
    readConfig(v.googleServicesConfig),
    variant,
  );
  if (copyProblems.length > 0) {
    for (const p of copyProblems) console.error(`  ${p}`);
    refuse(`android/app/google-services.json is not the build's: run \`${prebuildScript}\``);
  }
}

// The native dependencies this build resolves, transitive ones included, are
// the committed snapshots' (scripts/native-deps/, which legal/THIRD_PARTY_NOTICES.md
// is generated from) and each one is described in scripts/third-party-native.json:
// checked before building, so no release holds a component its notices do not
// name. A failure: `pnpm notices --native <key>=<the file named>`, commit, build again.
const nativeKey = platform === "android" ? `android-${channel}` : "ios";
const nativeDeps =
  platform === "android"
    ? join(outDir, `native-deps-android-${channel}.txt`)
    : join(ROOT, "ios", "Podfile.lock");
if (platform === "android") {
  // Gradle configures the app's signing, so the report runs signed as the build does.
  say(
    `gradle :app:dependencies --configuration releaseRuntimeClasspath > ${nativeDeps.slice(ROOT.length + 1)}`,
  );
  const report = openSync(nativeDeps, "w");
  const r = spawnSync(
    process.execPath,
    [
      "scripts/android-keystore.mjs",
      "--variant",
      variant,
      "--channel",
      channel,
      "--",
      join(ROOT, "android", "gradlew"),
      "-p",
      join(ROOT, "android"),
      ":app:dependencies",
      "--configuration",
      "releaseRuntimeClasspath",
      "--console=plain",
      ...lib.RELEASE_GRADLE_FLAGS,
    ],
    { cwd: ROOT, stdio: ["ignore", report, "inherit"], env: { ...buildEnv, ...keystoreEnv } },
  );
  closeSync(report);
  if (r.error) refuse(`gradle :app:dependencies: could not run (${r.error.message})`);
  if (r.status !== 0) {
    console.error(`[release-build] gradle :app:dependencies failed (exit ${r.status ?? r.signal})`);
    process.exit(1);
  }
} else if (!existsSync(nativeDeps)) {
  refuse(`there is no ios/Podfile.lock: run \`${prebuildScript}\` first`);
}
run(`the ${nativeKey} native dependencies are the notices'`, process.execPath, [
  "scripts/third-party-notices.mjs",
  "--check",
  "--native-only",
  "--native",
  `${nativeKey}=${nativeDeps}`,
]);

if (platform === "android") {
  run(
    `gradle ${artifact.gradleTask}`,
    process.execPath,
    [
      "scripts/android-keystore.mjs",
      "--variant",
      variant,
      "--channel",
      channel,
      "--",
      join(ROOT, "android", "gradlew"),
      "-p",
      join(ROOT, "android"),
      artifact.gradleTask,
      "--console=plain",
      // No daemon outlives the release build (Gradle's for 3 hours, Kotlin's
      // beside it): nothing of it stays in memory once the keystore is deleted.
      ...lib.RELEASE_GRADLE_FLAGS,
    ],
    { env: { ...buildEnv, ...keystoreEnv } },
  );
  const built =
    channel === "play"
      ? join(ROOT, "android/app/build/outputs/bundle/release/app-release.aab")
      : join(ROOT, "android/app/build/outputs/apk/release/app-release.apk");
  if (!existsSync(built)) refuse(`gradle succeeded and left no ${built}`);
  copyFileSync(built, out);
} else {
  const workspace = readdirSync(join(ROOT, "ios")).find(f => f.endsWith(".xcworkspace"));
  if (!workspace) refuse("ios/ holds no .xcworkspace: prebuild again");
  const scheme = workspace.replace(/\.xcworkspace$/, "");
  const archive = join(outDir, `${scheme}-${version}-${build}.xcarchive`);
  // The App Store Connect API key signs in for both steps (scripts/asc-key.cjs):
  // xcodebuild from a shell sees no Apple account since Xcode 26.
  let ascKey;
  try {
    ascKey = asc.openAscKey(process.env, { log: say });
  } catch (err) {
    refuse(err.message);
  }
  const ascAuth = asc.xcodebuildAuthArgs(ascKey);
  rmSync(archive, { recursive: true, force: true });
  run(
    "xcodebuild archive",
    "xcodebuild",
    [
      "-workspace",
      join(ROOT, "ios", workspace),
      "-scheme",
      scheme,
      "-configuration",
      "Release",
      "-destination",
      "generic/platform=iOS",
      "-archivePath",
      archive,
      // Xcode's intermediates inside the checkout, not ~/Library/Developer/Xcode/DerivedData:
      // the dSYMs name the Swift packages' checkouts there, and the IPA's Symbols/ carried the
      // user's home with them (build 107's first archive).
      "-derivedDataPath",
      join(ROOT, "ios", "build", "DerivedData"),
      ...ascAuth,
      "-allowProvisioningUpdates",
      ...lib.IOS_SIGNING_SETTINGS,
      // The JS bundle's source map, written beside the archive, never in the app. Without it
      // react-native-xcode.sh runs hermesc with no -output-source-map: the debug info stays in
      // main.jsbundle (some 5 MB) with the build machine's absolute path in it, and the bytecode
      // matches no rebuild (build 106, docs/VERIFY_BUILD.md). With it, hermesc runs exactly as
      // scripts/repro/repro-lib.cjs `hermescArgs("ios")` says.
      lib.iosSourcemapSetting(outDir),
      // No build machine path in the app binary or its frameworks.
      ...lib.iosPathMapSettings(ROOT, homedir()),
      "archive",
    ],
    { env: buildEnv },
  );
  const tmp = mkdtempSync(join(tmpdir(), "anchat-export-"));
  try {
    const plist = join(tmp, "ExportOptions.plist");
    writeFileSync(plist, lib.exportOptionsPlist(lib.APPLE_TEAM_ID));
    const exported = join(tmp, "export");
    run(
      "xcodebuild -exportArchive (App Store Connect)",
      "xcodebuild",
      [
        "-exportArchive",
        "-archivePath",
        archive,
        "-exportPath",
        exported,
        "-exportOptionsPlist",
        plist,
        ...ascAuth,
        "-allowProvisioningUpdates",
      ],
      { env: { ...env, PATH: lib.systemFirstPath(env.PATH) } },
    );
    const ipa = readdirSync(exported).find(f => f.endsWith(".ipa"));
    if (!ipa) refuse("the export left no .ipa");
    copyFileSync(join(exported, ipa), out);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    ascKey.close();
  }
}

run(`the built ${artifact.ext} holds only its own channel's code`, process.execPath, [
  "scripts/channel-check.mjs",
  "--artifact",
  out,
  channel,
]);
say(
  `${out.slice(ROOT.length + 1)} — next: pnpm release:check${variant === "production" ? "" : ` --dir ${lib.releaseDir(variant, version, build)}`}`,
);
