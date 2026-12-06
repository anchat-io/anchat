#!/usr/bin/env node
/**
 * Refuse to build an app without the native crypto core.
 *
 *   node scripts/crypto-core-check.mjs <ios|android>
 *
 * The core's binaries are build outputs (not committed). `expo run:*` would
 * otherwise start a native build that fails deep inside CMake or Xcode with a
 * missing library, or worse, ships a stale one. This names the command instead.
 * It also refuses a binary older than the crate it was built from, because a
 * stale core is refused at launch by version only when the version moved.
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const platform = process.argv[2];
if (platform !== "ios" && platform !== "android") {
  console.error("usage: node scripts/crypto-core-check.mjs <ios|android>");
  process.exit(2);
}

const MODULE = join(ROOT, "modules/anchat-crypto-core");
const CRATE = join(ROOT, "native/crypto-core");
const artifacts =
  platform === "ios"
    ? [join(MODULE, "AnchatCryptoCoreFramework.xcframework")]
    : ["arm64-v8a", "x86_64"].map(abi =>
        join(MODULE, "android/src/main/jniLibs", abi, "libanchat_crypto_core.a"),
      );

function newest(dir) {
  let t = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "target") continue;
    const p = join(dir, e.name);
    t = Math.max(t, e.isDirectory() ? newest(p) : statSync(p).mtimeMs);
  }
  return t;
}

const missing = artifacts.filter(a => !existsSync(a));
if (missing.length) {
  console.error(
    `[crypto-core] the native crypto core is not built for ${platform}:\n  ${missing
      .map(m => m.replace(`${ROOT}/`, ""))
      .join(
        "\n  ",
      )}\nRun \`pnpm crypto-core:build:${platform}\` (needs a Rust toolchain), then build the app again.`,
  );
  process.exit(1);
}

const sourceTime = newest(join(CRATE, "src"));
const stale = artifacts.filter(a => statSync(a).mtimeMs < sourceTime);
if (stale.length) {
  console.error(
    `[crypto-core] the native crypto core for ${platform} is older than native/crypto-core/src.\nRun \`pnpm crypto-core:build:${platform}\`, then build the app again.`,
  );
  process.exit(1);
}
