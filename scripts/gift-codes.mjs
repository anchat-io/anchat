#!/usr/bin/env node
/**
 * gift-codes — the gift codes of a namespace: create,
 * list, revoke, and see who redeemed. `gift_codes` and `gift_redemptions`, through
 * the admin-only `subscription-gift-admin`; accounts redeem a code in
 * Premium/Subscription (`subscription-gift-redeem`).
 *
 *   (the namespace's admin key in ORAMA_TOKEN, from your vault)
 *     pnpm gift --network <network> --namespace <namespace> create --tier VIP --period 6mo [--uses N] [--expires-days D] [--note "..."] [--dry-run]
 *   ... pnpm gift --network <network> --namespace <namespace> list
 *   ... pnpm gift --network <network> --namespace <namespace> revoke <code or hash> [--dry-run]
 *   ... pnpm gift --network <network> --namespace <namespace> redemptions <code or hash>
 *
 * THE CODE IS DRAWN HERE and printed once, on this machine: `crypto.randomBytes`
 * (80 bits), 16 characters of Crockford base32 shown as XXXX-XXXX-XXXX-XXXX. The
 * namespace is sent the SHA-256 of the canonical code and nothing else, so no
 * code can be listed or recovered afterwards: keep what is printed. `revoke` and
 * `redemptions` take the code (any spelling) or the hash `list` shows.
 *
 * Refuses (exit 2) unless the CLI points at the target (orama-target.mjs) and the
 * admin key reached the process from the operator's vault. Names the network and
 * the namespace before it writes.
 */

import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import {
  createGiftCode,
  giftRedemptions,
  listGiftCodes,
  revokeGiftCode,
} from "./namespace-admin.mjs";
import { requireTarget } from "./orama-target.mjs";

const lib = createRequire(import.meta.url)("./gift-code-lib.cjs");

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const refuse = why => {
  console.error(`[gift] ${why} — refusing`);
  process.exit(2);
};
for (const problem of lib.argumentProblems(argv)) refuse(problem);

// The command and its argument: the first word that is neither a flag nor a flag's value.
const VALUED = [
  "--network",
  "--namespace",
  "--tier",
  "--period",
  "--uses",
  "--expires-days",
  "--note",
];
const words = [];
for (let i = 0; i < argv.length; i++) {
  if (VALUED.includes(argv[i])) i++;
  else if (!argv[i].startsWith("--")) words.push(argv[i]);
}
const [command, argument] = words;
const opt = name => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const dryRun = argv.includes("--dry-run");

const target = requireTarget(argv, "gift", ROOT);
console.log(`[gift] ${target.network}/${target.namespace}`);

const day = 24 * 60 * 60 * 1000;
const when = ms => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + "Z";
const line = (c, now) =>
  `${c.code_hash.slice(0, 12)}  ${c.tier.padEnd(7)} ${c.period.padEnd(3)}  ${String(
    c.redeemed_count,
  ).padStart(
    4,
  )}/${String(c.max_redemptions).padEnd(4)}  ${lib.statusOf(c, now).padEnd(8)} until ${when(c.expires_at)}${
    c.note ? `  "${c.note}"` : ""
  }`;

try {
  if (command === "list") {
    const { codes, now } = listGiftCodes(ROOT);
    if (!Array.isArray(codes) || !Number.isInteger(now))
      throw new Error("the function answered no list");
    console.log("[gift] hash          tier    per  used/max    status   expiry");
    for (const c of codes) console.log(`[gift] ${line(c, now)}`);
    console.log(`[gift] ${codes.length} code(s)`);
  } else if (command === "create") {
    const fields = {
      tier: opt("--tier"),
      period: opt("--period"),
      max_redemptions: opt("--uses") === undefined ? lib.DEFAULT_USES : Number(opt("--uses")),
      expires_at:
        Date.now() +
        (opt("--expires-days") === undefined
          ? lib.DEFAULT_EXPIRES_DAYS
          : Number(opt("--expires-days"))) *
          day,
    };
    if (opt("--note") !== undefined) fields.note = opt("--note");
    console.log(
      `[gift] to create: ${fields.tier} for ${fields.period}, ${fields.max_redemptions} use(s), until ${when(
        fields.expires_at,
      )}${fields.note ? `, "${fields.note}"` : ""}`,
    );
    if (dryRun) {
      console.log("[gift] dry run — nothing drawn, nothing created");
      process.exit(0);
    }
    const canonical = lib.codeFromBytes(randomBytes(lib.CODE_BYTES));
    const hash = lib.hashOf(canonical);
    let made;
    try {
      made = createGiftCode(target, "gift", ROOT, { ...fields, code_hash: hash });
    } catch (err) {
      // Whether the namespace holds the row is not known: the hash lets the
      // operator look (`redemptions <hash>`); the code was never shown.
      console.error(`[gift] ${err.message}`);
      console.error(
        `[gift] the code was not shown. If the namespace holds hash ${hash}, revoke it.`,
      );
      process.exit(2);
    }
    if (made.code_hash !== hash || made.tier !== fields.tier || made.period !== fields.period) {
      throw new Error(`the namespace holds ${JSON.stringify(made)}, not what was asked`);
    }
    console.log(
      `[gift] OK — ${made.tier} for ${made.period}, ${made.max_redemptions} use(s), until ${when(made.expires_at)}`,
    );
    console.log("[gift] THE CODE, shown once (the namespace holds only its hash):");
    console.log("");
    console.log(`    ${lib.format(canonical)}`);
    console.log("");
  } else {
    const hash = lib.hashFromArgument(argument);
    if (command === "revoke") {
      const before = giftRedemptions(ROOT, hash);
      console.log(`[gift] ${line(before.code, Date.now())}`);
      if (dryRun) {
        console.log("[gift] dry run — nothing revoked");
        process.exit(0);
      }
      const done = revokeGiftCode(target, "gift", ROOT, hash);
      if (done.code.revoked_at === null) throw new Error("the namespace did not revoke it");
      console.log(
        done.revoked_now
          ? `[gift] OK — revoked; ${done.code.redeemed_count} redemption(s) already made keep their subscription`
          : `[gift] it was revoked already (${when(done.code.revoked_at)})`,
      );
    } else {
      const answer = giftRedemptions(ROOT, hash);
      console.log(`[gift] ${line(answer.code, Date.now())}`);
      for (const r of answer.redemptions)
        console.log(`[gift]   ${when(r.redeemed_at)}  ${r.user_id}`);
      console.log(`[gift] ${answer.redemptions.length} redemption(s)`);
    }
  }
} catch (err) {
  console.error(`[gift] ${err.message}`);
  process.exit(2);
}
