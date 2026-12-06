#!/usr/bin/env node
/**
 * min-build — the oldest build a namespace admits, set in
 * one place for both of its gates: the rpc-router's (`app_min_builds`, through
 * the admin-only `app-min-build`) and the gateway's attestation policy
 * (`android.min_version_code`, `ios.min_bundle_version`), in the mode the
 * gateway holds now. Read back from both afterwards.
 *
 *   (the namespace's admin key in ORAMA_TOKEN, from your vault)
 *     pnpm min-build --network <network> --namespace <namespace>                       # what is held, and the repo's build
 *   ... pnpm min-build --network <network> --namespace <namespace> --both 12 [--dry-run]
 *   ... pnpm min-build --network <network> --namespace <namespace> --ios 12 --android 14
 *
 * A build number is app.config.js `BUILD_NUMBER` (iOS CFBundleVersion, Android
 * versionCode); a minimum above it would refuse the newest build too, and is
 * refused. Refuses (exit 2) unless the CLI points at the target.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import identity from "./app-identity.cjs";
import deployment from "./deployment-config.cjs";
import attestLib from "./attest-policy-lib.cjs";
import lib from "./min-build-lib.cjs";
import { applyPolicy, heldPolicy, readMinimums, setMinimums } from "./namespace-admin.mjs";
import { requireTarget } from "./orama-target.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const opt = name => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const refuse = why => {
  console.error(`[min-build] ${why} — refusing`);
  process.exit(2);
};

const target = requireTarget(argv, "min-build", ROOT);
const buildNumber = lib.repoBuildNumber(readFileSync(join(ROOT, "app.config.js"), "utf8"));
const { problems, minimums: wanted } = lib.requestedMinimums(argv, buildNumber);
if (problems.length > 0) {
  for (const p of problems) console.error(`  ${p}`);
  refuse(`${problems.length} problem(s)`);
}

try {
  const held = readMinimums(ROOT);
  const policy = await heldPolicy(target);
  const gatewaySays = `gateway iOS ${JSON.stringify(policy?.ios?.min_bundle_version ?? null)} / Android ${policy?.android?.min_version_code ?? null}`;
  console.log(
    `[min-build] ${target.network}/${target.namespace}: router iOS ${held.ios} / Android ${held.android}, ${gatewaySays}, mode ${policy?.mode}; this repo builds ${buildNumber}`,
  );
  if (!wanted) process.exit(0);

  let manifest;
  try {
    manifest = deployment.readConfigJson("attestationPolicy");
  } catch (err) {
    refuse(err.message);
  }
  const mode = policy?.mode;
  const { problems: policyProblems, body } = attestLib.policyFor(
    manifest,
    opt("--variant"),
    mode,
    wanted,
  );
  let ids;
  try {
    ids = identity.appIdentity(process.env).ids;
  } catch (err) {
    refuse(err.message);
  }
  policyProblems.push(...attestLib.identityProblems(manifest, opt("--variant"), ids));
  if (policyProblems.length > 0) {
    for (const p of policyProblems) console.error(`  ${p}`);
    refuse("the policy cannot carry these minimums");
  }
  console.log(
    `[min-build] to set: iOS ${wanted.ios} / Android ${wanted.android}, gateway in ${mode}`,
  );
  if (argv.includes("--dry-run")) {
    console.log("[min-build] dry run — nothing set");
    process.exit(0);
  }

  // The router first: it holds every build to its minimum, attested or not.
  const set = setMinimums(target, "min-build", ROOT, wanted);
  if (set.ios !== wanted.ios || set.android !== wanted.android) {
    console.error(`[min-build] FAIL — the router holds iOS ${set.ios} / Android ${set.android}`);
    process.exit(1);
  }
  const { wrong } = await applyPolicy(target, "min-build", ROOT, body);
  if (wrong.length > 0) {
    for (const p of wrong) console.error(`  ${p}`);
    console.error("[min-build] FAIL — the router holds the new minimums, the gateway does not");
    process.exit(1);
  }
  console.log(
    `[min-build] OK — iOS ${wanted.ios} / Android ${wanted.android}: the router (every open socket within a minute) and the gateway`,
  );
} catch (err) {
  console.error(`[min-build] ${err.message}`);
  process.exit(2);
}
