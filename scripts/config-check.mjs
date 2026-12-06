#!/usr/bin/env node
/**
 * config-check — holds a deployment's config overlay (ANCHAT_CONFIG_DIR,
 * default ./config.local/; scripts/deployment-config.cjs) to every reader that
 * will read it: the app identity, the pinned keys under the app's own parsers,
 * the namespace-key manifest, the development namespace and the attestation
 * policy. The repository holds no overlay, so this is the operator's check,
 * run after each change to it (docs/run-your-own.md):
 *
 *   ANCHAT_CONFIG_DIR=<dir> pnpm config:check
 *
 * Runs tests/overlay/overlay-check.ts (tests/jest.overlay.config.cjs). Needs
 * the tests package installed and the crypto core's Node binding
 * (`pnpm crypto-core:build:node`). Exit 0 fit, 1 not, 2 could not run.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const { configDir } = require("./deployment-config.cjs");

let dir;
try {
  dir = configDir();
} catch (e) {
  console.error(`[config-check] ${e.message}`);
  process.exit(2);
}
if (!existsSync(dir)) {
  console.error(
    `[config-check] ${dir} does not exist: create the config overlay first (docs/run-your-own.md)`,
  );
  process.exit(2);
}
console.log(`[config-check] ${dir}`);
const run = spawnSync(
  "pnpm",
  ["--filter", "@anchat/tests", "exec", "jest", "-c", "jest.overlay.config.cjs"],
  {
    cwd: ROOT,
    stdio: "inherit",
    env: { ...process.env, ANCHAT_CONFIG_DIR: dir, ANCHAT_OVERLAY_CHECK_DIR: dir },
  },
);
if (run.error) {
  console.error(`[config-check] could not run jest: ${run.error.message}`);
  process.exit(2);
}
process.exit(run.status === 0 ? 0 : 1);
