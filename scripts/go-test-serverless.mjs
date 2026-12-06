#!/usr/bin/env node
/**
 * go-test-serverless — run the serverless unit tests.
 *
 * Counterpart to go-vet-serverless.mjs. That one vets every module under
 * GOOS=wasip1 (the target they actually ship to); this one runs `go test` on
 * the HOST, which is the only place the tests can run at all.
 *
 * Why the host: the functions reach the runtime through `//go:wasmimport`
 * declarations in serverless/oramahost/raw_wasm.go, which cannot be called or
 * faked inside a WASM runtime. raw_host.go is the `//go:build !wasip1` mirror —
 * identical signatures, scripted responses, recorded calls — so the logic above
 * them compiles and runs natively.
 *
 * The two commands are complementary and BOTH are needed:
 *   go:vet   builds every module for wasip1 — catches a signature that drifted
 *            between the two halves of the seam, which would otherwise break
 *            the real build while `go test` stayed green.
 *   go:test  exercises the logic — idempotency, seq allocation, auth gates.
 *
 * Only modules that actually contain _test.go files are run, so this stays fast
 * as coverage grows module by module rather than requiring all 121 up front.
 */

import { readdirSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { cpus } from "node:os";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const SERVERLESS_DIR = join(REPO_ROOT, "serverless");

const CONCURRENCY = Math.max(2, Math.min(8, cpus().length - 1));

function hasTests(dir) {
  try {
    return readdirSync(dir).some(f => f.endsWith("_test.go"));
  } catch {
    return false;
  }
}

function testModule(dir) {
  return new Promise(resolve => {
    execFile(
      "go",
      // -count=1: several tests read the OTHER functions' source (the
      // identity and finished-caller site checks); a cached pass would not
      // see a function that changed since.
      ["test", "-count=1", "./..."],
      { cwd: dir, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout, stderr) => {
        resolve({ dir, ok: !err, output: `${stdout}${stderr}`.trim() });
      },
    );
  });
}

async function main() {
  const modules = readdirSync(SERVERLESS_DIR, { withFileTypes: true })
    .filter(e => e.isDirectory())
    .map(e => join(SERVERLESS_DIR, e.name))
    .filter(d => existsSync(join(d, "go.mod")) && hasTests(d));

  if (modules.length === 0) {
    console.log("[go:test] no serverless module has tests yet — nothing to run.");
    process.exit(0);
  }

  const started = Date.now();
  const results = [];
  let cursor = 0;

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, modules.length) }, async () => {
      while (cursor < modules.length) {
        results.push(await testModule(modules[cursor++]));
      }
    }),
  );

  const failed = results.filter(r => !r.ok);
  const secs = ((Date.now() - started) / 1000).toFixed(1);

  for (const f of failed) {
    console.log(`\n[go:test] FAIL ${f.dir.slice(REPO_ROOT.length + 1)}\n${f.output}`);
  }

  if (failed.length > 0) {
    console.log(
      `\n[go:test] FAIL — ${failed.length}/${results.length} module(s) failing in ${secs}s.`,
    );
    process.exit(1);
  }

  console.log(`[go:test] PASS — ${results.length}/${results.length} module(s) clean in ${secs}s.`);
}

main().catch(err => {
  console.error("[go:test] runner error:", err);
  process.exit(1);
});
