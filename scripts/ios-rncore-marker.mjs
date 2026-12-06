/**
 * Make the Debug/Release markers of iOS's prebuilt frameworks tell the truth before a build.
 *
 * React Native ≥0.81 ships React as a prebuilt xcframework (`Pods/React-Core-prebuilt`), and Expo
 * SDK 57 ships its modules precompiled (`Pods/<Pod>/<Pod>.xcframework`, `EXPO_USE_PRECOMPILED_MODULES`).
 * Both swap Debug and Release at build time, and both decide from a marker, not from what is in
 * place: React Native's `replace-rncore-version.js` reads `React-Core-prebuilt/.last_build_configuration`
 * (and with none assumes Debug), Expo's `replace-xcframework.js` reads
 * `<Pod>/artifacts/.last_build_configuration` (and skips when it names the configuration built).
 *
 * Once, after a local Release build and a later `pod install`, the markers said Debug/debug
 * while every one of these frameworks held its RELEASE build. The Debug build then (1) failed to
 * link (`_OBJC_CLASS_$_RCTPackagerConnection`, a class only React's Debug core has) and, once React
 * was swapped, (2) crashed at launch (SIGSEGV in `Props::Props` from ExpoModulesCore: a Release
 * ExpoModulesCore against a Debug React). Two builds and a clean rebuild were lost to it.
 *
 * So, before an iOS build, each marker is checked against the binary in place:
 *  - React's core: which configuration it is, from its symbols; the marker is rewritten to say so;
 *  - each Expo pod: the binary is compared with the marked tarball's; a marker that lies is removed,
 *    so Expo's phase extracts the configuration being built.
 * Nothing is downloaded or swapped here; the frameworks' own phases do that.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const { configurationOf, rncoreMarkerFix, expoMarkerLies } = createRequire(import.meta.url)(
  "./ios-rncore-lib.cjs",
);

const PODS = join("ios", "Pods");
const sha = buffer => createHash("sha256").update(buffer).digest("hex");
const readMarker = file => (existsSync(file) ? readFileSync(file, "utf8").trim() : null);

function checkReactCore() {
  const dir = join(PODS, "React-Core-prebuilt");
  const binary = join(dir, "React.xcframework", "ios-arm64", "React.framework", "React");
  if (!existsSync(binary)) return; // built from source, or no pods yet
  const marker = join(dir, ".last_build_configuration");
  const symbols = execFileSync("nm", ["-gU", binary], { encoding: "utf8", maxBuffer: 256 << 20 });
  const fix = rncoreMarkerFix(readMarker(marker), configurationOf(symbols));
  if (fix === null) return;
  writeFileSync(marker, fix);
  console.log(`[ios-rncore] React-Core-prebuilt holds the ${fix} core: marked ${fix}`);
}

function checkExpoPod(pod) {
  const marker = join(PODS, pod, "artifacts", ".last_build_configuration");
  const marked = readMarker(marker);
  if (marked === null) return;
  const binary = join(PODS, pod, `${pod}.xcframework`, "ios-arm64", `${pod}.framework`, pod);
  const tarball = join(PODS, pod, "artifacts", `${pod}-${marked}.tar.gz`);
  if (!existsSync(binary) || !existsSync(tarball)) return;
  const entry = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8", maxBuffer: 64 << 20 })
    .split("\n")
    .find(line => line.endsWith(`ios-arm64/${pod}.framework/${pod}`));
  if (!entry) return;
  const markedBinary = execFileSync("tar", ["-xzOf", tarball, entry], { maxBuffer: 512 << 20 });
  if (!expoMarkerLies(marked, sha(readFileSync(binary)), sha(markedBinary))) return;
  rmSync(marker);
  console.log(
    `[ios-rncore] ${pod} did not hold its ${marked} build: marker removed, Expo re-extracts it`,
  );
}

function main() {
  if (!existsSync(PODS)) return;
  checkReactCore();
  for (const pod of readdirSync(PODS)) {
    if (existsSync(join(PODS, pod, "artifacts"))) checkExpoPod(pod);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main();
