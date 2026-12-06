/**
 * The deploy run (scripts/deploy-run.cjs) with every contact with
 * the world stubbed: TinyGo, the key trade, the gateway's reads, the deploy
 * upload and the trigger routes. A fixture repo in a temp dir; nothing leaves the
 * machine and nothing waits in real time (the clock is injected and moves only
 * when a stub says so).
 *
 * What it holds: builds before the one session, ONE read of what runs, the
 * router's wave settled before any handler is sent, at most 4 deploys in flight,
 * an answer that does not name the build failing that function alone, triggers
 * restored and read back right after each deploy (and for a function already
 * running its build), the session re-traded only past 12 minutes, a dry run that
 * builds, trades and writes nothing, and a failed build sending nothing.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

interface Trigger {
  id: string;
  kind: "cron" | "pubsub";
  what: string;
}
interface Form {
  fields: [string, string][];
  file: { field: string; name: string; bytes: Buffer };
}
interface Io {
  build(dir: string, args: string[]): Promise<unknown>;
  session(): Promise<string>;
  read(url: string, token: string): Promise<unknown>;
  call(method: string, url: string, token: string, body?: unknown): Promise<unknown>;
  upload(url: string, token: string, form: Form): Promise<unknown>;
  appliedMigrations(): Promise<unknown>;
}
interface Args {
  only: Set<string> | null;
  dryRun: boolean;
  noBuild: boolean;
  all: boolean;
  migrate: boolean;
  hold: number[];
}
interface Run {
  parseArgs(argv: string[]): Args;
  RETRADE_AFTER_MS: number;
  runDeploy(a: {
    args: Args;
    target: { network: string; namespace: string; networkGateway: string };
    root: string;
    io: Io;
    say: (line: string) => void;
    warn: (line: string) => void;
    now: () => number;
    deployPool?: number;
  }): Promise<number>;
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const run: Run = require("../../scripts/deploy-run.cjs");

const GATEWAY = "https://devnet.orama.test";
const TARGET = { network: "example-net", namespace: "example-ns", networkGateway: GATEWAY };
const MINUTE = 60_000;

/** A WASM module whose export section names `entry`, tagged with the function. */
function wasmOf(name: string): Buffer {
  const entry = name === "rpc-router" ? "_initialize" : "_start";
  const header = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const custom = [0x00, 1 + name.length, name.length, ...Buffer.from(name)];
  const exports = [1, entry.length, ...Buffer.from(entry), 0x00, 0x00];
  return Buffer.from([...header, ...custom, 0x07, exports.length, ...exports]);
}
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** The repo: the router, handlers behind it, a cron and a topic function. */
const YAML: Record<string, string> = {
  "rpc-router": "name: rpc-router\nws_persistent: true\n",
  "cron-fn": "name: cron-fn\ninternal: true\n",
  "topic-fn": "name: topic-fn\ninternal: true\n",
};
const HANDLERS = ["h1", "h2", "h3", "h4", "h5", "h6"];
for (const h of HANDLERS) YAML[h] = `name: ${h}\ninvocable_by: [rpc-router]\n`;
const MIGRATE_YAML = "name: migrate\ninternal: true\nmemory: 96\ntimeout: 60\n";
const MANIFEST = { "cron-fn": ["cron:* * * * *"], "topic-fn": ["pubsub:t:new"] };
const MIGRATIONS: Record<string, string> = {
  "0001_baseline_local.sql": "local",
  "0002_baseline_server.sql": "server",
  "0346_new_column.sql": "server",
  "0350_after_the_functions.sql": "server",
  "0351_device_only.sql": "local",
};
/** What a namespace that stands on the tree's schema has recorded. */
const APPLIED = ["0002_baseline_server", "0346_new_column", "0350_after_the_functions"];

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "deploy-run-"));
  for (const [name, yaml] of Object.entries(YAML)) {
    mkdirSync(join(root, "serverless", name), { recursive: true });
    writeFileSync(join(root, "serverless", name, "function.yaml"), yaml);
  }
  writeFileSync(join(root, "serverless", "triggers.json"), JSON.stringify(MANIFEST));
  // The tree's migrations: the two baselines, two server ones and a device one.
  mkdirSync(join(root, "db", "migrations", "_meta"), { recursive: true });
  for (const [file, target] of Object.entries(MIGRATIONS)) {
    writeFileSync(join(root, "db", "migrations", file), `-- @target: ${target}\nSELECT 1;\n`);
  }
  writeFileSync(
    join(root, "serverless", "development-only.json"),
    JSON.stringify({ functions: { h6: "the tier switch, for testing" } }),
  );
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

