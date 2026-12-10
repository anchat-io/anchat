#!/usr/bin/env node
/**
 * system-notice — AnChat's own notices to one account or many:
 * count an audience, publish, list, withdraw. Through the admin-only
 * `system-notice-admin` (internal: true); the app shows a notice in Notices,
 * marked as from AnChat, until it expires or is withdrawn.
 *
 *   (the namespace's admin key in ORAMA_TOKEN, from your vault)
 *     pnpm notice --network <network> --namespace <namespace> count --to tier:FREE
 *   ... pnpm notice --network <network> --namespace <namespace> publish --to everyone|trial|tier:FREE|tier:PREMIUM|tier:VIP|user:<name> \
 *         --title "..." --body "..." [--open plans:PREMIUM|plans:VIP] [--days 14] [--dry-run]
 *         [--open group:<slug> --label "<button text>"] [--open update:<build>] [--id <notice id>]
 *   ... pnpm notice --network <network> --namespace <namespace> list
 *   ... pnpm notice --network <network> --namespace <namespace> withdraw <notice id> [--dry-run]
 *
 * The button opens a place in the app, never a link: the Plans screen on a
 * tier, or a public group by its slug (`--open group:support --label "Join
 * AnChat Support"`: the app opens it as a group link would, its preview to
 * join or the chat for a member). `--label` is the group button's text, 1-32
 * characters on one line, and goes with `group:` only. `--open update:115`
 * announces build 115: the app draws its own update button (its store page, or
 * the release page on the APK), and only on a build older than 115.
 *
 * `publish` shows the notice and how many accounts it reaches before it sends;
 * `--dry-run` stops there. The audience is chosen by the server when the notice
 * is published: an account that joins the tier later does not get it.
 *
 * A publish is idempotent by its id. A first run draws the id and prints it
 * BEFORE it sends; when the answer is lost (a timeout, a dropped connection),
 * run the same command again with `--id <that id>`: if the notice went out, the
 * namespace answers it ("already published", nothing sent twice, its wakes
 * drained again); if it did not, it is published now. The same id with another
 * title, body, button or audience is refused (notice_exists). A retry keeps the
 * expiry the first run stored.
 *
 * One publish reaches at most the bound the function answers with `count`
 * (`max_recipients`, a public group's size: one commit carries it); a larger
 * audience is refused before anything is sent (audience_too_large).
 *
 * Refuses (exit 2) unless the CLI points at the target (orama-target.mjs) and the
 * admin key reached the process from the operator's vault. Names the network
 * and the namespace before it writes.
 */

import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import {
  countNoticeAudience,
  listNotices,
  publishNotice,
  withdrawNotice,
} from "./namespace-admin.mjs";
import { requireTarget } from "./orama-target.mjs";

const lib = createRequire(import.meta.url)("./system-notice-lib.cjs");

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const refuse = why => {
  console.error(`[notice] ${why} — refusing`);
  process.exit(2);
};
for (const problem of lib.argumentProblems(argv)) refuse(problem);

const [command, argument] = lib.commandWords(argv);
const opt = name => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const dryRun = argv.includes("--dry-run");

const target = requireTarget(argv, "notice", ROOT);
console.log(`[notice] ${target.network}/${target.namespace}`);

const when = ms => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + "Z";

try {
  if (command === "list") {
    const { notices, now } = listNotices(ROOT);
    if (!Array.isArray(notices) || !Number.isInteger(now))
      throw new Error("the function answered no list");
    for (const n of notices) {
      console.log(
        `[notice] ${n.notice_id}  ${lib.statusOf(n, now).padEnd(9)} ${String(n.recipient_count).padStart(6)} account(s)  ${n.audience.padEnd(12)} until ${when(n.expires_at)}  "${n.title}"`,
      );
    }
    console.log(`[notice] ${notices.length} notice(s)`);
  } else if (command === "count") {
    const audience = lib.audienceOf(opt("--to"));
    const { recipients, max_recipients: max } = countNoticeAudience(ROOT, audience);
    console.log(
      `[notice] ${opt("--to")} reaches ${recipients} account(s) now` +
        (recipients > max ? ` — more than one publish reaches (${max})` : ""),
    );
  } else if (command === "publish") {
    const retry = opt("--id");
    const request = lib.publishRequest({
      id: retry ?? randomUUID(),
      to: opt("--to"),
      title: opt("--title"),
      body: opt("--body"),
      open: opt("--open"),
      label: opt("--label"),
      days: opt("--days"),
      nowMs: Date.now(),
    });
    console.log(`[notice] to:     ${opt("--to")}`);
    console.log(`[notice] title:  ${request.title}`);
    console.log(`[notice] body:   ${request.body}`);
    console.log(`[notice] button: ${request.target ?? "none"}`);
    console.log(`[notice] until:  ${when(request.expires_at)}`);
    const { recipients, max_recipients: max } = countNoticeAudience(ROOT, request.audience);
    console.log(`[notice] reaches ${recipients} account(s) now`);
    if (!Number.isInteger(max)) throw new Error("the function answered no max_recipients");
    if (recipients > max) {
      throw new Error(`${recipients} account(s) is more than one publish reaches (${max})`);
    }
    if (dryRun) {
      console.log("[notice] dry run — nothing published");
      process.exit(0);
    }
    // Said before it is sent: the one way to retry this publish without a
    // second notice.
    console.log(`[notice] id:     ${request.notice_id}`);
    if (!retry)
      console.log(
        `[notice]         if no answer comes, run this again with --id ${request.notice_id}`,
      );
    const {
      notice,
      published_now: publishedNow,
      wakes_pending: wakesPending,
    } = publishNotice(target, "notice", ROOT, request);
    if (!notice || notice.notice_id !== request.notice_id || notice.title !== request.title) {
      throw new Error(`the namespace holds ${JSON.stringify(notice)}, not what was asked`);
    }
    if (typeof publishedNow !== "boolean")
      throw new Error("the function answered no published_now");
    console.log(
      `[notice] OK — ${notice.notice_id} ${publishedNow ? "published" : "was already published"} to ${notice.recipient_count} account(s)` +
        (wakesPending ? " (some wakes left to fanout-sweep; every copy is stored)" : ""),
    );
  } else {
    if (!argument) throw new Error("withdraw takes the notice id `list` shows");
    if (dryRun) {
      console.log(`[notice] dry run — ${argument} not withdrawn`);
      process.exit(0);
    }
    const { notice, withdrawn_now: now } = withdrawNotice(target, "notice", ROOT, argument);
    console.log(
      now
        ? `[notice] OK — withdrawn; ${notice.recipient_count} account(s) are told`
        : `[notice] it was withdrawn already (${when(notice.withdrawn_at)})`,
    );
  }
} catch (err) {
  console.error(`[notice] ${err.message}`);
  process.exit(2);
}
