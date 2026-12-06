/**
 * The deploy guard's run (scripts/deploy-guard-run.cjs): what it
 * reads, over how many sessions, and which exit code each outcome gets. Exit 1
 * is findings, exit 2 is "could not judge"; a failed read, an answer in a shape
 * it cannot read and a missing require_admission must never be a quiet 0 or a
 * finding. No network: the gateway is a function from a URL to its JSON.
 *
 * The namespace it answers is built from the REAL repo (its functions, its
 * triggers.json, its secrets, its key manifest), so a clean run here is a clean
 * run of `pnpm deploy:guard` against a namespace that matches the repo.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FAKE_ADMIN_KEY } from "../helpers/fakeOramaKeys";

interface Result {
  exit: number;
  why: string;
  lines: string[];
}
interface Config {
  internal: boolean;
  public: boolean;
  memory: number;
  timeout: number;
  retryCount: number;
  retryDelay: number;
  invocableBy: string[];
  openToPendingDevices: boolean;
  wsAuth: string;
  invocationLog: string;
  invocationLogRetentionDays: number;
}
type Json = Record<string, unknown>;
interface Io {
  readCli(root: string): { network: string; auth: string };
  session(gateway: string, namespace: string): Promise<string>;
  read(url: string, token: string): Promise<unknown>;
  dirtyCount(root: string): Promise<number>;
}

/* eslint-disable @typescript-eslint/no-require-imports */
const guard: {
  runGuard(a: {
    argv: string[];
    env: Record<string, string>;
    root: string;
    io: Io;
  }): Promise<Result>;
} = require("../../scripts/deploy-guard-run.cjs");
const lib: {
  readRepo(root: string): Record<string, Config>;
} = require("../../scripts/deploy-guard-lib.cjs");
const secretsLib: { readNames(dir: string): string[] } = require("../../scripts/infisical-lib.cjs");
const keysLib: {
  readKeyManifest(
    env?: Record<string, string | undefined>,
  ): Record<string, { label: string; id?: number }[]>;
  manifestFor(
    m: Record<string, { label: string; id?: number }[]>,
    ns: string,
  ): { label: string; id?: number }[];
} = require("../../scripts/namespace-keys-lib.cjs");
/* eslint-enable @typescript-eslint/no-require-imports */

const ROOT = join(__dirname, "..", "..");
const NS = "example-ns";
const NETWORK_GATEWAY = "https://devnet.orama.test";
const NAMESPACE_GATEWAY = `https://ns-${NS}.devnet.orama.test`;
const ARGV = ["--network", "example-net", "--namespace", NS];
const ENV = { ORAMA_TOKEN: FAKE_ADMIN_KEY };
const CLI = {
  network: JSON.stringify({ name: "example-net", gateway_url: NETWORK_GATEWAY }),
  auth: `Authenticated with ${NETWORK_GATEWAY}\n  namespace:  ${NS}\n  role:       admin\n`,
};

const repo = lib.readRepo(ROOT);
const manifest = JSON.parse(
  readFileSync(join(ROOT, "serverless", "triggers.json"), "utf8"),
) as Record<string, string[]>;
const webrtcWanted = JSON.parse(
  readFileSync(join(ROOT, "serverless", "webrtc-policy.json"), "utf8"),
) as { require_admission: boolean };

const rowOf = (name: string, c: Config): Json => ({
  id: `id-${name}`,
  name,
  namespace: NS,
  version: 1,
  wasm_cid: `Qm-${name}`,
  wasm_sha256: null,
  memory_limit_mb: c.memory,
  timeout_seconds: c.timeout,
  is_public: c.public,
  is_internal: c.internal,
  retry_count: c.retryCount,
  retry_delay_seconds: c.retryDelay,
  status: "active",
  ...(c.invocableBy.length > 0 ? { invocable_by: c.invocableBy } : {}),
  ...(c.openToPendingDevices ? { open_to_pending_devices: true } : {}),
  ...(c.wsAuth ? { ws_auth: c.wsAuth } : {}),
  ...(c.invocationLog ? { invocation_log: c.invocationLog } : {}),
  ...(c.invocationLogRetentionDays > 0
    ? { invocation_log_retention_days: c.invocationLogRetentionDays }
    : {}),
});
const triggerOf = (entry: string, i: number): Json =>
  entry.startsWith("cron:")
    ? { id: `t${i}`, kind: "cron", cron_expression: entry.slice(5), enabled: true }
    : { id: `t${i}`, kind: "pubsub", topic: entry.slice(7), enabled: true };

