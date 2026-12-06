#!/usr/bin/env node
/**
 * reserved-names — the names a namespace reserves, and the one-time grants
 * that let one account take a held name. Through the
 * admin-only `reserved-name-admin` (internal: true).
 *
 *   <vault> run -- \
 *     pnpm reserved-names --network <network> --namespace <namespace> hold <name> [--note "…"]
 *   ... pnpm reserved-names … hold --from-file <path outside the repo> [--note "…"]
 *   ... pnpm reserved-names … release <name>
 *   ... pnpm reserved-names … hold --contains <pattern> [--note "…"]
 *   ... pnpm reserved-names … hold --contains --from-file <path outside the repo>
 *   ... pnpm reserved-names … release --contains <pattern>
 *   ... pnpm reserved-names … grant --all --to-username <current username>
 *   ... pnpm reserved-names … revoke --all --to-username <current username>
 *   ... pnpm reserved-names … grant <name> --kind username|slug --to-username <current username> --hours <1-72>
 *   ... pnpm reserved-names … revoke <name> --kind username|slug
 *   ... pnpm reserved-names … list
 *
 * No reserved name is written in the repo: a new namespace reserves nothing
 * until its operator loads its list from a file kept elsewhere (the ops repo).
 * `hold --from-file` reads one name a line and prints COUNTS only; a path
 * inside this repo is refused. A grant is to an ACCOUNT, by its current
 * username: the account signs up with any free name, is granted the held one,
 * and takes it in Settings (a username) or on its group (a slug). A pattern
 * (`--contains`) reserves every name containing it, `_` and `-` taken out. A
 * standing grant (`--all`) lets one account take any reserved name but a
 * takedown's slug, until revoked.
 *
 * Refuses (exit 2) unless the CLI points at the target (orama-target.mjs) and the
 * admin key reached the process through the vault run.
 */

import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { changeReservedNames, listReservedNames } from "./namespace-admin.mjs";
import { requireTarget } from "./orama-target.mjs";

const lib = createRequire(import.meta.url)("./reserved-names-lib.cjs");

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TAG = "reserved-names";
const argv = process.argv.slice(2);
const refuse = why => {
  console.error(`[${TAG}] ${why} — refusing`);
  process.exit(2);
};
for (const problem of lib.argumentProblems(argv)) refuse(problem);

const [command, argument] = lib.commandWords(argv);
const opt = name => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const dryRun = argv.includes("--dry-run");
const contains = argv.includes("--contains");
const all = argv.includes("--all");
if (contains && command !== "hold" && command !== "release")
  refuse("--contains goes with hold or release");
if (all && command !== "grant" && command !== "revoke") refuse("--all goes with grant or revoke");
const fromFile = opt("--from-file");
if (fromFile !== undefined) {
  if (command !== "hold" || argument !== undefined)
    refuse("--from-file goes with hold, and no name");
  const problem = lib.listFileProblem(fromFile, ROOT, realpathSync);
  if (problem) refuse(problem);
}

const target = requireTarget(argv, TAG, ROOT);
console.log(`[${TAG}] ${target.network}/${target.namespace}`);

const when = ms => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + "Z";
const send = request => changeReservedNames(target, TAG, ROOT, request);

