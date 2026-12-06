#!/usr/bin/env node
/**
 * group-takedown — the operator takes down a PUBLIC group:
 * find it, take it down, list past takedowns. Through the admin-only
 * `group-takedown-admin` (internal: true). Never a user, a private group or a DM.
 *
 *   <vault> run -- \
 *     pnpm takedown --network <network> --namespace <namespace> find --slug <slug>
 *   ... pnpm takedown … find --name "<group name>"
 *   ... pnpm takedown … takedown <conversation id> [--reason terms|illegal|spam|impersonation|other]
 *         [--id <takedown id>] [--dry-run]
 *   ... pnpm takedown … list
 *
 * `find` names groups, never a person: id, name, slug, public description, how
 * many members, when made. A takedown deletes the group for every member, tells
 * the accepted members and the owner "A group was removed", and holds its slug
 * (`pnpm reserved-names … release <slug>` gives it back; the group is gone for
 * good). The reason (terms by default) is stored for the operator only.
 *
 * Idempotent by its id: a first run draws it and prints it BEFORE it sends;
 * when the answer is lost, run the same command again with `--id <that id>`.
 *
 * Refuses (exit 2) unless the CLI points at the target (orama-target.mjs) and the
 * admin key reached the process through the vault run.
 */

import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { findGroups, listTakedowns, takeDownGroup } from "./namespace-admin.mjs";
import { requireTarget } from "./orama-target.mjs";

const lib = createRequire(import.meta.url)("./group-takedown-lib.cjs");

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const refuse = why => {
  console.error(`[takedown] ${why} — refusing`);
  process.exit(2);
};
for (const problem of lib.argumentProblems(argv)) refuse(problem);

const [command, argument] = lib.commandWords(argv);
const opt = name => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

const target = requireTarget(argv, "takedown", ROOT);
console.log(`[takedown] ${target.network}/${target.namespace}`);

const when = ms => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + "Z";

try {
  if (command === "find") {
    const { groups } = findGroups(
      ROOT,
      lib.findRequest({ slug: opt("--slug"), name: opt("--name") }),
    );
    if (!Array.isArray(groups)) throw new Error("the function answered no list");
    for (const g of groups) {
      console.log(
        `[takedown] ${g.conversation_id}  ${String(g.member_count).padStart(5)} member(s)  ${g.slug ?? "(no slug)"}  "${g.name}"  made ${g.created_at}`,
      );
      if (g.public_description) console.log(`[takedown]     ${g.public_description}`);
    }
    console.log(`[takedown] ${groups.length} public group(s)`);
  } else if (command === "list") {
    const { takedowns } = listTakedowns(ROOT);
    if (!Array.isArray(takedowns)) throw new Error("the function answered no list");
    for (const d of takedowns) {
      console.log(
        `[takedown] ${d.takedown_id}  ${when(d.created_at)}  ${d.reason.padEnd(13)} ${String(d.member_count).padStart(5)} member(s)  ${d.slug ?? "(no slug)"}`,
      );
    }
    console.log(`[takedown] ${takedowns.length} takedown(s)`);
  } else {
    const retry = opt("--id");
    const request = lib.takedownRequest({
      id: retry ?? randomUUID(),
      conversationId: argument,
      reason: opt("--reason"),
    });
    console.log(`[takedown] group:  ${request.conversation_id}`);
    console.log(`[takedown] reason: ${request.reason}`);
    if (argv.includes("--dry-run")) {
      console.log("[takedown] dry run — nothing taken down");
      process.exit(0);
    }
    // Said before it is sent: the one way to retry without a second takedown.
    console.log(`[takedown] id:     ${request.takedown_id}`);
    if (!retry)
      console.log(
        `[takedown]         if no answer comes, run this again with --id ${request.takedown_id}`,
      );
    const answer = takeDownGroup(target, "takedown", ROOT, request);
    if (answer.takedown_id !== request.takedown_id) {
      throw new Error("the namespace answered another takedown than the one asked");
    }
    console.log(
      `[takedown] OK — taken down${answer.deduped ? " (already, by this id)" : ""}: ${answer.member_count} member(s) told` +
        (answer.slug ? `; ${answer.slug} is held` : ""),
    );
  }
} catch (err) {
  console.error(`[takedown] ${err.message}`);
  process.exit(2);
}