/** The namespace that is exactly the repo; a test bends one route of it. */
function namespace(over: Record<string, () => unknown> = {}) {
  const functions = Object.entries(repo).map(([n, c]) => rowOf(n, c));
  const keys = keysLib.manifestFor(keysLib.readKeyManifest(), `devnet/${NS}`).map((e, i) => ({
    id: e.id ?? i + 100,
    name: e.label,
    permissions: ["*:*:*"],
    expires_at: "2099-01-01T00:00:00Z",
  }));
  const routes: Record<string, () => unknown> = {
    "/v1/functions?all=true": () => ({ functions, count: functions.length }),
    "/v1/functions/secrets": () => {
      const secrets = secretsLib.readNames(join(ROOT, "serverless"));
      return { secrets, count: secrets.length };
    },
    "/v1/namespace/keys": () => ({ namespace: NS, keys }),
    "/v1/webrtc/config": () => ({ require_admission: webrtcWanted.require_admission }),
    ...over,
  };
  return (url: string): unknown => {
    const u = new URL(url);
    const path = u.pathname + u.search;
    const t = /^\/v1\/functions\/([^/]+)\/triggers$/.exec(u.pathname);
    if (t && !over[path]) {
      const list = (manifest[t[1]] ?? []).map(triggerOf);
      return { triggers: list, count: list.length };
    }
    const route = routes[path];
    if (!route) throw new Error(`the fake gateway has no route ${path}`);
    return route();
  };
}

function harness(answer = namespace(), cli = CLI) {
  const sessions: string[] = [];
  const reads: { url: string; token: string }[] = [];
  const io: Io = {
    readCli: () => cli,
    session: async gateway => {
      sessions.push(gateway);
      return `session@${new URL(gateway).host}`;
    },
    read: async (url, token) => {
      reads.push({ url, token });
      return answer(url);
    },
    dirtyCount: async () => 0,
  };
  const run = () => guard.runGuard({ argv: ARGV, env: ENV, root: ROOT, io });
  return { run, sessions, reads, io };
}