try {
  if (command === "list") {
    const { holds, grants, patterns, standing } = listReservedNames(ROOT);
    if (![holds, grants, patterns, standing].every(Array.isArray))
      throw new Error("the function answered no list");
    console.log(`[${TAG}] ${holds.length} held name(s); not printed (the list is the ops repo's)`);
    for (const p of patterns)
      console.log(`[${TAG}] pattern: ${p.pattern}  since ${when(p.created_at)}`);
    console.log(`[${TAG}] ${patterns.length} pattern(s)`);
    for (const a of standing)
      console.log(`[${TAG}] standing grant: ${a.account}  since ${when(a.created_at)}`);
    for (const h of holds.filter(h => h.reason === "takedown")) {
      console.log(`[${TAG}] takedown hold: ${h.name}  since ${when(h.created_at)}`);
    }
    for (const g of grants) {
      console.log(`[${TAG}] grant: ${g.kind.padEnd(8)} ${g.name}  until ${when(g.expires_at)}`);
    }
    console.log(`[${TAG}] ${grants.length} live grant(s)`);
  } else if (command === "hold" && contains && fromFile !== undefined) {
    const patterns = lib.namesOf(readFileSync(fromFile, "utf8"));
    console.log(`[${TAG}] ${patterns.length} pattern(s) in the file`);
    if (dryRun) {
      console.log(`[${TAG}] dry run — nothing held`);
      process.exit(0);
    }
    const answers = lib.chunks(patterns).map(part =>
      send({
        action: "hold-patterns",
        patterns: part,
        ...(opt("--note") ? { note: opt("--note") } : {}),
      }),
    );
    const c = lib.sumCounts(answers, ["held_now", "held_already", "refused"]);
    console.log(
      `[${TAG}] OK — ${c.held_now} pattern(s) held now, ${c.held_already} held already, ${c.refused} refused (not 3-20 a-z0-9, or repeated)`,
    );
  } else if (command === "hold" && contains) {
    const request = lib.holdPatternRequest(argument, opt("--note"));
    if (dryRun) {
      console.log(`[${TAG}] dry run — nothing held`);
      process.exit(0);
    }
    const a = send(request);
    console.log(
      a.held_now ? `[${TAG}] OK — pattern held` : `[${TAG}] the pattern was held already`,
    );
  } else if (command === "release" && contains) {
    if (!argument) throw new Error("release --contains takes the pattern");
    if (dryRun) {
      console.log(`[${TAG}] dry run — nothing released`);
      process.exit(0);
    }
    const a = send({ action: "release-pattern", pattern: argument });
    console.log(
      a.released_now ? `[${TAG}] OK — pattern released` : `[${TAG}] the pattern was not held`,
    );
  } else if ((command === "grant" || command === "revoke") && all) {
    const request = lib.standingRequest(
      command === "grant" ? "grant-all" : "revoke-all",
      opt("--to-username"),
    );
    if (dryRun) {
      console.log(`[${TAG}] dry run — nothing changed`);
      process.exit(0);
    }
    const a = send(request);
    if (command === "grant") {
      console.log(
        a.granted_now
          ? `[${TAG}] OK — that account may take any reserved name but a takedown's slug, until revoked`
          : `[${TAG}] that account held a standing grant already`,
      );
    } else {
      console.log(
        a.revoked_now
          ? `[${TAG}] OK — standing grant revoked`
          : `[${TAG}] that account held no standing grant`,
      );
    }
  } else if (command === "hold" && fromFile !== undefined) {
    const names = lib.namesOf(readFileSync(fromFile, "utf8"));
    console.log(`[${TAG}] ${names.length} name(s) in the file`);
    if (dryRun) {
      console.log(`[${TAG}] dry run — nothing held`);
      process.exit(0);
    }
    const answers = lib.chunks(names).map(part =>
      send({
        action: "hold-many",
        names: part,
        ...(opt("--note") ? { note: opt("--note") } : {}),
      }),
    );
    const c = lib.sumCounts(answers);
    console.log(
      `[${TAG}] OK — ${c.held_now} held now, ${c.held_already} held already, ${c.refused} refused (not canonical or repeated); ` +
        `${c.group_holds} held by a live group and ${c.account_holds} by an account now (left to them)`,
    );
  } else if (command === "hold") {
    const request = lib.holdRequest(argument, opt("--note"));
    if (dryRun) {
      console.log(`[${TAG}] dry run — ${request.name} not held`);
      process.exit(0);
    }
    const a = send(request);
    console.log(
      `[${TAG}] ${a.held_now ? "OK — held" : `held already (${a.reason})`}` +
        ("group_holds" in a
          ? `; a live group ${a.group_holds ? "holds" : "does not hold"} it`
          : "") +
        ("account_holds" in a
          ? `; an account ${a.account_holds ? "holds" : "does not hold"} it`
          : ""),
    );
  } else if (command === "release") {
    if (!argument) throw new Error("release takes the name");
    if (dryRun) {
      console.log(`[${TAG}] dry run — ${argument} not released`);
      process.exit(0);
    }
    const a = send({ action: "release", name: argument });
    console.log(
      a.released_now
        ? `[${TAG}] OK — released (it was a ${a.reason} hold)`
        : `[${TAG}] it was not held`,
    );
  } else if (command === "grant") {
    const request = lib.grantRequest({
      name: argument,
      kind: opt("--kind"),
      to: opt("--to-username"),
      hours: opt("--hours"),
    });
    if (dryRun) {
      console.log(`[${TAG}] dry run — nothing granted`);
      process.exit(0);
    }
    const a = send(request);
    console.log(
      `[${TAG}] OK — ${a.kind} ${a.name} granted until ${when(a.expires_at)}` +
        (a.held ? "" : " (nobody holds this name: anyone may take it anyway)"),
    );
  } else {
    const request = lib.revokeRequest(argument, opt("--kind"));
    if (dryRun) {
      console.log(`[${TAG}] dry run — nothing revoked`);
      process.exit(0);
    }
    const a = send(request);
    console.log(a.revoked_now ? `[${TAG}] OK — revoked` : `[${TAG}] there was no live grant`);
  }
} catch (err) {
  console.error(`[${TAG}] ${err.message}`);
  process.exit(2);
}