interface WorldOpts {
  ns?: Record<string, { sha256: string; triggers: Trigger[] }>;
  failBuild?: string;
  wrongSha?: string;
  refuse?: string;
  uploadMs?: number;
  /** The target's applied migrations, or an Error its status read throws. */
  applied?: string[] | Error;
}

/** The world the run acts in: a namespace, a clock, and a log of every contact. */
function world(opts: WorldOpts = {}) {
  const log: string[] = [];
  const ns = opts.ns ?? {};
  let clock = 0;
  let sessions = 0;
  let next = 0;
  const flight = { now: 0, max: 0 };
  const row = (name: string) => ({
    name,
    namespace: "example-ns",
    status: "active",
    version: 1,
    wasm_cid: `Qm${name}`,
    wasm_sha256: ns[name].sha256,
    is_internal: name.endsWith("-fn"),
    is_public: false,
    memory_limit_mb: 64,
    timeout_seconds: 30,
    retry_count: 0,
    retry_delay_seconds: 5,
    ...(name.startsWith("h") ? { invocable_by: ["rpc-router"] } : {}),
  });
  const wire = (t: Trigger) =>
    t.kind === "cron"
      ? { id: t.id, kind: "cron", cron_expression: t.what, enabled: true }
      : { id: t.id, kind: "pubsub", topic: t.what, enabled: true };
  const fnOf = (url: string) => decodeURIComponent(/\/v1\/functions\/([^/]+)\//.exec(url)![1]);
  const io: Io = {
    build: async (dir, args) => {
      const name = basename(dir);
      log.push(`build ${name} ${args.join(" ")}`);
      if (opts.failBuild === name)
        throw Object.assign(new Error("exit 1"), { stderr: "tinygo: boom" });
      writeFileSync(join(dir, "function.wasm"), wasmOf(name));
    },
    session: async () => {
      log.push(`session s${++sessions}`);
      return `s${sessions}`;
    },
    read: async (url, token) => {
      if (/^https:\/\/(devnet|testnet)\.orama\.test\/v1\/functions\?all=true$/.test(url)) {
        log.push(`functions ${token}`);
        const rows = Object.keys(ns).map(row);
        return { functions: rows, count: rows.length };
      }
      const name = fnOf(url);
      log.push(`triggers list ${name}`);
      return { triggers: ns[name].triggers.map(wire), count: ns[name].triggers.length };
    },
    call: async (method, url, token, body) => {
      const name = fnOf(url);
      if (method === "DELETE") {
        ns[name].triggers = ns[name].triggers.filter(t => !url.endsWith(`/${t.id}`));
        log.push(`triggers delete ${name}`);
        return null;
      }
      const b = body as { cron_expression?: string; topic?: string };
      const t: Trigger = b.cron_expression
        ? { id: `t${++next}`, kind: "cron", what: b.cron_expression }
        : { id: `t${++next}`, kind: "pubsub", what: b.topic! };
      ns[name].triggers.push(t);
      log.push(`triggers add ${name} ${t.kind}:${t.what} ${token}`);
      return null;
    },
    appliedMigrations: async () => {
      log.push("schema status");
      const applied = opts.applied ?? APPLIED;
      if (applied instanceof Error) throw applied;
      return applied;
    },
    upload: async (url, token, form) => {
      const name = form.fields[0][1];
      log.push(`upload ${name} ${token}`);
      flight.max = Math.max(flight.max, ++flight.now);
      // Yield, so that whatever else the run would send meanwhile is sent.
      await new Promise(resolve => setImmediate(resolve));
      flight.now--;
      clock += opts.uploadMs ?? 0;
      log.push(`settled ${name}`);
      if (opts.refuse === name) throw new Error(`POST ${url}: HTTP 401: token expired`);
      const sha256 = sha(form.file.bytes);
      // A deploy drops the function's triggers.
      ns[name] = { sha256, triggers: [] };
      return { function: { name, wasm_sha256: opts.wrongSha === name ? "0".repeat(64) : sha256 } };
    },
  };
  return { io, log, flight, now: () => clock, sessions: () => sessions };
}

async function deploy(argv: string[], w: ReturnType<typeof world>, deployPool?: number) {
  const out: string[] = [];
  const err: string[] = [];
  const exit = await run.runDeploy({
    args: run.parseArgs(argv),
    target: TARGET,
    root,
    io: w.io,
    say: line => out.push(line),
    warn: line => err.push(line),
    now: w.now,
    deployPool,
  });
  return { exit, out: out.join("\n"), err: err.join("\n") };
}

/** h6 is development-only, and example-ns is its namespace: every fixture function deploys. */
const ALL = ["rpc-router", "cron-fn", "topic-fn", ...HANDLERS];

describe("a full deploy", () => {
  it("builds every function first, then trades the key once and reads what runs once", async () => {
    const w = world();
    const r = await deploy([], w);
    expect(r.exit).toBe(0);
    const builds = w.log.filter(l => l.startsWith("build"));
    expect(builds).toHaveLength(ALL.length);
    // MUTATION: the session traded before the builds — their minutes eat its 15.
    expect(w.log.indexOf("session s1")).toBeGreaterThan(
      w.log.lastIndexOf(builds[builds.length - 1]),
    );
    expect(w.sessions()).toBe(1);
    expect(w.log.filter(l => l.startsWith("functions"))).toEqual(["functions s1"]);
    expect(builds).toContain(
      "build rpc-router build -o function.wasm -target wasi -no-debug -buildmode=c-shared .",
    );
    expect(builds).toContain("build h1 build -o function.wasm -target wasi -no-debug .");
    expect(r.out).toMatch(/Wall time: +\d+\.\d s/);
  });

  it("settles the router's wave before any handler is sent", async () => {
    // MUTATION: one pool over every function — a handler sent while the router
    // is not yet deployed, which Orama refuses on a fresh namespace.
    const w = world();
    await deploy([], w);
    const firstOther = w.log.findIndex(l => /^upload (?!rpc-router)/.test(l));
    expect(w.log.indexOf("settled rpc-router")).toBeLessThan(firstOther);
  });

  it("has at most 4 deploys in flight", async () => {
    const w = world();
    await deploy([], w);
    // Eight in the second wave: the pool is full and never fuller.
    expect(w.flight.max).toBe(4);
  });

  it("restores each function's triggers right after its own deploy, and reads them back", async () => {
    // One deploy at a time, so the order across functions is the run's own.
    // MUTATION: the restore moved to a pass after every deploy.
    const w = world();
    const r = await deploy(["--only", "cron-fn,topic-fn,h1"], w, 1);
    expect(r.exit).toBe(0);
    expect(w.log.filter(l => /^(upload|triggers)/.test(l))).toEqual([
      "upload cron-fn s1",
      "triggers list cron-fn",
      "triggers add cron-fn cron:* * * * * s1",
      "triggers list cron-fn",
      "upload h1 s1",
      "upload topic-fn s1",
      "triggers list topic-fn",
      "triggers add topic-fn pubsub:t:new s1",
      "triggers list topic-fn",
    ]);
    expect(r.out).toContain(
      "[cron-fn] not deployed — deployed ✓\n    triggers: restored — +cron:* * * * *",
    );
  });

  it("holds a function that already runs its build to its triggers, and sends nothing", async () => {
    const built = sha(wasmOf("cron-fn"));
    const w = world({ ns: { "cron-fn": { sha256: built, triggers: [] } } });
    const r = await deploy(["--only", "cron-fn"], w);
    expect(r.exit).toBe(0);
    expect(w.log.filter(l => l.startsWith("upload"))).toEqual([]);
    expect(w.log.filter(l => l.startsWith("triggers"))).toEqual([
      "triggers list cron-fn",
      "triggers add cron-fn cron:* * * * * s1",
      "triggers list cron-fn",
    ]);
    expect(r.out).toContain("[cron-fn] = runs this build already");
  });
});

describe("a deploy that fails", () => {
  it("an answer that does not name the build fails that function alone, with no restore", async () => {
    const w = world({ wrongSha: "cron-fn" });
    const r = await deploy([], w);
    expect(r.exit).toBe(1);
    expect(r.out).toMatch(/\[cron-fn\] not deployed — ✗ FAILED/);
    expect(r.out).toMatch(/✗ cron-fn\n {4}the answer names wasm_sha256 0{64}, not the build sent/);
    expect(w.log).not.toContain("triggers list cron-fn");
    expect(r.out).toContain("Re-run the failed set with: --only cron-fn\n");
    expect(r.out).toContain(`Deployed: ${ALL.length - 1}, already running this build: 0`);
  });

  it("a failed build is named and nothing of it is sent; the rest go", async () => {
    const w = world({ failBuild: "h2" });
    const r = await deploy([], w);
    expect(r.exit).toBe(1);
    expect(r.out).toContain("[h2] ✗ BUILD FAILED");
    expect(r.out).toContain("✗ h2\n    tinygo: boom");
    expect(w.log.some(l => l.startsWith("upload h2"))).toBe(false);
    expect(w.log).toContain("upload h1 s1");
  });

  it("a 401 is that function's failure, never a reason to trade the key again", async () => {
    const w = world({ refuse: "h1" });
    const r = await deploy([], w);
    expect(r.exit).toBe(1);
    expect(r.out).toContain("HTTP 401: token expired");
    expect(w.sessions()).toBe(1);
  });
});

describe("the session", () => {
  it("is traded again only once it is 12 minutes old, before the next write", async () => {
    // Each deploy takes 5 minutes on the injected clock; one at a time.
    // MUTATION: never re-traded — writes past 15 minutes go out on a dead session.
    expect(run.RETRADE_AFTER_MS).toBe(12 * MINUTE);
    const w = world({ uploadMs: 5 * MINUTE });
    await deploy(["--only", "rpc-router,h1,h2,h3,h4"], w, 1);
    expect(w.log.filter(l => l.startsWith("upload"))).toEqual([
      "upload rpc-router s1",
      "upload h1 s1",
      "upload h2 s1",
      "upload h3 s2",
      "upload h4 s2",
    ]);
    expect(w.sessions()).toBe(2);
  });
});

describe("what is refused or left alone", () => {
  it("a dry run builds nothing, trades nothing and writes nothing", async () => {
    const w = world();
    const r = await deploy(["--dry-run"], w);
    expect(r.exit).toBe(0);
    // It reads what the target applied, so its plan says whether the deploy
    // would be refused, and nothing else.
    expect(w.log).toEqual(["schema status"]);
    expect(r.out).toContain("DRY RUN");
    // The router first, as it would be sent.
    expect(r.out.indexOf("[rpc-router] skip (dry-run)")).toBeLessThan(r.out.indexOf("[h1] skip"));
  });

  it("a function.yaml with a key the reader does not know stops the run before any build", async () => {
    writeFileSync(join(root, "serverless", "h1", "function.yaml"), "name: h1\nenv:\n  A: b\n");
    const w = world();
    const r = await deploy([], w);
    expect(r.exit).toBe(2);
    expect(r.err).toBe("ERROR: serverless/h1/function.yaml: env holds A");
    expect(w.log).toEqual([]);
  });

  it("a development-only function named for another namespace is refused before any build", async () => {
    const w = world();
    const out: string[] = [];
    const exit = await run.runDeploy({
      args: run.parseArgs(["--only", "h6"]),
      target: { ...TARGET, namespace: "other-ns" },
      root,
      io: w.io,
      say: () => {},
      warn: line => out.push(line),
      now: w.now,
    });
    expect(exit).toBe(2);
    expect(out.join("\n")).toContain("refusing to deploy h6 to devnet/other-ns");
    expect(w.log).toEqual([]);
  });

  // The production app's namespace has the development one's NAME, on testnet:
  // judged by the name alone, the self-grant would go there.
  const TESTNET = {
    network: "example-testnet",
    namespace: "example-ns",
    networkGateway: "https://testnet.orama.test",
  };

  it("--only of a development-only function to testnet's example-ns is refused, exit 2, nothing built", async () => {
    const w = world();
    const out: string[] = [];
    const exit = await run.runDeploy({
      args: run.parseArgs(["--only", "h6"]),
      target: TESTNET,
      root,
      io: w.io,
      say: () => {},
      warn: line => out.push(line),
      now: w.now,
    });
    // MUTATION: the namespace compared by name — `deploy:function --deployment <production> h6` sends the self-grant.
    expect(exit).toBe(2);
    expect(out.join("\n")).toContain("refusing to deploy h6 to testnet/example-ns");
    expect(w.log).toEqual([]);
  });

  it("a bulk deploy to testnet's example-ns leaves the development-only function out", async () => {
    const w = world();
    const said: string[] = [];
    const exit = await run.runDeploy({
      args: run.parseArgs([]),
      target: TESTNET,
      root,
      io: w.io,
      say: line => said.push(line),
      warn: () => {},
      now: w.now,
    });
    expect(exit).toBe(0);
    expect(said.join("\n")).toContain(
      "Left out:    h6 (development-only: devnet/example-ns alone)",
    );
    // MUTATION: left out of the plan and still built or sent.
    expect(w.log.filter(l => /\bh6\b/.test(l))).toEqual([]);
    expect(w.log.some(l => /\bh5\b/.test(l))).toBe(true);
  });

  it("a target on no known network is refused before any build", async () => {
    const w = world();
    const out: string[] = [];
    const exit = await run.runDeploy({
      args: run.parseArgs([]),
      target: { ...TARGET, networkGateway: "https://gateway.example" },
      root,
      io: w.io,
      say: () => {},
      warn: line => out.push(line),
      now: w.now,
    });
    expect(exit).toBe(2);
    expect(out.join("\n")).toContain("no known Orama network");
    expect(w.log).toEqual([]);
  });

  it("--no-build sends the build already there and refuses a missing one", async () => {
    writeFileSync(join(root, "serverless", "h1", "function.wasm"), wasmOf("h1"));
    const w = world();
    const r = await deploy(["--no-build", "--only", "h1,h2"], w);
    expect(r.exit).toBe(1);
    expect(w.log.filter(l => l.startsWith("build"))).toEqual([]);
    expect(w.log).toContain("upload h1 s1");
    expect(r.out).toContain("✗ h2\n    --no-build set but function.wasm is missing");
  });

  it("--only with no name is refused", () => {
    expect(() => run.parseArgs(["--only"])).toThrow("--only names no function");
    expect(() => run.parseArgs(["--only", "--all"])).toThrow("--only names no function");
  });

  it("never sends migrate in a bulk deploy or by --only", async () => {
    mkdirSync(join(root, "serverless", "migrate"));
    writeFileSync(join(root, "serverless", "migrate", "function.yaml"), MIGRATE_YAML);
    const w = world();
    expect((await deploy([], w)).exit).toBe(0);
    expect(w.log.some(l => / migrate( |$)/.test(l))).toBe(false);
    const named = await deploy(["--only", "migrate"], world());
    expect(named.exit).toBe(2);
    expect(named.err).toContain("--only names no deployable function: migrate");
  });

  it("--migrate sends migrate alone, the build already there, and checks the answer", async () => {
    // db-migrate.mjs deploy: the build the smoke run passed, never a rebuild.
    mkdirSync(join(root, "serverless", "migrate"));
    writeFileSync(join(root, "serverless", "migrate", "function.yaml"), MIGRATE_YAML);
    writeFileSync(join(root, "serverless", "migrate", "function.wasm"), wasmOf("migrate"));
    const w = world();
    const r = await deploy(["--migrate"], w);
    expect(r.exit).toBe(0);
    expect(w.log.filter(l => l.startsWith("build"))).toEqual([]);
    expect(w.log.filter(l => l.startsWith("upload"))).toEqual(["upload migrate s1"]);
    const wrong = world({ wrongSha: "migrate" });
    expect((await deploy(["--migrate"], wrong)).exit).toBe(1);
  });

  it("--migrate with --only is refused", () => {
    expect(() => run.parseArgs(["--migrate", "--only", "h1"])).toThrow(
      "--migrate deploys migrate alone",
    );
  });
});

describe("the schema the functions need", () => {
  const nothingSent = (w: ReturnType<typeof world>) => {
    expect(w.log.filter(l => /^(build|session|upload|functions)/.test(l))).toEqual([]);
  };

  it("is read before anything is built, and a target that stands on it is deployed", async () => {
    const w = world();
    const r = await deploy([], w);
    expect(r.exit).toBe(0);
    expect(w.log[0]).toBe("schema status");
    expect(r.out).toContain("Schema:      every server migration applied");
  });

  it("a target short of a server migration is refused, exit 2, nothing built or sent", async () => {
    const w = world({ applied: ["0002_baseline_server", "0350_after_the_functions"] });
    const r = await deploy([], w);
    // MUTATION: the check skipped, or run after the builds — the functions name
    // a column the database does not have, and every read of it fails.
    expect(r.exit).toBe(2);
    expect(r.err).toContain("the target has not applied 0346_new_column");
    nothingSent(w);
    // A dry run says so too, and --only is no way around it.
    expect((await deploy(["--dry-run"], world({ applied: ["0002_baseline_server"] }))).exit).toBe(
      2,
    );
    expect(
      (await deploy(["--only", "h1"], world({ applied: ["0002_baseline_server"] }))).exit,
    ).toBe(2);
  });

  it("a device-only migration is not the target's to have", async () => {
    // MUTATION: every migration of the tree required — a deploy refused for good.
    expect((await deploy([], world({ applied: APPLIED }))).exit).toBe(0);
  });

  it("is judged by number, as the runner applies: an old namespace's 0002 under another name counts", async () => {
    const w = world({
      applied: ["0002_server_tables_v1", "0346_new_column", "0350_after_the_functions"],
    });
    expect((await deploy([], w)).exit).toBe(0);
  });

  it("--hold lets a migration that must follow the functions be pending, and no other", async () => {
    const pending = ["0002_baseline_server", "0346_new_column"];
    expect((await deploy(["--hold", "0350"], world({ applied: pending }))).exit).toBe(0);
    const r = await deploy(["--hold", "0350"], world({ applied: ["0002_baseline_server"] }));
    expect(r.exit).toBe(2);
    expect(r.err).toContain("0346_new_column");
  });

  it("a held number the tree lacks, or the target already applied, is refused", async () => {
    const lacks = await deploy(["--hold", "0349"], world());
    expect(lacks.exit).toBe(2);
    expect(lacks.err).toContain("--hold 0349: this tree has no such server migration");
    const done = await deploy(["--hold", "0350"], world());
    expect(done.exit).toBe(2);
    expect(done.err).toContain(
      "--hold 0350_after_the_functions: the target has applied it already",
    );
    expect(() => run.parseArgs(["--hold", "350"])).toThrow("--hold takes migration numbers");
    expect(() => run.parseArgs(["--migrate", "--hold", "0350"])).toThrow("held to no schema");
  });

  it("a status that cannot be read refuses the deploy, never reads as none missing", async () => {
    const w = world({ applied: new Error("migrate is not deployed") });
    const r = await deploy([], w);
    // MUTATION: a failed read taken for "nothing missing".
    expect(r.exit).toBe(2);
    expect(r.err).toContain(
      "could not read the migrations example-ns has applied: migrate is not deployed",
    );
    nothingSent(w);
  });

  it("migrate itself is never held to it: it is how the database gets there", async () => {
    mkdirSync(join(root, "serverless", "migrate"));
    writeFileSync(join(root, "serverless", "migrate", "function.yaml"), MIGRATE_YAML);
    writeFileSync(join(root, "serverless", "migrate", "function.wasm"), wasmOf("migrate"));
    const w = world({ applied: [] });
    expect((await deploy(["--migrate"], w)).exit).toBe(0);
    expect(w.log).not.toContain("schema status");
  });
});

describe("the CLI's answer to migrate status", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const floor = require("../../scripts/schema-floor.cjs") as {
    appliedFromStatus(out: string): string[];
  };

  it("is read for applied_all, after whatever the CLI prints first", () => {
    expect(
      floor.appliedFromStatus(
        'invoking…\n{"ok":true,"result":{"applied_all":["0002_x"],"applied":[]}}',
      ),
    ).toEqual(["0002_x"]);
  });

  it("an answer without applied_all is no answer", () => {
    // MUTATION: `applied` (only what the deployed build embeds) taken instead.
    expect(() => floor.appliedFromStatus('{"ok":true,"result":{"applied":["0002_x"]}}')).toThrow(
      "names no applied_all list",
    );
    expect(() => floor.appliedFromStatus("error: not found")).toThrow("printed no JSON");
  });
});
