#!/usr/bin/env node
/**
 * Builds the native crypto core for every place it runs.
 *
 *   node scripts/crypto-core-build.mjs [node|ios|android|all]   (default: all)
 *
 *   node     the host cdylib + its N-API bindings in tests/native/crypto-core,
 *            which is what Jest loads (one implementation everywhere);
 *   ios      native/crypto-core -> AnchatCryptoCoreFramework.xcframework
 *            (device + simulator, arm64) and the JSI turbo-module glue;
 *   android  native/crypto-core -> jniLibs/{arm64-v8a,x86_64} and the glue;
 *   swift    the Swift binding of the core's uniffi surface for the iOS notification
 *            extension, from the iOS library `ios` built:
 *            native/ios-nse/CoreBinding/{anchat_crypto_core.swift,
 *            anchat_crypto_coreFFI.h, module.modulemap}, generated files KEPT IN THE
 *            REPO (like modules/anchat-crypto-core/src/generated); the notification
 *            extension plugin compiles them (CRYPTO_CORE_LINK). Not part of
 *            `all`: it builds a uniffi-bindgen-swift of its own (native/uniffi-bindgen-swift).
 *
 * The generated TypeScript and C++ of modules/anchat-crypto-core are committed;
 * this script regenerates them from the crate, so a change to the Rust surface
 * shows up as a diff in the same commit. The binaries are not committed.
 *
 * Rust builds are capped at 4 jobs (CARGO_BUILD_JOBS) so a build on a shared
 * machine does not starve it.
 */

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const { remapConfigToml } = createRequire(import.meta.url)("./repro/repro-lib.cjs");

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CRATE = join(ROOT, "native/crypto-core");
const MODULE = join(ROOT, "modules/anchat-crypto-core");
const UBRN = join(ROOT, "node_modules/uniffi-bindgen-react-native/bin/cli.cjs");
const NODE_OUT = join(ROOT, "tests/native/crypto-core");

const env = { ...process.env, CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS ?? "4" };

// The cargo-ndk the Android slice is built with (docs/VERIFY_BUILD.md §2).
const CARGO_NDK_VERSION = "4.1.2";

// Every cargo build of the core reads this: CARGO_HOME, which differs
// per machine, is written into the library as /cargo, so the published source
// rebuilds it byte for byte. `cargo build` here passes it with `--config`; ubrn
// passes it from ubrn.config.yaml `cargoExtras` (cargo runs in the crate
// directory, so the path is relative to it).
const REMAP_CONFIG = "target/remap.toml";
function writeRemapConfig() {
  const cargoHome = process.env.CARGO_HOME ?? join(process.env.HOME ?? "", ".cargo");
  mkdirSync(join(CRATE, "target"), { recursive: true });
  writeFileSync(join(CRATE, REMAP_CONFIG), remapConfigToml(cargoHome));
}

function run(cmd, args, cwd, extraEnv = {}) {
  console.log(`\n$ (${cwd.replace(ROOT, ".")}) ${cmd} ${args.join(" ")}`);
  const r = spawnSync(cmd, args, { cwd, env: { ...env, ...extraEnv }, stdio: "inherit" });
  if (r.status !== 0) {
    console.error(
      `\ncrypto-core:build failed: ${cmd} ${args[0] ?? ""} exited ${r.status ?? r.signal}`,
    );
    process.exit(r.status ?? 1);
  }
}

function need(what, ok, fix) {
  if (!ok) {
    console.error(`crypto-core:build needs ${what}. ${fix}`);
    process.exit(2);
  }
}

function have(cmd, args = ["--version"]) {
  return spawnSync(cmd, args, { stdio: "ignore" }).status === 0;
}

function targetInstalled(triple) {
  const r = spawnSync("rustup", ["target", "list", "--installed"], { encoding: "utf8" });
  return r.status === 0 && r.stdout.split("\n").includes(triple);
}

need("a Rust toolchain", have("cargo"), "Install rustup (https://rustup.rs).");
need("the uniffi-bindgen-react-native package", existsSync(UBRN), "Run `pnpm install`.");

const what = process.argv[2] ?? "all";
if (!["node", "ios", "android", "swift", "all"].includes(what)) {
  console.error("usage: node scripts/crypto-core-build.mjs [node|ios|android|swift|all]");
  process.exit(2);
}

