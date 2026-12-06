#!/usr/bin/env node
/**
 * db-migrate-preflight — refuse to migrate when a local migration's NUMBER is
 * already applied on the target under a different name.
 *
 * ── WHY ─────────────────────────────────────────────────────────────────────
 *
 * Migration numbers are one sequence per DATABASE, but they are allocated per
 * BRANCH, and nothing connected the two. A `db:migrate` alias that hardcoded a
 * development namespace existed verbatim on every branch, so a branch
 * numbering its own work from 0029 applies it to whichever database that script
 * names — not the one that branch is for.
 *
 * That is how a test namespace ended up carrying 0029, 0031, 0036 and 0038 from
 * crypto-v2 while branch 5 still believed the sequence ended at 0028 and was
 * about to allocate its own 0029. Both would have applied: the migrate function
 * tracks names, not numbers, so nothing would have failed. The damage is not a
 * crash, it is a sequence that quietly stops meaning anything — two 0029s, no
 * defined order between them, and no way to read the list later and know which
 * came first.
 *
 * The check is cheap and it is the one that was missing: ask the target what it
 * has applied, and stop if a number we are about to use is already spoken for
 * by something else. A DIFFERENT name at the same number is the error; the same
 * name is just an already-applied migration, which is normal.
 *
 * It cannot prevent two branches from picking the same NEXT number
 * simultaneously — only a shared allocator could — but it does guarantee the
 * collision is caught before it reaches a database, which is the point at which
 * it stops being fixable by renaming a file.
 */

import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { oramaSync } from "./orama-cli.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS = path.join(ROOT, "db", "migrations");

/** "0039_conversation_privacy_exceptions" -> { num: "0039", name: "0039_conversation_privacy_exceptions" } */
function parse(name) {
  const m = /^(\d{4})_/.exec(name);
  return m ? { num: m[1], name } : null;
}

function localMigrations() {
  return readdirSync(MIGRATIONS)
    .filter(f => f.endsWith(".sql"))
    .map(f => parse(f.replace(/\.sql$/, "")))
    .filter(Boolean);
}

function appliedOnTarget() {
  // The migrate function reports its own applied list. Invoked through the CLI
  // so it uses whatever environment the caller already selected — this script
  // deliberately does NOT switch environments, because guessing which database
  // is meant is the mistake it exists to catch.
  const out = oramaSync(["function", "invoke", "migrate", "--data", '{"action":"status"}'], {
    cwd: ROOT,
  });
  const start = out.indexOf("{");
  if (start === -1) throw new Error("migrate status returned no JSON");
  const parsed = JSON.parse(out.slice(start));
  // `applied_all` is every row in schema_migrations; `applied` is only what the
  // deployed build embeds. Prefer the first: the whole point is to see numbers
  // taken by a branch this one knows nothing about, and those are precisely the
  // rows missing from `applied`. Fall back for a migrate build older than the
  // field — a partial check still beats none, and it is loud about being one.
  const applied = parsed?.result?.applied_all ?? parsed?.result?.applied;
  if (!Array.isArray(applied)) throw new Error("migrate status has no applied list");
  if (!parsed?.result?.applied_all) {
    console.warn("[db-preflight] target's migrate build predates applied_all — checking only the");
    console.warn("[db-preflight] migrations THIS build embeds. Numbers taken by another branch");
    console.warn("[db-preflight] will not be seen. Redeploy migrate to close that hole.");
  }
  return applied.map(parse).filter(Boolean);
}

const local = localMigrations();
let remote;
try {
  remote = appliedOnTarget();
} catch (err) {
  // Failing to READ the target is not the same as a collision, and blocking a
  // migration because a status call hiccuped would be its own outage. Say so
  // loudly and let the migration proceed.
  console.warn(`[db-preflight] could not read applied migrations: ${err.message}`);
  console.warn("[db-preflight] proceeding WITHOUT the number-collision check.");
  process.exit(0);
}

const byNum = new Map(remote.map(r => [r.num, r.name]));
const clashes = local
  .map(l => ({ local: l.name, remote: byNum.get(l.num) }))
  .filter(c => c.remote && c.remote !== c.local);

if (clashes.length > 0) {
  console.error("\n[db-preflight] MIGRATION NUMBER ALREADY TAKEN ON THIS TARGET\n");
  for (const c of clashes) {
    console.error(`  ${c.local}`);
    console.error(`    the target already applied a DIFFERENT migration at this number:`);
    console.error(`    ${c.remote}\n`);
  }
  console.error("  Both would apply — the migrate function tracks names, not numbers — and");
  console.error("  the sequence would stop meaning anything. Renumber past everything the");
  console.error("  target has applied. A gap is honest; a duplicate is not.\n");
  console.error(
    '  Check what is really there:  orama function invoke migrate --data \'{"action":"status"}\'\n',
  );
  process.exit(1);
}

console.log(
  `[db-preflight] OK — ${local.length} local migration(s), no number collides with the ${remote.length} applied on this target.`,
);
