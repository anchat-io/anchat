#!/usr/bin/env node
/**
 * release-google-services — writes google-services.prod.json, the Firebase
 * configuration the production Google Play build registers its FCM token
 * with, into the config overlay (ANCHAT_CONFIG_DIR), from the operator's vault,
 * at build time only.
 *
 *   <vault> run -- pnpm release:google-services      (GOOGLE_SERVICES_JSON in the environment)
 *
 * Reads GOOGLE_SERVICES_JSON from the environment. Not a secret (the file ships
 * inside the Play app), but it is never committed (.gitignore): the vault is
 * where it lives, and this is the one way the file is made. Refuses (exit 2),
 * writing nothing, unless it is the production Firebase project and names the
 * production package alone (scripts/release-lib.cjs `googleServicesProblems`).
 * Prints nothing of its content.
 */

import { renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const lib = require("./release-lib.cjs");
const deployment = require("./deployment-config.cjs");

const refuse = why => {
  console.error(`[release-google-services] ${why} — refusing`);
  process.exit(2);
};

const text = process.env.GOOGLE_SERVICES_JSON;
if (!text) {
  refuse(
    "GOOGLE_SERVICES_JSON is not set: run it with the production Firebase config from your vault in the environment",
  );
}
const problems = lib.googleServicesProblems(text, "production");
if (problems.length > 0) refuse(problems.join("; "));

const file = deployment.configPath(lib.VARIANTS.production.googleServicesConfig);
writeFileSync(`${file}.tmp`, text.endsWith("\n") ? text : `${text}\n`, { mode: 0o600 });
renameSync(`${file}.tmp`, file);
console.log(
  `[release-google-services] ${lib.VARIANTS.production.googleServicesFile} ← the environment (Firebase ${lib.VARIANTS.production.firebaseProject}, ${lib.VARIANTS.production.id})`,
);