function buildNode() {
  run("cargo", ["build", "--release", "--locked", "--config", REMAP_CONFIG], CRATE);
  const ext = process.platform === "darwin" ? "dylib" : "so";
  const lib = `libanchat_crypto_core.${ext}`;
  rmSync(NODE_OUT, { recursive: true, force: true });
  mkdirSync(NODE_OUT, { recursive: true });
  run(
    "node",
    [
      UBRN,
      "generate",
      "napi",
      "bindings",
      "--library",
      `target/release/${lib}`,
      "--ts-dir",
      NODE_OUT,
      "--lib-colocated",
      "--no-format",
    ],
    CRATE,
  );
  copyFileSync(join(CRATE, "target/release", lib), join(NODE_OUT, lib));
}

function buildIos() {
  need(
    "macOS with Xcode",
    process.platform === "darwin" && have("xcodebuild", ["-version"]),
    "The iOS slice builds on a Mac.",
  );
  for (const t of ["aarch64-apple-ios", "aarch64-apple-ios-sim"]) {
    need(`the Rust target ${t}`, targetInstalled(t), `Run \`rustup target add ${t}\`.`);
  }
  run(
    "node",
    [UBRN, "build", "ios", "--config", "ubrn.config.yaml", "--release", "--and-generate"],
    MODULE,
  );
}

function buildAndroid() {
  const sdk =
    process.env.ANDROID_HOME ??
    process.env.ANDROID_SDK_ROOT ??
    join(process.env.HOME ?? "", "Library/Android/sdk");
  const ndk = process.env.ANDROID_NDK_HOME ?? join(sdk, "ndk", "27.1.12297006");
  need(
    "the Android NDK 27.1.12297006 (the one React Native 0.81 builds with)",
    existsSync(ndk),
    "Install it with the SDK manager or set ANDROID_NDK_HOME.",
  );
  const ndkTool = spawnSync("cargo", ["ndk", "--version"], { encoding: "utf8" });
  need(
    `cargo-ndk ${CARGO_NDK_VERSION}`,
    ndkTool.status === 0 && ndkTool.stdout.trim() === `cargo-ndk ${CARGO_NDK_VERSION}`,
    `Run \`cargo install cargo-ndk --version ${CARGO_NDK_VERSION} --locked\` (found: ${ndkTool.status === 0 ? ndkTool.stdout.trim() : "none"}).`,
  );
  for (const t of ["aarch64-linux-android", "x86_64-linux-android"]) {
    need(`the Rust target ${t}`, targetInstalled(t), `Run \`rustup target add ${t}\`.`);
  }
  run(
    "node",
    [UBRN, "build", "android", "--config", "ubrn.config.yaml", "--release", "--and-generate"],
    MODULE,
    {
      ANDROID_NDK_HOME: ndk,
    },
  );
}

function buildSwift() {
  const lib = join(CRATE, "target/aarch64-apple-ios/release/libanchat_crypto_core.a");
  need("the iOS library (run `pnpm crypto-core:build:ios` first)", existsSync(lib), "");
  const BINDGEN = join(ROOT, "native/uniffi-bindgen-swift");
  run("cargo", ["build", "--release", "--locked"], BINDGEN);
  const out = join(ROOT, "native/ios-nse/CoreBinding");
  // The folder's licence (MPL-2.0, uniffi's templates) is REUSE.toml's, by path:
  // what this writes needs no header of its own to keep it.
  rmSync(out, { recursive: true, force: true });
  // Library mode reads the uniffi metadata out of the built library's symbols, from the crate's own directory.
  run(
    join(BINDGEN, "target/release/anchat-uniffi-bindgen-swift"),
    [
      lib,
      out,
      "--swift-sources",
      "--headers",
      "--modulemap",
      // The name the generated Swift imports (`#if canImport(anchat_crypto_coreFFI)`).
      "--module-name",
      "anchat_crypto_coreFFI",
    ],
    CRATE,
  );
  // The extension's header folder is a module map named as clang looks for it.
  renameSync(join(out, "anchat_crypto_core.modulemap"), join(out, "module.modulemap"));
}

if (what !== "swift") writeRemapConfig();
if (what === "node" || what === "all") buildNode();
if (what === "ios" || what === "all") buildIos();
if (what === "android" || what === "all") buildAndroid();
if (what === "swift") buildSwift();
console.log("\ncrypto-core:build done");
