#!/usr/bin/env node
/**
 * Run every ProVerif model of docs/proverif/ in every variant the
 * manifest names, and fail unless each verdict is the one expected:
 *
 *   - the base model proves every security query, and the honest run reaches
 *     the event each query is about (non-vacuity, part 1);
 *   - every planted break makes the query it targets FALSE with a trace, and
 *     still reaches the honest run (non-vacuity, part 2: the model can fail);
 *   - an equivalence model holds on the base biprocess, each break yields a
 *     distinguishing trace, and both sides of the biprocess reach the honest run.
 *
 * Usage:
 *   node scripts/proverif-check.mjs            run all, compare, exit 1 on any mismatch
 *   node scripts/proverif-check.mjs --record   also write docs/proverif/results.json
 *   node scripts/proverif-check.mjs --only deposit.pv
 *
 * Exit 2 when ProVerif is not on PATH (`proverif`, or $PROVERIF): nothing was
 * run, and nothing is claimed. The pure judgement is scripts/proverif-lib.cjs;
 * tests/specs/proverif-models.test.ts holds the recorded results to the models.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const lib = require("./proverif-lib.cjs");

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIR = join(ROOT, "docs", "proverif");
const PROVERIF = process.env.PROVERIF || "proverif";
const TIMEOUT_MS = Number(process.env.PROVERIF_TIMEOUT_MS || 30 * 60 * 1000);

const args = process.argv.slice(2);
const record = args.includes("--record");
const onlyAt = args.indexOf("--only");
const only = onlyAt >= 0 ? args[onlyAt + 1] : null;

const version = spawnSync(PROVERIF, ["-help"], { encoding: "utf8" });
if (version.error) {
  console.error(
    `proverif-check: ${PROVERIF} is not runnable (${version.error.code}); nothing was run`,
  );
  process.exit(2);
}
const versionLine =
  `${version.stdout}${version.stderr}`.split("\n").find(l => /^Proverif \d/.test(l)) ?? "unknown";

const manifest = JSON.parse(readFileSync(join(DIR, "manifest.json"), "utf8"));
const manifestFindings = lib.judgeManifest(manifest);
if (manifestFindings.length) {
  for (const f of manifestFindings) console.error(`manifest: ${f}`);
  process.exit(1);
}

const work = mkdtempSync(join(tmpdir(), "anchat-proverif-"));
const results = { proverif: versionLine, ran_at: new Date().toISOString(), models: {} };
let findings = 0;

try {
  for (const model of manifest.models) {
    if (only && model.file !== only) continue;
    const text = readFileSync(join(DIR, "models", model.file), "utf8");
    const entry = { sha256: lib.sha256(text), variants: {} };
    for (const variant of model.variants) {
      const { source, queryIds } = lib.preprocess(text, variant.flags, variant.project);
      const path = join(work, `${model.file}.${variant.name}.pv`);
      writeFileSync(path, source);
      const t0 = Date.now();
      const run = spawnSync(PROVERIF, [path], {
        encoding: "utf8",
        maxBuffer: 1 << 30,
        timeout: TIMEOUT_MS,
      });
      const ms = Date.now() - t0;
      let parsed;
      try {
        if (run.error) throw run.error;
        parsed = lib.parseSummary(run.stdout);
      } catch (err) {
        console.error(`✗ ${model.file} [${variant.name}]: ${err.message}`);
        console.error((run.stdout || "").slice(-2000), run.stderr || "");
        findings++;
        entry.variants[variant.name] = { ms, error: String(err.message) };
        continue;
      }
      const judged = lib.judgeRun(model, variant, queryIds, parsed);
      entry.variants[variant.name] = { ms, verdicts: judged.got };
      const mark = judged.findings.length ? "✗" : "✓";
      console.log(`${mark} ${model.file} [${variant.name}] ${ms} ms ${JSON.stringify(judged.got)}`);
      for (const f of judged.findings) console.error(`  ${f}`);
      findings += judged.findings.length;
    }
    results.models[model.file] = entry;
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

if (record) {
  if (only) {
    console.error("proverif-check: --record needs a full run (no --only)");
    process.exit(1);
  }
  writeFileSync(join(DIR, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
  console.log(`recorded docs/proverif/results.json (${versionLine})`);
}

if (findings) {
  console.error(`proverif-check: ${findings} finding(s)`);
  process.exit(1);
}
console.log("proverif-check: every verdict is the one expected");
