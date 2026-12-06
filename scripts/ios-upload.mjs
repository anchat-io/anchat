#!/usr/bin/env node
/**
 * ios-upload — sends an App Store IPA built on our own machine to App Store Connect
 * (TestFlight, then review), directly from this Mac to Apple, through Apple's own
 * uploader (`xcrun altool`, the Transporter engine in Xcode). Release
 * binaries are built and sent only by machines we control; nothing passes through a
 * third party's service on the way to Apple.
 *
 *   node scripts/ios-upload.mjs <path/to/App.ipa>
 *   (ASC_API_KEY_ID, ASC_API_ISSUER_ID and ASC_API_KEY_P8 in the environment, from your vault)
 *
 * Authentication is an App Store Connect API key the owner holds, the one the
 * release build signs in with (scripts/asc-key.cjs): its private key goes to
 * altool as a 0600 file for the length of the run, deleted on every way out,
 * and never reaches altool's environment or the output.
 *
 * The IPA must be an App Store export (Xcode archive, then export with the method
 * `app-store-connect`). Apple refuses an ad hoc or development IPA at validation, and the
 * script stops there: it validates first and uploads only what validated.
 */

import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const asc = createRequire(import.meta.url)("./asc-key.cjs");

const refuse = why => {
  console.error(`[ios-upload] ${why} — refusing`);
  process.exit(2);
};

const ipaArg = process.argv[2];
if (!ipaArg) refuse("usage: node scripts/ios-upload.mjs <path/to/App.ipa>");
const ipa = resolve(ipaArg);
if (!ipa.endsWith(".ipa")) refuse(`${ipa} is not an .ipa`);
if (!existsSync(ipa) || !statSync(ipa).isFile()) refuse(`${ipa} does not exist`);

let key;
try {
  key = asc.openAscKey(process.env, { log: m => console.log(`[ios-upload] ${m}`) });
} catch (err) {
  refuse(err.message);
}
const auth = asc.altoolAuthArgs(key);
const env = asc.withoutAscKey(process.env);

function altool(step, args) {
  console.log(`[ios-upload] ${step}: ${ipa}`);
  const r = spawnSync("xcrun", ["altool", ...args, "-f", ipa, ...auth], {
    stdio: "inherit",
    env,
  });
  if (r.error) {
    console.error(`[ios-upload] ${step}: could not run xcrun altool (${r.error.message})`);
    process.exit(1);
  }
  if (r.status !== 0) {
    console.error(`[ios-upload] ${step} failed (altool exited ${r.status ?? r.signal})`);
    process.exit(1);
  }
}

altool("validate", ["--validate-app"]);
altool("upload", ["--upload-app"]);
console.log(
  "[ios-upload] uploaded; App Store Connect processes the build before TestFlight shows it",
);
