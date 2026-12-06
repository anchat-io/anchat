#!/usr/bin/env node
/**
 * migrate-wasm-smoke — runs the BUILT serverless/migrate wasm on a stub
 * namespace before anything uploads it.
 *
 * `go test` compiles with the standard Go toolchain, where encoding/json and
 * errors.As just work. The function ships as TinyGo, whose reflect is a subset:
 * one errors.As in the migrator made the first json decode of any struct panic
 * at instantiation on devnet while every Go test was green. Only running the
 * built wasm sees that, so this does, under wazero as the Orama engine runs it
 * (scripts/wasm-smoke/): status and apply on an empty namespace, apply again
 * when up to date, a refused transaction, an unknown action.
 *
 *   node scripts/migrate-wasm-smoke.mjs [path/to/function.wasm]
 *
 * Runs on the build `db-migrate.mjs build` makes (`pnpm db:build:server`: the
 * same `-no-debug` TinyGo build every function gets, the one deployed), right
 * after it, and again in `db-migrate.mjs deploy` (so a wasm built some other
 * way is checked before it is uploaded). Exit 0 = holds, 1 = a scenario failed, 2 = it could not run.
 * Needs `go` (the Go tests need it already); the first run fetches wazero.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const wasm = resolve(process.argv[2] ?? join(ROOT, "serverless", "migrate", "function.wasm"));

if (!existsSync(wasm)) {
  console.error(`[migrate-wasm-smoke] ${wasm} is not built: run pnpm db:build:server`);
  process.exit(2);
}

try {
  execFileSync("go", ["run", ".", "-wasm", wasm], {
    cwd: join(ROOT, "scripts", "wasm-smoke"),
    stdio: "inherit",
  });
} catch (err) {
  if (err?.code === "ENOENT") {
    console.error("[migrate-wasm-smoke] go is not installed: it runs the smoke test");
    process.exit(2);
  }
  console.error(
    `[migrate-wasm-smoke] the built migrate wasm does not work under the engine; not deploying it`,
  );
  process.exit(typeof err?.status === "number" && err.status === 1 ? 1 : 2);
}
