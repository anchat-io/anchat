#!/usr/bin/env node
/**
 * go-vet-serverless — static analysis gate for every serverless function.
 *
 * Each function under serverless/ is its OWN Go module (121 of them), so a
 * single `go vet ./...` from the repo root sees none of them. This walks each
 * module and vets it under the target the functions are actually built for.
 *
 * Why GOOS=wasip1 GOARCH=wasm: the functions are WASM. Vetting them for the
 * host platform analyses code paths that never ship and misses the ones that
 * do — the `//go:wasmimport` declarations have no body outside the wasm target
 * and produce "missing function body" against a host build.
 *
 * Why -unsafeptr=false: oramahost and rpc-router pass raw `*byte + uint32`
 * pointer/length pairs across the host-function ABI (see
 * serverless/oramahost/oramahost.go). Plain `go vet` reports "possible misuse
 * of unsafe.Pointer" on both — correct in general, wrong for ABI glue that is
 * required to look exactly like this. The flag is scoped to that one check;
 * every other vet analyser stays on.
 *
 * NEVER use a bare `go build` here: without `-o /dev/null` it writes a binary
 * named after the directory into the function dir (which is why .gitignore
 * carries entries like `serverless/*\/call-push-handler`). `vet` compiles for
 * analysis without emitting anything.
 *
 * Exit code 0 = clean, 1 = at least one module failed.
 *
 * Run: `pnpm go:vet`. Wired into CI.
 */

import { readdirSync, existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { cpus } from "node:os";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const SERVERLESS_DIR = join(REPO_ROOT, "serverless");

// Bounded so 121 concurrent Go toolchain invocations do not thrash the machine.
const CONCURRENCY = Math.max(2, Math.min(8, cpus().length - 1));

function vetModule(dir) {
  return new Promise(resolve_ => {
    execFile(
      "go",
      ["vet", "-unsafeptr=false", "./..."],
      {
        cwd: join(SERVERLESS_DIR, dir),
        env: { ...process.env, GOOS: "wasip1", GOARCH: "wasm" },
        maxBuffer: 10 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        resolve_({ dir, ok: !err, output: `${stdout}${stderr}`.trim() });
      },
    );
  });
}

/**
 * Functions that append events without first reserving the seq those appends read.
 *
 * This is a silent-data-loss shape, which is why it is worth a check of its own:
 * the write is discarded by a primary-key conflict, the transaction reports
 * success, and the only symptom is an event that never arrives — days later,
 * on someone else's device. It cost a long hunt once; a grep costs nothing.
 *
 * Deliberately textual. It cannot prove the allocation covers the same topics —
 * that needs real analysis — but every miss so far has been "forgot it entirely",
 * and a check that catches the actual failure mode beats one nobody writes.
 */
function seqAllocOffenders(modules) {
  const offenders = [];
  for (const m of modules) {
    const file = join(SERVERLESS_DIR, m, "function.go");
    if (!existsSync(file)) continue;
    const src = readFileSync(file, "utf8");
    if (!src.includes("AppendEventOp")) continue;
    if (src.includes("SeqAllocOps")) continue;
    offenders.push(m);
  }
  return offenders;
}

async function main() {
  if (!existsSync(SERVERLESS_DIR)) {
    console.error("[go:vet] serverless/ not found");
    process.exit(1);
  }

  const modules = readdirSync(SERVERLESS_DIR, { withFileTypes: true })
    .filter(e => e.isDirectory() && existsSync(join(SERVERLESS_DIR, e.name, "go.mod")))
    .map(e => e.name)
    .sort();

  if (modules.length === 0) {
    console.error("[go:vet] no Go modules found under serverless/");
    process.exit(1);
  }

  // serverless/migrate embeds db/migrations via `//go:embed migrations/*.sql`,
  // but that directory is a BUILD ARTIFACT — gitignored (.gitignore:60) and
  // staged by `pnpm db:stage:server`. On a fresh clone it does not exist and Go
  // fails with "pattern migrations/*.sql: no matching files found", which says
  // nothing about the actual fix. Name it instead of letting the toolchain
  // guess.
  const migrateStaged = existsSync(join(SERVERLESS_DIR, "migrate", "migrations"));
  if (modules.includes("migrate") && !migrateStaged) {
    console.error(
      "[go:vet] serverless/migrate/migrations/ is missing — it is a build artifact.\n" +
        "         Run `pnpm db:stage:server` first (pure file copy from db/migrations/).",
    );
    process.exit(1);
  }

  const started = Date.now();
  const failures = [];
  let done = 0;
  let next = 0;

  async function worker() {
    for (;;) {
      const i = next++;
      if (i >= modules.length) return;
      const result = await vetModule(modules[i]);
      done++;
      if (!result.ok) failures.push(result);
      if (process.stdout.isTTY) {
        process.stdout.write(`\r[go:vet] ${done}/${modules.length}`);
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  if (process.stdout.isTTY) process.stdout.write("\r");

  for (const m of seqAllocOffenders(modules)) {
    failures.push({
      dir: m,
      output:
        "AppendEventOp without SeqAllocOps / SeqAllocOpsMany.\n" +
        "AppendEventOp READS the per-topic seq (SeqRefSQL); it does not reserve one.\n" +
        "Without an allocation earlier in the same batch the event is written at the\n" +
        "topic's current seq — already taken — and events' PRIMARY KEY (topic, seq)\n" +
        "discards it through ON CONFLICT DO NOTHING. The function still returns ok,\n" +
        "so the event simply never existed and no error is raised anywhere.\n" +
        "Prepend oh.SeqAllocOpsMany(topics)... to the ops for every topic appended to.",
    });
  }

  const elapsed = ((Date.now() - started) / 1000).toFixed(1);

  if (failures.length === 0) {
    console.log(
      `[go:vet] PASS — ${modules.length}/${modules.length} modules clean in ${elapsed}s.`,
    );
    return;
  }

  console.log("");
  for (const f of failures) {
    console.log(`  ✗ ${f.dir}`);
    for (const line of f.output.split("\n")) console.log(`      ${line}`);
    console.log("");
  }
  console.log(
    `[go:vet] FAIL — ${failures.length}/${modules.length} module(s) failed in ${elapsed}s.`,
  );
  process.exit(1);
}

main();
