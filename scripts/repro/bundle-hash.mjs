#!/usr/bin/env node
/**
 * Builds the JavaScript a release of one channel embeds, exactly as the native
 * build does, and prints a hash per file and one for the whole (docs/VERIFY_BUILD.md).
 *
 *   node scripts/repro/bundle-hash.mjs --channel <appstore|play|direct>
 *        --variant <production|development> --public-env <values.json>
 *        --out <empty dir> [--hermesc <path>]
 *
 * Steps, each what the native build runs (react-native 0.86, @expo/cli 57):
 *  1. `expo export:embed --platform <p> --dev false --minify false --reset-cache`
 *     with the app's entry (expo/scripts/resolveAppEntry), the JS bundle and its
 *     assets — the Gradle `createBundleReleaseJsAndAssets` task and
 *     react-native-xcode.sh both run this command;
 *  2. hermesc over that bundle with the platform's own flags
 *     (repro-lib.cjs `hermescArgs`), giving the Hermes bytecode file the app
 *     carries (`index.android.bundle` in an APK, `main.jsbundle` in an iOS app).
 *
 * The public configuration (EXPO_PUBLIC_*, the names .env.example lists) comes
 * from --public-env alone: every EXPO_PUBLIC_* of the calling shell is dropped,
 * and the run refuses if an env file that app.config.js or Expo would load
 * exists, since its values would replace the ones named.
 *
 * Writes into --out:
 *   shipped/            the bytecode bundle and the assets, as the app holds them
 *   intermediate/       the JS bundle and the source maps (not in the app)
 *   shipped.sha256      `<sha256>  <path>` per shipped file (shasum -a 256 -c)
 *   intermediate.sha256 the same for intermediate/
 *   build-info.json     channel, variant, public values, tool versions, hashes
 * and prints the per-file lines and `overall <sha256>` (the hash of shipped.sha256).
 *
 * Exit 0: done. Exit 2: the build could not run (usage, an env file in the way,
 * a failed export or compile).
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const lib = require("./repro-lib.cjs");
const { rulesFor, RULES } = require("../channel-scan.cjs");

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
// The variant's env file in the config overlay (scripts/deployment-config.cjs).
const deployment = require("../deployment-config.cjs");
const VARIANT_ENV_FILES = { production: "envProduction", development: "envDevelopment" };

function fail(message) {
  console.error(`[bundle-hash] ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    const v = argv[i + 1];
    if (!["--channel", "--variant", "--public-env", "--out", "--hermesc"].includes(k))
      fail(`unknown argument ${JSON.stringify(k)}`);
    if (v === undefined) fail(`${k} needs a value`);
    out[k.slice(2)] = v;
  }
  for (const k of ["channel", "variant", "public-env", "out"])
    if (!out[k])
      fail(
        "usage: node scripts/repro/bundle-hash.mjs --channel <c> --variant <v> --public-env <json> --out <dir> [--hermesc <path>]",
      );
  if (!RULES[out.channel]) fail(`unknown channel ${JSON.stringify(out.channel)}`);
  if (!VARIANT_ENV_FILES[out.variant]) fail(`unknown variant ${JSON.stringify(out.variant)}`);
  return out;
}

function walk(dir) {
  return readdirSync(dir).flatMap(name => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

function hashDir(dir) {
  return walk(dir).map(p => ({
    path: relative(dir, p).split(sep).join("/"),
    sha256: lib.sha256(readFileSync(p)),
  }));
}

// stderr is shown only when the step fails: hermesc warns about every undeclared
// global of a React Native bundle, and the warnings change nothing it writes.
function run(cmd, args, env, what) {
  const r = spawnSync(cmd, args, {
    cwd: ROOT,
    env,
    stdio: ["ignore", "ignore", "pipe"],
    maxBuffer: 256 * 1024 * 1024,
  });
  if (r.status !== 0) {
    process.stderr.write(r.stderr ?? "");
    fail(`${what} failed (exit ${r.status ?? r.signal})`);
  }
}

function capture(cmd, args) {
  const r = spawnSync(cmd, args, { cwd: ROOT, encoding: "utf8" });
  if (r.status !== 0) fail(`${cmd} ${args.join(" ")} failed (exit ${r.status ?? r.signal})`);
  return r.stdout.trim();
}

const args = parseArgs(process.argv.slice(2));
try {
  lib.checkNodeVersion(readFileSync(join(ROOT, ".nvmrc"), "utf8"), process.version);
} catch (e) {
  fail(e.message);
}
const { platform } = rulesFor(args.channel);
const OUT = resolve(args.out);
if (existsSync(OUT) && readdirSync(OUT).length > 0) fail(`${OUT} is not empty`);

for (const f of lib.interferingEnvFiles(deployment.configPath(VARIANT_ENV_FILES[args.variant])))
  if (existsSync(resolve(ROOT, f)))
    fail(
      `${resolve(ROOT, f)} exists: its values would go into the bundle instead of --public-env's. Move it away for this run.`,
    );

const names = lib.publicEnvNames(readFileSync(join(ROOT, ".env.example"), "utf8"));
let publicValues;
try {
  publicValues = lib.validatePublicEnv(
    JSON.parse(readFileSync(resolve(args["public-env"]), "utf8")),
    names,
  );
} catch (e) {
  fail(`${args["public-env"]}: ${e.message}`);
}

const env = {
  ...lib.exportEnv(process.env, publicValues, { channel: args.channel, variant: args.variant }),
  NODE_OPTIONS: process.env.NODE_OPTIONS ?? "--max-old-space-size=8192",
};

// The same resolutions android/app/build.gradle's `react {}` block makes.
const rnPkg = require.resolve("react-native/package.json", { paths: [ROOT] });
const cliFile = require.resolve("@expo/cli", {
  paths: [require.resolve("expo/package.json", { paths: [ROOT] })],
});
const entryAbs = capture(process.execPath, [
  "-e",
  "require('expo/scripts/resolveAppEntry')",
  ROOT,
  platform,
  "absolute",
]);
const entry = relative(ROOT, entryAbs);
const hermesOs = { darwin: "osx-bin", linux: "linux64-bin", win32: "win64-bin" }[process.platform];
const hermesc =
  args.hermesc ??
  join(
    dirname(require.resolve("hermes-compiler/package.json", { paths: [rnPkg] })),
    "hermesc",
    hermesOs,
    "hermesc",
  );
if (!existsSync(hermesc)) fail(`no hermesc at ${hermesc}`);

const shipped = join(OUT, "shipped");
const inter = join(OUT, "intermediate");
mkdirSync(shipped, { recursive: true });
mkdirSync(inter, { recursive: true });
const name = lib.embeddedBundleName(platform);
const jsBundle = join(inter, `${name}.js`);
const assetsDest = platform === "android" ? join(shipped, "res") : shipped;
mkdirSync(assetsDest, { recursive: true });

run(
  process.execPath,
  [
    cliFile,
    "export:embed",
    "--platform",
    platform,
    "--dev",
    "false",
    "--reset-cache",
    "--entry-file",
    entry,
    "--bundle-output",
    jsBundle,
    "--assets-dest",
    assetsDest,
    "--sourcemap-output",
    join(inter, lib.packagerMapName(platform, name)),
    // Hermes takes the bundle unminified, as both native builds pass it
    // (react-native-xcode.sh: "Hermes doesn't require JS minification"; the Gradle
    // plugin: minifyEnabled = !hermesEnabled). `true` gave another bytecode file.
    "--minify",
    "false",
  ],
  env,
  `the ${args.channel} export`,
);
const hbc = join(shipped, name);
run(hermesc, lib.hermescArgs(platform, jsBundle, hbc), env, "hermesc");
// hermesc writes its source map beside its output; it is not in the app.
const hermesMap = `${hbc}.map`;
if (existsSync(hermesMap)) renameSync(hermesMap, join(inter, `${name}.hbc.map`));

const shippedFiles = hashDir(shipped);
const interFiles = hashDir(inter);
const shippedLines = lib.manifestLines(shippedFiles);
writeFileSync(join(OUT, "shipped.sha256"), shippedLines.map(l => `${l}\n`).join(""));
writeFileSync(
  join(OUT, "intermediate.sha256"),
  lib
    .manifestLines(interFiles)
    .map(l => `${l}\n`)
    .join(""),
);
const overall = lib.overallHash(shippedFiles);
const version = p =>
  JSON.parse(readFileSync(require.resolve(`${p}/package.json`, { paths: [ROOT] }), "utf8")).version;
writeFileSync(
  join(OUT, "build-info.json"),
  `${JSON.stringify(
    {
      channel: args.channel,
      variant: args.variant,
      platform,
      public_env: publicValues,
      tools: {
        node: process.version,
        expo: version("expo"),
        "react-native": version("react-native"),
        hermesc_sha256: lib.sha256(readFileSync(hermesc)),
      },
      bundle: { file: name, sha256: lib.sha256(readFileSync(hbc)) },
      overall,
    },
    null,
    2,
  )}\n`,
);

for (const l of shippedLines) console.log(l);
console.log(`overall ${overall}`);
