/**
 * Scripts/deploy-guard.mjs as it is run: the wiring between the
 * CLI target check, the key exchange and the reads. The script is ESM and runs
 * itself, so it is a subprocess here: a stub `orama` on PATH answers the two
 * target commands, and a preloaded fetch stub (NODE_OPTIONS=--import) records
 * every request and answers from a table. Nothing leaves the machine.
 *
 * What it holds: the key is traded FIRST, at the network gateway, for the
 * namespace asked; every read after it carries that session; a session of
 * another namespace stops the run before any read; a failed read is exit 2.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_ADMIN_KEY } from "../helpers/fakeOramaKeys";

const ROOT = join(__dirname, "..", "..");
const KEY = FAKE_ADMIN_KEY;
const NETWORK = '{"name":"example-net","gateway_url":"https://devnet.orama.test"}';

const ORAMA = `#!/bin/sh
if [ "$1" = network ]; then echo '${NETWORK}'
elif [ "$1" = auth ]; then printf 'Authenticated with https://devnet.orama.test\\n  namespace:  example-ns\\n  role:       admin\\n'
else echo "unexpected orama $*" >&2; exit 1; fi
`;

// The answers by "METHOD path"; the log is one JSON line per request.
const PRELOAD = `
import { appendFileSync } from "node:fs";
const table = JSON.parse(process.env.STUB_ANSWERS);
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url);
  const key = (init.method ?? "GET") + " " + u.pathname + u.search;
  appendFileSync(process.env.STUB_LOG, JSON.stringify({ key, host: u.host, auth: init.headers?.Authorization }) + "\\n");
  const [status, body] = table[key] ?? [599, { error: "no stub for " + key }];
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
};
`;

interface Outcome {
  status: number | null;
  stderr: string;
  log: { key: string; host: string; auth?: string }[];
}

function runGuard(answers: Record<string, [number, unknown]>): Outcome {
  const dir = mkdtempSync(join(tmpdir(), "guard-wiring-"));
  try {
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin", "orama"), ORAMA);
    chmodSync(join(dir, "bin", "orama"), 0o755);
    writeFileSync(join(dir, "stub.mjs"), PRELOAD);
    writeFileSync(join(dir, "log"), "");
    const r = spawnSync(
      process.execPath,
      ["scripts/deploy-guard.mjs", "--network", "example-net", "--namespace", "example-ns"],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: {
          NODE_ENV: "test",
          PATH: `${join(dir, "bin")}:${process.env.PATH}`,
          ORAMA_TOKEN: KEY,
          ANCHAT_CONFIG_DIR: process.env.ANCHAT_CONFIG_DIR!,
          NODE_OPTIONS: `--import ${join(dir, "stub.mjs")}`,
          STUB_ANSWERS: JSON.stringify(answers),
          STUB_LOG: join(dir, "log"),
        },
        timeout: 60_000,
      },
    );
    const log = readFileSync(join(dir, "log"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map(l => JSON.parse(l));
    return { status: r.status, stderr: r.stderr, log };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const SESSION = {
  access_token: "jwt-of-the-session",
  token_type: "Bearer",
  namespace: "example-ns",
};
const TOKEN_ROUTE = "POST /v1/auth/token";
const LIST_ROUTE = "GET /v1/functions?all=true";

describe("deploy-guard.mjs, as it is run", () => {
  it("trades the key first, at the network gateway, then reads with that session", () => {
    const r = runGuard({
      [TOKEN_ROUTE]: [200, SESSION],
      [LIST_ROUTE]: [500, { ok: false, error: { code: "INTERNAL", message: "boom" } }],
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(
      "could not read the namespace: GET devnet.orama.test/v1/functions?all=true: HTTP 500: boom",
    );
    expect(r.log).toEqual([
      { key: TOKEN_ROUTE, host: "devnet.orama.test", auth: `Bearer ${KEY}` },
      { key: LIST_ROUTE, host: "devnet.orama.test", auth: "Bearer jwt-of-the-session" },
    ]);
    // Neither the key nor the session reaches the report.
    expect(r.stderr).not.toContain(KEY);
    expect(r.stderr).not.toContain("jwt-of-the-session");
  });

  it("stops before any read when the session is for another namespace", () => {
    // MUTATION: the namespace not passed to adminBearer — the reads would be about whichever namespace the key is for.
    const r = runGuard({ [TOKEN_ROUTE]: [200, { ...SESSION, namespace: "other-ns" }] });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("the session is for another namespace, not example-ns");
    expect(r.log.map(l => l.key)).toEqual([TOKEN_ROUTE]);
  });

  it("is exit 2 when the key is not taken", () => {
    const r = runGuard({
      [TOKEN_ROUTE]: [401, { ok: false, error: { code: "UNAUTHORIZED", message: "bad key" } }],
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("HTTP 401: bad key");
    expect(r.log).toHaveLength(1);
  });
});
