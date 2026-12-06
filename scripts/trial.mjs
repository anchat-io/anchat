#!/usr/bin/env node
/**
 * trial — the trial an account that never had a subscription is offered, set on the namespace (`trial_offer`, through the
 * admin-only `subscription-trial-offer`) and read back. It holds for the next
 * claim, with no release; trials already granted keep what they were given.
 * `--per-device on|off` is whether a phone that was given a trial can be given
 * another for another account (0154): ON where Premium is sold, OFF on the
 * development namespace, where one phone makes accounts to test with.
 * `--forget-devices` empties the table of phones that were given a trial
 * (`trial_devices`): every one of them can be given one again. Asked alone. The
 * namespace never expires those rows by itself, on purpose (see
 * `subscription-trial-offer`): one trial per device is the rule, and an expiry
 * would give a new one to a phone whose owner vanished and signed up again.
 *
 *   (the namespace's admin key in ORAMA_TOKEN, from your vault)
 *     pnpm trial --network <network> --namespace <namespace>                                  # what is held
 *   ... pnpm trial --network <network> --namespace <namespace> --tier PREMIUM --days 7 [--dry-run]
 *   ... pnpm trial --network <network> --namespace <namespace> --per-device off
 *   ... pnpm trial --network <network> --namespace <namespace> --off
 *   ... pnpm trial --network <network> --namespace <namespace> --forget-devices [--dry-run]   # every phone may be given a trial again
 *
 * Refuses (exit 2) unless the CLI points at the target (orama-target.mjs). The
 * admin key reaches the process only from the operator's vault.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { forgetTrialDevices, readTrial, setTrialOffer } from "./namespace-admin.mjs";
import { requireTarget } from "./orama-target.mjs";

const { argumentProblems } = createRequire(import.meta.url)("./trial-lib.cjs");

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const refuse = why => {
  console.error(`[trial] ${why} — refusing`);
  process.exit(2);
};
for (const problem of argumentProblems(argv)) refuse(problem);
const opt = name => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const say = o =>
  `${o.enabled ? "on" : "off"}, ${o.tier} for ${o.days} day(s), ${o.one_per_device ? "one per device" : "not limited per device"}`;

const target = requireTarget(argv, "trial", ROOT);

let read;
try {
  read = readTrial(ROOT);
} catch (err) {
  refuse(`the namespace's trial offer cannot be read: ${err.message}`);
}
const held = read.offer;
console.log(`[trial] ${target.network}/${target.namespace}: ${say(held)} (set ${held.updated_at})`);

if (argv.includes("--forget-devices")) {
  // An older deployed function answers neither number: not zero, not asked.
  if (!Number.isInteger(read.devices_marked)) {
    refuse("subscription-trial-offer does not count the trial devices: deploy it first");
  }
  console.log(`[trial] ${read.devices_marked} phone(s) hold a trial mark`);
  if (argv.includes("--dry-run")) {
    console.log("[trial] dry run — nothing forgotten");
    process.exit(0);
  }
  try {
    const forgot = forgetTrialDevices(target, "trial", ROOT);
    if (!Number.isInteger(forgot.devices_forgotten) || !Number.isInteger(forgot.devices_marked)) {
      throw new Error("the function did not say how many phones were forgotten");
    }
    console.log(
      `[trial] OK — ${forgot.devices_forgotten} phone(s) forgotten, ${forgot.devices_marked} hold a mark now`,
    );
  } catch (err) {
    console.error(`[trial] ${err.message}`);
    process.exit(2);
  }
  process.exit(0);
}

const off = argv.includes("--off");
const tier = opt("--tier");
const daysArg = opt("--days");
const perDeviceArg = opt("--per-device");
if (!off && tier === undefined && daysArg === undefined && perDeviceArg === undefined)
  process.exit(0);
if (off && (tier !== undefined || daysArg !== undefined || perDeviceArg !== undefined)) {
  refuse("--off takes no --tier, --days or --per-device");
}
if (perDeviceArg !== undefined && perDeviceArg !== "on" && perDeviceArg !== "off") {
  refuse(`--per-device is on or off, not ${perDeviceArg}`);
}

const wanted = off
  ? { enabled: false, tier: held.tier, days: held.days, one_per_device: held.one_per_device }
  : {
      enabled: true,
      tier: tier ?? held.tier,
      days: daysArg === undefined ? held.days : Number(daysArg),
      one_per_device: perDeviceArg === undefined ? held.one_per_device : perDeviceArg === "on",
    };
if (wanted.tier !== "PREMIUM" && wanted.tier !== "VIP")
  refuse(`--tier is PREMIUM or VIP, not ${wanted.tier}`);
if (!Number.isInteger(wanted.days) || wanted.days < 1 || wanted.days > 90) {
  refuse(`--days is a whole number from 1 to 90, not ${daysArg}`);
}
console.log(`[trial] to set: ${say(wanted)}`);
if (argv.includes("--dry-run")) {
  console.log("[trial] dry run — nothing set");
  process.exit(0);
}

try {
  const set = setTrialOffer(target, "trial", ROOT, wanted);
  if (
    set.enabled !== wanted.enabled ||
    set.tier !== wanted.tier ||
    set.days !== wanted.days ||
    set.one_per_device !== wanted.one_per_device
  ) {
    console.error(`[trial] FAIL — the namespace holds ${say(set)}`);
    process.exit(1);
  }
  console.log(`[trial] OK — ${target.namespace} offers ${say(set)}`);
} catch (err) {
  console.error(`[trial] ${err.message}`);
  process.exit(2);
}