describe("the deploy guard's run", () => {
  it("is exit 0 when the namespace is the repo, over one session per gateway", async () => {
    const h = harness();
    const r = await h.run();
    expect(r.why).toBe("OK");
    expect(r.exit).toBe(0);
    // The key is traded at the network gateway and at the namespace's own, once each.
    expect(h.sessions).toEqual([NETWORK_GATEWAY, NAMESPACE_GATEWAY]);
    for (const { url, token } of h.reads) {
      const own = url.startsWith(NAMESPACE_GATEWAY);
      expect(token).toBe(
        own ? "session@ns-example-ns.devnet.orama.test" : "session@devnet.orama.test",
      );
    }
    // One list for every function, one trigger read each, then secrets, webrtc, keys.
    expect(h.reads.filter(x => x.url.endsWith("/v1/functions?all=true"))).toHaveLength(1);
    expect(h.reads.filter(x => x.url.endsWith("/triggers"))).toHaveLength(Object.keys(repo).length);
    expect(r.lines[0]).toContain(`${Object.keys(repo).length} deployed`);
  });

  it("is exit 1 with the finding named when the namespace drifts", async () => {
    const functions = Object.entries(repo)
      .filter(([n]) => n !== "message-create")
      .map(([n, c]) => rowOf(n, c));
    functions.push({ ...rowOf("wallet-link", repo["message-create"]), status: "deleted" });
    const r = await harness(
      namespace({ "/v1/functions?all=true": () => ({ functions, count: functions.length }) }),
    ).run();
    expect(r.exit).toBe(1);
    expect(r.why).toMatch(/^FAIL — 2 finding\(s\)/);
    expect(r.lines).toEqual(
      expect.arrayContaining([
        "  ✗ message-create: a function of this repo is not deployed",
        "  ✗ wallet-link@1: held (deleted) though the repo no longer has it — deleted, not invocable; kept until Orama purges it",
      ]),
    );
  });

  it("is exit 2 when a read fails, never a finding", async () => {
    // MUTATION: a failed read caught and judged as empty — "nothing held" and "could not ask" are two facts.
    for (const path of [
      "/v1/functions?all=true",
      "/v1/functions/secrets",
      "/v1/namespace/keys",
      "/v1/webrtc/config",
    ]) {
      const r = await harness(
        namespace({
          [path]: () => {
            throw new Error("GET gateway: HTTP 500: boom");
          },
        }),
      ).run();
      expect(r).toMatchObject({
        exit: 2,
        why: "could not read the namespace: GET gateway: HTTP 500: boom",
      });
    }
  });

  it("is exit 2 when a trigger read fails", async () => {
    const answer = namespace();
    const h = harness((url: string) => {
      if (url.endsWith("/fanout-sweep/triggers")) throw new Error("HTTP 404: Function not found");
      return answer(url);
    });
    expect((await h.run()).exit).toBe(2);
  });

  it("is exit 2 when an answer is in a shape it cannot read", async () => {
    // MUTATION: a malformed row defaulted — a function with no memory limit judged as the repo's.
    const bad = Object.entries(repo).map(([n, c]) => ({ ...rowOf(n, c), memory_limit_mb: "64" }));
    const cases: Record<string, () => unknown> = {
      "/v1/functions?all=true": () => ({ functions: bad, count: bad.length }),
      "/v1/functions/secrets": () => ({ secrets: "all of them", count: 1 }),
      "/v1/namespace/keys": () => ({ namespace: NS, keys: [] }),
    };
    for (const [path, answer] of Object.entries(cases)) {
      const r = await harness(namespace({ [path]: answer })).run();
      expect(r.exit).toBe(2);
      expect(r.why).toMatch(/^could not read the namespace: /);
    }
  });

  it("is exit 2 when the WebRTC config names no require_admission", async () => {
    // MUTATION: "off" and "could not tell" the same — rooms judged open or closed on no word.
    for (const config of [{}, { require_admission: "true" }, null]) {
      const r = await harness(namespace({ "/v1/webrtc/config": () => config })).run();
      expect(r).toMatchObject({
        exit: 2,
        why: "could not read the namespace: the gateway's WebRTC config names no require_admission",
      });
    }
  });

  it("is exit 2 before any read when the CLI points elsewhere", async () => {
    const h = harness(namespace(), {
      ...CLI,
      network: JSON.stringify({ name: "example-testnet", gateway_url: NETWORK_GATEWAY }),
    });
    const r = await h.run();
    expect(r.exit).toBe(2);
    expect(r.why).toMatch(
      /the CLI points at network "example-testnet", not "example-net".* — refusing$/,
    );
    expect(h.sessions).toEqual([]);
    expect(h.reads).toEqual([]);
  });

  it("is exit 2 when the CLI's target changes during the reads", async () => {
    let asked = 0;
    const h = harness();
    h.io.readCli = () => {
      asked += 1;
      return asked === 1 ? CLI : { ...CLI, auth: CLI.auth.replace(NS, "example-ns2") };
    };
    const r = await h.run();
    expect(r.exit).toBe(2);
    expect(r.why).toMatch(/after the reads — refusing$/);
  });

  it("is exit 2 for a session of another namespace: the reads never start", async () => {
    const h = harness();
    h.io.session = async () => {
      throw new Error("the session is for another namespace, not example-ns");
    };
    const r = await h.run();
    expect(r.exit).toBe(2);
    expect(h.reads).toEqual([]);
  });
});
