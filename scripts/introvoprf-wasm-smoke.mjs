#!/usr/bin/env node
/**
 * introvoprf-wasm-smoke — builds serverless/introvoprf the way a function is
 * built (TinyGo, wasip1, command mode) and runs it under wazero on
 * tests/vectors/voprf.json (VOPRF, RFC 9497 A.1.2), tests/vectors/poprf.json
 * (POPRF, A.1.3 and the intro and lookup families), tests/vectors/directory.json
 * and tests/vectors/glog-voprf.json (`go test` uses the standard
 * toolchain, whose reflect and crypto TinyGo only partly has; only the built
 * wasm shows a gap). It prints the server's costs under the engine: one
 * redemption's POPRF Evaluate, one root derivation, a day's issuance of 20 and
 * of 60, one directory tag, one group-log redemption of 8 tokens.
 *
 *   node scripts/introvoprf-wasm-smoke.mjs
 *
 * Run it after any change to serverless/introvoprf and before the first deploy
 * of a function that imports it (intro-issue, mailbox-deposit, the directory's
 * functions and the name writers). Exit 0 = holds,
 * 1 = a check failed, 2 = it could not run. Needs `tinygo` and `go`.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const work = mkdtempSync(join(tmpdir(), "introvoprf-smoke-"));
const wasm = join(work, "smoke.wasm");

/** 0 when the step held; the exit code to leave with otherwise. */
function run(cmd, args, cwd) {
  try {
    execFileSync(cmd, args, { cwd, stdio: "inherit" });
    return 0;
  } catch (err) {
    if (err?.code === "ENOENT") {
      console.error(`[introvoprf-wasm-smoke] ${cmd} is not installed`);
      return 2;
    }
    return typeof err?.status === "number" && err.status === 1 ? 1 : 2;
  }
}

let code = run(
  "tinygo",
  ["build", "-o", wasm, "-target", "wasi", "."],
  join(ROOT, "scripts", "wasm-smoke", "introvoprf-guest"),
);
if (code === 0) {
  code = run(
    "go",
    [
      "run",
      "./introvoprf",
      "-wasm",
      wasm,
      "-vectors",
      join(ROOT, "tests/vectors/voprf.json"),
      "-poprf",
      join(ROOT, "tests/vectors/poprf.json"),
      "-directory",
      join(ROOT, "tests/vectors/directory.json"),
      "-glog",
      join(ROOT, "tests/vectors/glog-voprf.json"),
    ],
    join(ROOT, "scripts", "wasm-smoke"),
  );
}
rmSync(work, { recursive: true, force: true });
process.exit(code);
