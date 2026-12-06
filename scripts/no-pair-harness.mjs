#!/usr/bin/env node
/**
 * no-pair-harness — no-pair-at-rest, part 3.
 * Builds the functions a DM life reaches the way a function is built
 * (TinyGo, wasip1, command mode) and runs them under wazero against ONE real
 * SQLite database holding db/schema.server.sql (scripts/wasm-db-harness): a
 * scripted A↔B life — a request through a friend QR door, the accept and the
 * door hand-over, messages both ways, an edit, a reaction, a receipt, a block —
 * and after EVERY step a dump of every table, failing on any row that holds an
 * identifier of A beside one of B. Parts 1 and 2 (tests/specs/no-pair-at-rest)
 * hold the schema and the statements; this holds what the functions leave.
 *
 *   node scripts/no-pair-harness.mjs        (pnpm no-pair:harness)
 *
 * Run it after a change to any function the life uses, and before a deploy of
 * the delivery plane. Exit 0 = no row named the pair, 1 = a step or the check
 * failed (it says which), 2 = it could not run. Needs `tinygo` and `go`. The
 * wasm it builds is written to a temporary directory and deleted.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "scripts", "wasm-db-harness");
// The functions the life invokes: read from the harness, the one list.
const FUNCTIONS = JSON.parse(
  /var functionsUsed = \[\]string\{([^}]*)\}/
    .exec(readFileSync(join(HARNESS, "main.go"), "utf8"))[1]
    .replace(/\s+/g, " ")
    .replace(/,\s*$/, "")
    .replace(/^/, "[")
    .concat("]"),
);
const work = mkdtempSync(join(tmpdir(), "no-pair-harness-"));

/** 0 when the step held; the exit code to leave with otherwise. */
function run(cmd, args, cwd) {
  try {
    execFileSync(cmd, args, { cwd, stdio: "inherit" });
    return 0;
  } catch (err) {
    if (err?.code === "ENOENT") {
      console.error(`[no-pair-harness] ${cmd} is not installed`);
      return 2;
    }
    return typeof err?.status === "number" && err.status === 1 ? 1 : 2;
  }
}

let code = 0;
for (const fn of FUNCTIONS) {
  code = run(
    "tinygo",
    ["build", "-o", join(work, `${fn}.wasm`), "-target", "wasi", "."],
    join(ROOT, "serverless", fn),
  );
  if (code !== 0) {
    console.error(`[no-pair-harness] ${fn} did not build`);
    code = 2;
    break;
  }
}
if (code === 0) {
  code = run(
    "go",
    [
      "run",
      ".",
      "-schema",
      join(ROOT, "db", "schema.server.sql"),
      "-seed",
      "seed.sql",
      "-wasm",
      work,
    ],
    HARNESS,
  );
}
rmSync(work, { recursive: true, force: true });
process.exit(code);
