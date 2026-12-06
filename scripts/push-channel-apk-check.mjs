/**
 * Proves on a BUILT APK that push followed its channel (the rules
 * are scripts/push-channel-scan.cjs):
 *
 *   node scripts/push-channel-apk-check.mjs <app.apk> direct
 *       The APK holds no FCM and no other Firebase / Google Play Services code:
 *       no manifest entry, no class its dex files define, no
 *       google-services.json and none of the resources that plugin generates.
 *   node scripts/push-channel-apk-check.mjs <app.apk> play
 *       The Play build holds the FCM service, and declares no ntfy foreground
 *       service, no boot receiver, no specialUse permission and no battery
 *       exemption; no Firebase Analytics.
 *   Both: no MP3 encoder or decoder (LAME's classes and libandroidlame.so,
 *   JLayer's classes), which react-native-compressor would bring.
 *
 * It reads; it builds nothing. The manifest is read with `aapt2` from the
 * Android SDK's build-tools (ANDROID_HOME / ANDROID_SDK_ROOT, else
 * ~/Library/Android/sdk), the classes from the dex files themselves.
 *
 * Exit 0: clean. Exit 1: findings (each printed with the rule it breaks).
 * Exit 2: the check could not run (usage, no aapt2, an unreadable file).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { judgeApk, definedClasses, manifestNamesOf } = require("./push-channel-scan.cjs");

function fail(message) {
  console.error(`[push-channel-apk-check] ${message}`);
  process.exit(2);
}

/** The newest build-tools' aapt2. */
function findAapt2() {
  const roots = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    join(homedir(), "Library", "Android", "sdk"),
  ].filter(Boolean);
  for (const root of roots) {
    const tools = join(root, "build-tools");
    if (!existsSync(tools)) continue;
    const versions = readdirSync(tools).sort((a, b) =>
      b.localeCompare(a, undefined, { numeric: true }),
    );
    for (const version of versions) {
      const aapt2 = join(tools, version, "aapt2");
      if (existsSync(aapt2)) return aapt2;
    }
  }
  return fail(
    "no aapt2 found: set ANDROID_HOME to the Android SDK (its build-tools hold aapt2), the manifest cannot be read without it",
  );
}

function run(command, args) {
  const out = spawnSync(command, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (out.status !== 0) fail(`${command} ${args.join(" ")} failed: ${out.stderr || out.error}`);
  return out.stdout;
}

const [apkPath, channel] = process.argv.slice(2);
if (!apkPath || (channel !== "direct" && channel !== "play")) {
  fail("usage: node scripts/push-channel-apk-check.mjs <app.apk> <direct|play>");
}
if (!existsSync(apkPath)) fail(`no such file: ${apkPath}`);

const entries = run("unzip", ["-Z1", apkPath]).split("\n").filter(Boolean);
const out = mkdtempSync(join(tmpdir(), "push-channel-apk-"));
let apk;
try {
  const wanted = entries.filter(e => /^classes\d*\.dex$/.test(e) || e === "resources.arsc");
  if (!wanted.includes("resources.arsc")) fail(`${apkPath} has no resources.arsc: not an APK`);
  const unzip = spawnSync("unzip", ["-q", "-o", apkPath, ...wanted, "-d", out], {
    stdio: "inherit",
  });
  if (unzip.status !== 0) fail(`could not unpack ${apkPath}`);
  const dexFiles = wanted.filter(e => e.endsWith(".dex"));
  if (dexFiles.length === 0) fail(`${apkPath} has no dex file`);
  apk = {
    entries,
    resources: readFileSync(join(out, "resources.arsc")),
    classes: dexFiles.flatMap(name => definedClasses(readFileSync(join(out, name)))),
    manifestNames: manifestNamesOf(
      run(findAapt2(), ["dump", "xmltree", "--file", "AndroidManifest.xml", apkPath]),
    ),
  };
} finally {
  rmSync(out, { recursive: true, force: true });
}
if (apk.manifestNames.length === 0)
  fail("the manifest dump named nothing: the aapt2 output was not understood");

const findings = judgeApk(channel, apk);
console.log(
  `[push-channel-apk-check] ${channel}: ${apk.classes.length} classes, ${apk.manifestNames.length} manifest names, ${entries.length} files read from ${apkPath}`,
);
if (findings.length === 0) {
  console.log(`[push-channel-apk-check] ${channel}: clean`);
  process.exit(0);
}
for (const f of findings) {
  const verb = f.kind === "missing" ? "lacks" : "holds";
  console.error(`[push-channel-apk-check] ${channel}: rule ${f.rule}: the APK ${verb} ${f.what}:`);
  for (const item of f.found) console.error(`    ${item}`);
}
process.exit(1);
