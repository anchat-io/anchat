#!/usr/bin/env node
/**
 * suspend — the operator suspends an account, or lifts it,
 * through the admin-only `account-suspend-admin` (internal: true). A suspension
 * deletes nothing; it is reversible.
 *
 *   <vault> run -- \
 *     pnpm suspend --network <network> --namespace <namespace> find --username <u> | --user-id <id>
 *   ... pnpm suspend … suspend (--username <u> | --user-id <id>) --reason <kind> [--days N]
 *         [--report <report id>] --note "…" [--id <action id>] [--dry-run]
 *   ... pnpm suspend … lift (--username <u> | --user-id <id>) --note "…" [--id <action id>] [--dry-run]
 *   ... pnpm suspend … list
 *
 * The account is told by a notice "From AnChat" (the reason in plain words, until
 * when, the appeal address) and an event on its own topic; the lift withdraws the
 * notice and tells it the account is active again. The note is the operator's,
 * stored with the action, never shown to anyone.
 *
 * Idempotent by its id: a first run draws it and prints it BEFORE it sends; when
 * the answer is lost, run the same command again with `--id <that id>`.
 *
 * Refuses (exit 2) unless the CLI points at the target (orama-target.mjs) and the
 * admin key reached the process through the vault run.
 */

import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { changeSuspension, findAccount, listSuspensions } from "./namespace-admin.mjs";
import { requireTarget } from "./orama-target.mjs";

const lib = createRequire(import.meta.url)("./suspend-lib.cjs");

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const refuse = why => {
  console.error(`[suspend] ${why} — refusing`);
  process.exit(2);
};
for (const problem of lib.argumentProblems(argv)) refuse(problem);

const [command] = lib.commandWords(argv);
const opt = name => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const who = { username: opt("--username"), userId: opt("--user-id") };

const target = requireTarget(argv, "suspend", ROOT);
console.log(`[suspend] ${target.network}/${target.namespace}`);
const when = ms =>
  ms == null ? "until lifted" : new Date(ms).toISOString().slice(0, 16).replace("T", " ") + "Z";

try {
  if (command === "find") {
    const { user_id, suspension } = findAccount(ROOT, lib.accountOf(who));
    console.log(`[suspend] account ${user_id}`);
    if (!suspension) console.log("[suspend] never suspended");
    else
      console.log(
        `[suspend] ${suspension.holds ? "SUSPENDED" : "not held"}: ${suspension.reason}, ${when(suspension.until)}` +
          (suspension.lifted_at ? `, lifted ${when(suspension.lifted_at)}` : "") +
          (suspension.report_id ? `, report ${suspension.report_id}` : ""),
      );
  } else if (command === "list") {
    const { suspensions } = listSuspensions(ROOT);
    if (!Array.isArray(suspensions)) throw new Error("the function answered no list");
    for (const s of suspensions) {
      console.log(
        `[suspend] ${s.user_id}  ${s.reason.padEnd(15)} since ${when(s.suspended_at)}  ${when(s.until)}`,
      );
    }
    console.log(`[suspend] ${suspensions.length} suspension(s) hold`);
  } else {
    const retry = opt("--id");
    const fields = { id: retry ?? randomUUID(), ...who, note: opt("--note") };
    const request =
      command === "suspend"
        ? lib.suspendRequest({
            ...fields,
            reason: opt("--reason"),
            days: opt("--days"),
            report: opt("--report"),
          })
        : lib.liftRequest(fields);
    console.log(
      `[suspend] ${command} ${request.username ? "@" + request.username : request.user_id}`,
    );
    if (argv.includes("--dry-run")) {
      console.log("[suspend] dry run — nothing sent");
      process.exit(0);
    }
    console.log(`[suspend] id: ${request.action_id}`);
    if (!retry)
      console.log(
        `[suspend]     if no answer comes, run this again with --id ${request.action_id}`,
      );
    const answer = changeSuspension(target, "suspend", ROOT, request);
    console.log(
      `[suspend] OK — ${command === "suspend" ? `suspended ${when(answer.until)}` : "lifted"}` +
        `${answer.deduped ? " (already, by this id)" : ""}: account ${answer.user_id}`,
    );
  }
} catch (err) {
  console.error(`[suspend] ${err.message}`);
  process.exit(2);
}
