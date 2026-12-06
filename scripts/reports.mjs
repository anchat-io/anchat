#!/usr/bin/env node
/**
 * reports — the reports people made, for the operator,
 * through the admin-only `abuse-report-admin` (internal: true).
 *
 *   <vault> run -- \
 *     pnpm reports --network <network> --namespace <namespace> list [--open]
 *   ... pnpm reports … show <report id>          (REPORT_KEY_SEED in the environment)
 *   ... pnpm reports … close <report id> --outcome actioned|dismissed --note "…"
 *         [--notify [--reply "…"]]
 *   ... pnpm reports … reviewer add|remove --username <u>
 *   ... pnpm reports … reviewer list
 *   ... pnpm reports … ui                        (the local review page, scripts/reports-ui.mjs)
 *
 * `show` reads the sealed report from the namespace's stored files under the
 * admin session and opens it HERE with the report key, whose seed
 * (REPORT_KEY_SEED) reaches this process only through the operator's vault, beside the admin key: the kind, the description, the target, the screenshots (their
 * sizes; the review page shows them). Nothing is written to disk. The evidence is
 * the reporter's: a screenshot can be faked, and a report about a private
 * conversation is UNVERIFIED EVIDENCE — one alone never suspends (the owner's
 * policy).
 *
 * `close --notify` tells the reporter, "From AnChat", one fixed text per outcome
 * (shown before it is sent) and the `--reply` words under it (300 characters);
 * never what was done to whom. Once per report.
 *
 * Refuses (exit 2) unless the CLI points at the target (orama-target.mjs) and the
 * admin key reached the process through the vault run.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import {
  changeReviewer,
  closeReport,
  fetchSealedReport,
  getReport,
  listReports,
  listReviewers,
} from "./namespace-admin.mjs";
import { requireTarget } from "./orama-target.mjs";

const require = createRequire(import.meta.url);
const lib = require("./reports-lib.cjs");

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const refuse = why => {
  console.error(`[reports] ${why} — refusing`);
  process.exit(2);
};
for (const problem of lib.argumentProblems(argv)) refuse(problem);
const [command, argument, third] = lib.commandWords(argv);
const opt = name => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

if (command === "ui") {
  const run = spawnSync(
    process.execPath,
    [join(ROOT, "scripts/reports-ui.mjs"), ...argv.filter(a => a !== "ui")],
    {
      stdio: "inherit",
    },
  );
  process.exit(run.status ?? 2);
}

const target = requireTarget(argv, "reports", ROOT);
console.log(`[reports] ${target.network}/${target.namespace}`);
const when = ms => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + "Z";

/** A report's row, opened here with the report key (REPORT_KEY_SEED): in memory only. */
async function opened(id) {
  const seal = require("./report-seal-lib.cjs");
  const key = seal.reportKeyOf(seal.parseSeedHex(process.env.REPORT_KEY_SEED));
  const { report } = getReport(ROOT, lib.reportIdOf(id));
  const sealed = await fetchSealedReport(target, report.sealed_file_id);
  return { report, ...seal.openReport(sealed, report, key) };
}

try {
  if (command === "list") {
    const { reports } = listReports(ROOT, argv.includes("--open"));
    for (const r of reports) {
      console.log(
        `[reports] ${r.report_id}  ${r.status.padEnd(9)} ${when(r.created_at)}  ${r.target_kind}` +
          (r.target_conversation_id ? ` ${r.target_conversation_id}` : ""),
      );
    }
    console.log(`[reports] ${reports.length} report(s)`);
  } else if (command === "show") {
    const { report, header, screenshots } = await opened(argument);
    console.log(`[reports] ${report.report_id}  ${report.status}  ${when(report.created_at)}`);
    console.log(`[reports] by       ${header.reporter_user_id}`);
    const t = header.target;
    console.log(
      `[reports] about    ${t.kind === "user" ? `${t.name} · account ${t.user_id}` : `group ${t.name ?? ""} ${t.slug ? "/g/" + t.slug : ""} ${t.conversation_id}`}`,
    );
    console.log(`[reports] kind     ${header.kind}`);
    console.log(`[reports] text     ${header.description}`);
    console.log(
      `[reports] shots    ${screenshots.length} (${screenshots.map(s => s.length).join(", ")} bytes) — see them in \`pnpm reports ui\``,
    );
    console.log(
      "[reports] UNVERIFIED EVIDENCE: what the reporter chose to send; a screenshot can be faked.",
    );
  } else if (command === "close") {
    const notify = argv.includes("--notify");
    // The reporter is read from the opened report: no row names it.
    const reporter = notify
      ? await opened(argument).then(o => ({
          userId: o.header.reporter_user_id,
          nonce: o.header.reporter_nonce,
        }))
      : undefined;
    const request = lib.closeRequest({
      reporter,
      reportId: argument,
      outcome: opt("--outcome"),
      note: opt("--note"),
      notify,
      reply: opt("--reply"),
    });
    if (request.notify)
      console.log(
        `[reports] the reporter will read:\n${lib.replyPreview(request.outcome, request.reply_note)}`,
      );
    const answer = closeReport(target, "reports", ROOT, request);
    console.log(
      `[reports] OK — closed as ${answer.status}${answer.notified ? ", reporter told" : ""}${answer.deduped ? " (already)" : ""}`,
    );
  } else if (command === "reviewer") {
    if (argument === "list") {
      const { reviewers } = listReviewers(ROOT);
      for (const r of reviewers)
        console.log(`[reports] reviewer ${r.user_id} since ${when(r.created_at)}`);
      console.log(`[reports] ${reviewers.length} reviewer(s)`);
    } else {
      const answer = changeReviewer(
        target,
        "reports",
        ROOT,
        lib.reviewerRequest(argument, opt("--username") ?? third),
      );
      console.log(
        `[reports] OK — ${argument} ${answer.user_id}${answer.changed ? "" : " (no change)"}`,
      );
    }
  }
} catch (err) {
  console.error(`[reports] ${err.message}`);
  process.exit(2);
}
