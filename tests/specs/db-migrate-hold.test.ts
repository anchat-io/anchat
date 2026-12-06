/**
 * `db-migrate apply --hold <NNNN,…>`: a deploy order with server
 * migrations on both sides of the functions applies every pending migration
 * but the held ones, deploys the functions, then applies the rest. The runner
 * (serverless/migrate, ApplyPendingHolding) holds the server side; this holds
 * that the script refuses a hold it cannot pass on, before it asks the network
 * anything (an `orama` on PATH that records any call proves none was made).
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const SCRIPT = join(ROOT, "scripts", "db-migrate.mjs");

function run(args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "db-migrate-hold-"));
  const calls = join(dir, "calls");
  const stub = join(dir, "orama");
  writeFileSync(stub, `#!/bin/sh\necho "$@" >> "${calls}"\nexit 1\n`);
  chmodSync(stub, 0o755);
  try {
    const r = spawnSync(process.execPath, [SCRIPT, ...args], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
      encoding: "utf8",
    });
    return {
      status: r.status,
      stderr: r.stderr,
      called: existsSync(calls) ? readFileSync(calls, "utf8") : "",
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const target = ["--network", "example-net", "--namespace", "example-ns"];

describe("db-migrate --hold", () => {
  it.each([
    ["no value", ["apply", "--hold"]],
    ["a number that is not four digits", ["apply", "--hold", "314"]],
    ["a name instead of a number", ["apply", "--hold", "0314_user_devices"]],
    ["a trailing comma", ["apply", "--hold", "0314,"]],
  ])("refuses %s before any call", (_why, args) => {
    const r = run([...target, ...args]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("--hold takes migration numbers");
    expect(r.called).toBe("");
  });

  it("refuses a hold on anything but apply", () => {
    const r = run([...target, "status", "--hold", "0314"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("--hold is an apply's");
    expect(r.called).toBe("");
  });

  it("reads `pnpm … -- --hold` (the separator handed on) as the same flag", () => {
    const r = run([...target, "apply", "--", "--hold", "x"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("--hold takes migration numbers");
  });

  it("passes the held numbers to the runner as `hold`", () => {
    const src = readFileSync(SCRIPT, "utf8");
    expect(src).toContain("JSON.stringify(hold.length ? { hold } : {})");
  });
});
