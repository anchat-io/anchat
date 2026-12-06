/**
 * A redeploy drops a function's triggers, so a function's triggers are
 * restored beside its deploy (scripts/triggers-lib.cjs, deploy-run.cjs,
 * triggers-apply.mjs), and the deploy guard names a trigger that is missing.
 *
 * Two layers, nothing leaves the machine (triggers go over the
 * gateway's routes with one session, not the CLI):
 *   1. triggers-lib in-process, against a stub io;
 *   2. the real scripts as subprocesses: a stub `orama` on PATH answers the two
 *      target commands, and a preloaded fetch stub (NODE_OPTIONS=--import) keeps
 *      a namespace in a JSON file and DROPS a function's triggers on a deploy
 *      (the failure itself), over a fixture repo in a temp dir. The ORDER of a
 *      function's calls is the contract — its triggers are read, written and
 *      read again right after its own deploy — so the stub's log is asserted,
 *      not just the end state. (The order across functions, one deploy at a
 *      time, is held in-process by tests/specs/deploy-run.test.ts.)
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_ADMIN_KEY } from "../helpers/fakeOramaKeys";

interface LiveTrigger {
  id: string;
  kind: string;
  what: string;
  enabled: boolean;
}
type Manifest = Record<string, string[]>;
interface TriggerIo {
  list(name: string): Promise<LiveTrigger[]>;
  add(name: string, body: Record<string, string>): Promise<unknown>;
  remove(name: string, id: string): Promise<unknown>;
}
interface TriggersLib {
  addBody(a: { name: string; key: string }): Record<string, string>;
  gatewayTriggers(a: {
    gateway: string;
    bearer: () => Promise<string>;
    read: (url: string, token: string) => Promise<unknown>;
    call: (method: string, url: string, token: string, payload?: unknown) => Promise<unknown>;
  }): TriggerIo;
  restoreFunctionTriggers(a: {
    name: string;
    manifest: Manifest;
    io: TriggerIo;
  }): Promise<{ added: string[]; removed: string[] }>;
}
interface GuardLib {
  judgeTriggers(name: string, live: Omit<LiveTrigger, "id">[], wanted: string[]): string[];
}

/* eslint-disable @typescript-eslint/no-require-imports */
const triggersLib: TriggersLib = require("../../scripts/triggers-lib.cjs");
const guardLib: GuardLib = require("../../scripts/deploy-guard-lib.cjs");
/* eslint-enable @typescript-eslint/no-require-imports */

const SCRIPTS = join(__dirname, "..", "..", "scripts");

describe("the request a trigger is added with", () => {
  it("keeps a cron schedule whole and a topic whole, never both", () => {
    // MUTATION: splitting the schedule on spaces, or the topic on ":", sends the
    // gateway half a schedule (`messages` for `messages:new`).
    expect(triggersLib.addBody({ name: "fanout-sweep", key: "cron:* * * * *" })).toEqual({
      cron_expression: "* * * * *",
    });
    expect(
      triggersLib.addBody({ name: "message-push-handler", key: "pubsub:messages:new" }),
    ).toEqual({ topic: "messages:new" });
  });

  it("refuses a key that is neither a cron nor a topic", () => {
    expect(() => triggersLib.addBody({ name: "a", key: "crn:0 * * * *" })).toThrow(/not cron:/);
    expect(() => triggersLib.addBody({ name: "a", key: "cron:" })).toThrow(/not cron:/);
  });

  it("goes to the function's own routes, with the session asked for at each request", async () => {
    const sent: string[] = [];
    let n = 0;
    const io = triggersLib.gatewayTriggers({
      gateway: "https://devnet.orama.test",
      // MUTATION: the bearer read once when the io is made — a renewed session
      // would never reach the trigger writes of a long run.
      bearer: async () => `s${++n}`,
      read: async (url, token) => {
        sent.push(`GET ${url} ${token}`);
        return { triggers: [], count: 0 };
      },
      call: async (method, url, token, payload) => {
        sent.push(`${method} ${url} ${token}${payload ? ` ${JSON.stringify(payload)}` : ""}`);
        return null;
      },
    });
    await io.list("fanout-sweep");
    await io.add("fanout-sweep", { cron_expression: "* * * * *" });
    await io.remove("fanout-sweep", "id/1");
    expect(sent).toEqual([
      "GET https://devnet.orama.test/v1/functions/fanout-sweep/triggers s1",
      'POST https://devnet.orama.test/v1/functions/fanout-sweep/triggers s2 {"cron_expression":"* * * * *"}',
      "DELETE https://devnet.orama.test/v1/functions/fanout-sweep/triggers/id%2F1 s3",
    ]);
  });

  it("reads a listing it cannot parse as an error, never as no triggers", async () => {
    const io = triggersLib.gatewayTriggers({
      gateway: "https://devnet.orama.test",
      bearer: async () => "s",
      read: async () => ({ triggers: null }),
      call: async () => null,
    });
    await expect(io.list("a")).rejects.toThrow(/could not read triggers/);
  });
});

describe("restoring one function's triggers", () => {
  /** An io stub: one function's triggers; `swallowAdds` accepts an add and keeps nothing. */
  const stub = (
    initial: LiveTrigger[],
    opts: { swallowAdds?: boolean; failAdd?: boolean } = {},
  ) => {
    const live = [...initial];
    const calls: string[] = [];
    let n = 0;
    const io: TriggerIo = {
      list: async () => {
        calls.push("list");
        return live.map(t => ({ ...t }));
      },
      add: async (_name, body) => {
        calls.push("add");
        if (opts.failAdd) throw new Error("POST devnet.orama.test/v1/…: HTTP 500: boom");
        if (opts.swallowAdds) return null;
        const kind = body.cron_expression ? "cron" : "pubsub";
        live.push({
          id: `new-${++n}`,
          kind,
          what: body.cron_expression ?? body.topic,
          enabled: true,
        });
        return null;
      },
      remove: async (_name, id) => {
        calls.push("delete");
        live.splice(
          live.findIndex(t => t.id === id),
          1,
        );
        return null;
      },
    };
    return { io, calls, live };
  };

  it("adds the trigger a redeploy dropped, and reads again to prove it landed", async () => {
    const { io, calls } = stub([]);
    const r = await triggersLib.restoreFunctionTriggers({
      name: "fanout-sweep",
      manifest: { "fanout-sweep": ["cron:* * * * *"] },
      io,
    });
    expect(r).toEqual({ added: ["cron:* * * * *"], removed: [] });
    // list, add, list — the second list is the proof.
    expect(calls).toEqual(["list", "add", "list"]);
  });

  it("writes nothing when the function already holds exactly its triggers", async () => {
    const { io, calls } = stub([{ id: "1", kind: "cron", what: "* * * * *", enabled: true }]);
    const r = await triggersLib.restoreFunctionTriggers({
      name: "fanout-sweep",
      manifest: { "fanout-sweep": ["cron:* * * * *"] },
      io,
    });
    expect(r).toEqual({ added: [], removed: [] });
    expect(calls).toEqual(["list"]);
  });

  it("throws when the gateway accepted an add and the namespace does not show it", async () => {
    // MUTATION: no second read — the same silent loss this exists for, one level down.
    const { io } = stub([], { swallowAdds: true });
    await expect(
      triggersLib.restoreFunctionTriggers({
        name: "fanout-sweep",
        manifest: { "fanout-sweep": ["cron:* * * * *"] },
        io,
      }),
    ).rejects.toThrow(/still differs after the restore[\s\S]*MISSING/);
  });

  it("names the step and what the gateway said when a write fails", async () => {
    const { io } = stub([], { failAdd: true });
    await expect(
      triggersLib.restoreFunctionTriggers({
        name: "fanout-sweep",
        manifest: { "fanout-sweep": ["cron:* * * * *"] },
        io,
      }),
    ).rejects.toThrow(/failed at add fanout-sweep cron:\* \* \* \* \*: .*HTTP 500: boom/);
  });

  it("replaces a disabled trigger and a duplicate, deleting before adding", async () => {
    const { io, calls } = stub([
      { id: "1", kind: "cron", what: "* * * * *", enabled: false },
      { id: "2", kind: "pubsub", what: "t", enabled: true },
      { id: "3", kind: "pubsub", what: "t", enabled: true },
    ]);
    const r = await triggersLib.restoreFunctionTriggers({
      name: "a",
      manifest: { a: ["cron:* * * * *", "pubsub:t"] },
      io,
    });
    expect(r.added).toEqual(["cron:* * * * *"]);
    expect(r.removed).toEqual(["cron:* * * * * (disabled)", "pubsub:t"]);
    expect(calls).toEqual(["list", "delete", "delete", "add", "list"]);
  });
});

describe("the guard on a trigger that is not there", () => {
  const live = (kind: string, what: string, enabled = true) => ({ kind, what, enabled });

  it("names a missing trigger as MISSING and says how to get it back", () => {
    // MUTATION: a missing trigger passing — a job stops, every invocation that
    // is left still logs SUCCESS, and nobody is told (37 days on testnet).
    expect(guardLib.judgeTriggers("fanout-sweep", [], ["cron:* * * * *"])).toEqual([
      "fanout-sweep: trigger cron:* * * * * is MISSING — it does not run (a redeploy drops a function's triggers; pnpm deploy:triggers --network <network> --namespace <namespace> --only fanout-sweep)",
    ]);
  });

  it("names a missing one among several that are held", () => {
    expect(
      guardLib.judgeTriggers("a", [live("pubsub", "t")], ["cron:0 * * * *", "pubsub:t"]),
    ).toEqual([expect.stringContaining("a: trigger cron:0 * * * * is MISSING")]);
  });

  it("names an unlisted trigger, a duplicate, and a disabled one as what each is", () => {
    expect(guardLib.judgeTriggers("a", [live("pubsub", "u")], [])).toEqual([
      "a: trigger pubsub:u is held, and serverless/triggers.json does not list it",
    ]);
    expect(
      guardLib.judgeTriggers("a", [live("pubsub", "t"), live("pubsub", "t")], ["pubsub:t"]),
    ).toEqual(["a: trigger pubsub:t is held, and serverless/triggers.json does not list it"]);
    // Both facts: the listed one does not run, and the held one is not the listed one.
    expect(
      guardLib.judgeTriggers("a", [live("cron", "0 * * * *", false)], ["cron:0 * * * *"]),
    ).toEqual([
      expect.stringContaining("a: trigger cron:0 * * * * is MISSING"),
      "a: trigger cron:0 * * * * (disabled) is held, and serverless/triggers.json does not list it",
    ]);
  });

  it("is silent when the namespace holds exactly the manifest", () => {
    expect(
      guardLib.judgeTriggers(
        "a",
        [live("cron", "0 * * * *"), live("pubsub", "t")],
        ["pubsub:t", "cron:0 * * * *"],
      ),
    ).toEqual([]);
  });
});

// --- the real scripts, against a stub `orama` and a stub gateway -------------

const ADMIN_KEY = FAKE_ADMIN_KEY;
const NETWORK = '{"name":"example-net","gateway_url":"https://devnet.orama.test"}';

/** The fixture's one server migration, which its namespace has applied. */
const APPLIED_STATUS = '{"ok":true,"result":{"applied_all":["0002_baseline_server"]}}';

/** The CLI answers the target check and the migrations the namespace applied
 *  (scripts/schema-floor.cjs) and nothing else: any other call fails. */
const ORAMA = `#!/bin/sh
echo "orama $*" >> "$STUB_LOG"
if [ "$1" = network ]; then echo '${NETWORK}'
elif [ "$1" = auth ]; then printf 'Authenticated with https://devnet.orama.test\\n  namespace:  example-ns\\n  role:       admin\\n'
elif [ "$1 $2 $3" = "function invoke migrate" ]; then echo '${APPLIED_STATUS}'
else echo "unexpected orama $*" >&2; exit 1; fi
`;

/**
 * The gateway: a namespace in a JSON file. A deploy DROPS the function's
 * triggers when STUB_DROP is set — the failure this ticket is about — and the
 * log keeps every request in order. STUB_SWALLOW=<fn> accepts an add on that
 * function and keeps nothing; STUB_DEPLOY_FAIL=<fn> answers its deploy 504.
 * Every async step comes before the state is loaded, so concurrent deploys
 * never write over each other's state.
 */
const GATEWAY = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
const { STUB_STATE, STUB_LOG } = process.env;
const log = (line) => appendFileSync(STUB_LOG, line + "\\n");
const load = () => JSON.parse(readFileSync(STUB_STATE, "utf8"));
const save = (s) => writeFileSync(STUB_STATE, JSON.stringify(s));
const reply = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const rowOf = (name, f) => ({ name, namespace: "example-ns", status: "active", version: 1,
  wasm_cid: "Qm" + name, wasm_sha256: f.sha256, is_internal: true, is_public: false,
  memory_limit_mb: 64, timeout_seconds: 30, retry_count: 0, retry_delay_seconds: 5 });
const wire = (t) => t.kind === "cron"
  ? { id: t.id, kind: "cron", cron_expression: t.what, enabled: t.enabled }
  : { id: t.id, kind: "pubsub", topic: t.what, enabled: t.enabled };
async function deploy(form) {
  const name = form.get("name");
  const bytes = Buffer.from(await form.get("wasm").arrayBuffer());
  log("deploy " + name);
  if (process.env.STUB_DEPLOY_FAIL === name) return reply(504, { error: "gateway timeout" });
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const s = load();
  const kept = s.functions[name] && !process.env.STUB_DROP ? s.functions[name].triggers : [];
  s.functions[name] = { sha256, triggers: kept };
  save(s);
  return reply(201, { message: "Function deployed successfully", function: rowOf(name, s.functions[name]) });
}
function triggers(method, name, id, body) {
  const s = load();
  const f = s.functions[name];
  if (!f) return reply(404, { error: "Function not found" });
  if (method === "GET") {
    log("triggers list " + name);
    return reply(200, { triggers: f.triggers.map(wire), count: f.triggers.length });
  }
  if (method === "DELETE") {
    log("triggers delete " + name + " " + id);
    f.triggers = f.triggers.filter((t) => t.id !== id);
    save(s);
    return reply(200, { ok: true });
  }
  const b = JSON.parse(body);
  const kind = b.cron_expression ? "cron" : "pubsub";
  const what = b.cron_expression ?? b.topic;
  log("triggers add " + name + " " + kind + ":" + what);
  if (process.env.STUB_SWALLOW !== name) {
    f.triggers.push({ id: "t" + (s.next = (s.next || 0) + 1), kind, what, enabled: true });
    save(s);
  }
  return reply(201, { trigger_id: "x" });
}
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url);
  const method = init.method ?? "GET";
  if (method === "POST" && u.pathname === "/v1/auth/token") {
    log("token");
    return reply(200, { access_token: "jwt", token_type: "Bearer", namespace: "example-ns" });
  }
  if (method === "GET" && u.pathname === "/v1/functions" && u.search === "?all=true") {
    log("functions");
    const rows = Object.entries(load().functions).map(([n, f]) => rowOf(n, f));
    return reply(200, { functions: rows, count: rows.length });
  }
  if (method === "POST" && u.pathname === "/v1/functions") return deploy(init.body);
  const m = /^\\/v1\\/functions\\/([^/]+)\\/triggers(?:\\/([^/]+))?$/.exec(u.pathname);
  if (m) return triggers(method, decodeURIComponent(m[1]), m[2] && decodeURIComponent(m[2]), init.body);
  return reply(599, { error: "no stub for " + method + " " + u.pathname });
};
`;

/** A WASM header and the function's name: distinct bytes per function. */
const wasm = (name: string) =>
  Buffer.concat([Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]), Buffer.from(name)]);
const sha = (name: string) => createHash("sha256").update(wasm(name)).digest("hex");

interface Fixture {
  root: string;
  run(script: string, extra: string[], env?: Record<string, string>): ReturnType<typeof spawnSync>;
  namespace(): { functions: Record<string, { sha256: string; triggers: LiveTrigger[] }> };
  calls(): string[];
  setState(s: unknown): void;
}

/** What the scripts need of the repo, copied beside the fixture. */
const SCRIPT_FILES = [
  "deploy-all-functions.mjs",
  "deploy-run.cjs",
  "deploy-plan.cjs",
  "function-deploy-lib.cjs",
  "triggers-apply.mjs",
  "deploy-guard-lib.cjs",
  "orama-network.cjs",
  "deployment-config.cjs",
  "deployment-args.cjs",
  "shape.cjs",
  "orama-cli.mjs",
  "orama-target.mjs",
  "triggers-lib.cjs",
  "gateway-session.mjs",
  "gateway-read.cjs",
  "schema-floor.cjs",
];

/** A repo of three functions — a cron one, a topic one, a plain one — a copy of
 *  the scripts, a stub `orama`, a stub gateway and a namespace. */
function fixture(manifest: Manifest = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), "trig655-"));
  mkdirSync(join(root, "scripts"));
  for (const f of SCRIPT_FILES) copyFileSync(join(SCRIPTS, f), join(root, "scripts", f));
  for (const name of ["a-sweep", "b-push", "c-plain"]) {
    const dir = join(root, "serverless", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "function.yaml"), `name: ${name}\ninternal: true\n`);
    writeFileSync(join(dir, "function.wasm"), wasm(name));
  }
  writeFileSync(
    join(root, "serverless", "triggers.json"),
    JSON.stringify(
      Object.keys(manifest).length > 0
        ? manifest
        : { "a-sweep": ["cron:* * * * *"], "b-push": ["pubsub:messages:new"] },
    ),
  );
  // The schema the functions stand on: one server migration, applied (APPLIED_STATUS).
  mkdirSync(join(root, "db", "migrations"), { recursive: true });
  writeFileSync(
    join(root, "db", "migrations", "0002_baseline_server.sql"),
    "-- @target: server\nSELECT 1;\n",
  );
  // The deploy reads the development-only manifest on every run; none of these is one.
  writeFileSync(
    join(root, "serverless", "development-only.json"),
    JSON.stringify({ functions: {} }),
  );
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "orama"), ORAMA);
  chmodSync(join(bin, "orama"), 0o755);
  writeFileSync(join(root, "gateway.mjs"), GATEWAY);
  const state = join(root, "state.json");
  const log = join(root, "calls.log");
  writeFileSync(log, "");
  writeFileSync(state, JSON.stringify({ functions: {} }));
  return {
    root,
    run(script, extra, env = {}) {
      return spawnSync(
        process.execPath,
        [
          join(root, "scripts", script),
          "--network",
          "example-net",
          "--namespace",
          "example-ns",
          ...extra,
        ],
        {
          cwd: root,
          encoding: "utf8",
          env: {
            NODE_ENV: "test",
            PATH: `${bin}:${process.env.PATH}`,
            ORAMA_TOKEN: ADMIN_KEY,
            // The example config overlay (tests/env.ts): its development namespace.
            ANCHAT_CONFIG_DIR: process.env.ANCHAT_CONFIG_DIR!,
            NODE_OPTIONS: `--import ${join(root, "gateway.mjs")}`,
            STUB_STATE: state,
            STUB_LOG: log,
            ...env,
          },
          timeout: 60_000,
        },
      );
    },
    namespace: () => JSON.parse(readFileSync(state, "utf8")),
    calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean),
    setState: s => writeFileSync(state, JSON.stringify(s)),
  };
}

const live = (id: string, kind: string, what: string): LiveTrigger => ({
  id,
  kind,
  what,
  enabled: true,
});
/** The calls about one function, in order. */
const of = (calls: string[], name: string) =>
  calls.filter(c => /^(deploy|triggers) /.test(c) && c.split(" ").includes(name));
/** The writes: deploys and trigger changes. */
const writes = (calls: string[]) => calls.filter(c => /^(deploy|triggers (add|delete)) /.test(c));
const stale = () => ({
  functions: {
    "a-sweep": { sha256: "old", triggers: [] as LiveTrigger[] },
    "b-push": { sha256: "old", triggers: [] as LiveTrigger[] },
    "c-plain": { sha256: "old", triggers: [] as LiveTrigger[] },
  },
});

describe("deploy-all-functions restores each function's triggers beside its deploy", () => {
  let fx: Fixture;
  afterEach(() => rmSync(fx.root, { recursive: true, force: true }));

  it("restores a function's triggers right after its own deploy, and reads them back", () => {
    fx = fixture();
    // Both already deployed, with their triggers; every deploy now drops them.
    fx.setState({
      functions: {
        "a-sweep": { sha256: "old", triggers: [live("1", "cron", "* * * * *")] },
        "b-push": { sha256: "old", triggers: [live("2", "pubsub", "messages:new")] },
        "c-plain": { sha256: "old", triggers: [] },
      },
    });
    const r = fx.run("deploy-all-functions.mjs", ["--no-build", "--all"], { STUB_DROP: "1" });
    expect(r.status).toBe(0);
    const calls = fx.calls();
    expect(of(calls, "a-sweep")).toEqual([
      "deploy a-sweep",
      "triggers list a-sweep",
      "triggers add a-sweep cron:* * * * *",
      "triggers list a-sweep",
    ]);
    expect(of(calls, "b-push")).toEqual([
      "deploy b-push",
      "triggers list b-push",
      "triggers add b-push pubsub:messages:new",
      "triggers list b-push",
    ]);
    expect(of(calls, "c-plain")).toEqual(["deploy c-plain"]);
    // The CLI is asked where it points, once, and what the namespace applied,
    // once (the schema the functions need, before any build); never per
    // function. The key is traded at the gateway once.
    expect(calls.filter(c => c.startsWith("orama "))).toEqual([
      "orama network current --json",
      "orama auth whoami",
      'orama function invoke migrate --data {"action":"status"}',
    ]);
    expect(calls.filter(c => c === "token")).toHaveLength(1);
    const ns = fx.namespace().functions;
    expect(ns["a-sweep"].triggers.map(t => `${t.kind}:${t.what}`)).toEqual(["cron:* * * * *"]);
    expect(ns["b-push"].triggers.map(t => `${t.kind}:${t.what}`)).toEqual(["pubsub:messages:new"]);
    expect(r.stdout).toContain("triggers: restored — +cron:* * * * *");
  });

  it("writes nothing to the triggers when a redeploy kept them", () => {
    fx = fixture();
    fx.setState({
      functions: {
        "a-sweep": { sha256: "old", triggers: [live("1", "cron", "* * * * *")] },
        "b-push": { sha256: "old", triggers: [live("2", "pubsub", "messages:new")] },
        "c-plain": { sha256: "old", triggers: [] },
      },
    });
    const r = fx.run("deploy-all-functions.mjs", ["--no-build", "--all"]);
    expect(r.status).toBe(0);
    expect(fx.calls().filter(c => c.startsWith("triggers add"))).toEqual([]);
    expect(r.stdout).toContain("triggers: as triggers.json says");
  });

  it("holds the triggers of a function that already runs this build", () => {
    // MUTATION: restoring only after a deploy — a run that died between a deploy
    // and its restore is never healed, because the next run has nothing to send.
    fx = fixture();
    fx.setState({
      functions: {
        "a-sweep": { sha256: sha("a-sweep"), triggers: [] },
        "b-push": { sha256: sha("b-push"), triggers: [live("2", "pubsub", "messages:new")] },
        "c-plain": { sha256: sha("c-plain"), triggers: [] },
      },
    });
    const r = fx.run("deploy-all-functions.mjs", ["--no-build"]);
    expect(r.status).toBe(0);
    expect(fx.calls().some(c => c.startsWith("deploy"))).toBe(false);
    expect(fx.namespace().functions["a-sweep"].triggers.map(t => t.what)).toEqual(["* * * * *"]);
  });

  it("fails the run, loudly, for a function whose triggers would not land, and still restores the rest", () => {
    // MUTATION: the failure swallowed — the run ends green with a cron missing.
    fx = fixture();
    fx.setState(stale());
    const r = fx.run("deploy-all-functions.mjs", ["--no-build", "--all"], {
      STUB_SWALLOW: "a-sweep",
    });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("triggers: ✗ NOT RESTORED");
    expect(r.stdout).toMatch(/✗ a-sweep\n\s+triggers: still differs after the restore/);
    expect(fx.namespace().functions["b-push"].triggers.map(t => t.what)).toEqual(["messages:new"]);
    expect(fx.calls()).toContain("deploy c-plain");
  });

  it("restores nothing after a deploy that failed (whether it landed is not known)", () => {
    fx = fixture();
    fx.setState(stale());
    const r = fx.run("deploy-all-functions.mjs", ["--no-build", "--all", "--only", "a-sweep"], {
      STUB_DEPLOY_FAIL: "a-sweep",
    });
    expect(r.status).toBe(1);
    expect(writes(fx.calls())).toEqual(["deploy a-sweep"]);
    expect(fx.calls()).not.toContain("triggers list a-sweep");
    expect(r.stdout).toContain("Re-run the failed set with: --only a-sweep");
  });

  it("refuses `--only` with no name, and a name that is no function, before any call", () => {
    // MUTATION: `--only` with no value read as no filter — the `deploy:function`
    // alias ends in `--only`, and run bare it would send every function.
    fx = fixture();
    const bare = fx.run("deploy-all-functions.mjs", ["--no-build", "--all", "--only"]);
    expect(bare.status).toBe(2);
    expect(bare.stderr).toContain("--only names no function");
    const typo = fx.run("deploy-all-functions.mjs", ["--no-build", "--all", "--only", "a-swep"]);
    expect(typo.status).toBe(2);
    expect(typo.stderr).toContain("names no deployable function: a-swep");
    expect(fx.calls().filter(c => !c.startsWith("orama "))).toEqual([]);
  });

  it("refuses a manifest that names a function that does not exist, before it builds or sends", () => {
    fx = fixture({ "gone-fn": ["cron:* * * * *"] });
    const r = fx.run("deploy-all-functions.mjs", ["--no-build", "--all"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("gone-fn: in triggers.json but no function of this repo");
    expect(fx.calls().filter(c => !c.startsWith("orama "))).toEqual([]);
  });

  it("deploys one function by name and restores its triggers (deploy:function)", () => {
    fx = fixture();
    fx.setState({
      functions: {
        "a-sweep": { sha256: sha("a-sweep"), triggers: [live("1", "cron", "* * * * *")] },
        "b-push": { sha256: "old", triggers: [] },
        "c-plain": { sha256: "old", triggers: [] },
      },
    });
    const r = fx.run("deploy-all-functions.mjs", ["--no-build", "--all", "--only", "a-sweep"], {
      STUB_DROP: "1",
    });
    expect(r.status).toBe(0);
    expect(fx.calls().filter(c => /^(deploy|triggers) /.test(c))).toEqual([
      "deploy a-sweep",
      "triggers list a-sweep",
      "triggers add a-sweep cron:* * * * *",
      "triggers list a-sweep",
    ]);
  });
});

describe("triggers-apply --only", () => {
  let fx: Fixture;
  afterEach(() => rmSync(fx.root, { recursive: true, force: true }));
  const deployedEmpty = () => ({
    functions: {
      "a-sweep": { sha256: "x", triggers: [] },
      "b-push": { sha256: "x", triggers: [] },
      "c-plain": { sha256: "x", triggers: [] },
    },
  });

  it("reads and writes the named function alone, over one session", () => {
    // MUTATION: --only ignored — one listing per function in the namespace.
    fx = fixture();
    fx.setState(deployedEmpty());
    const r = fx.run("triggers-apply.mjs", ["--only", "a-sweep"]);
    expect(r.status).toBe(0);
    const listed = fx
      .calls()
      .filter(c => c.startsWith("triggers list"))
      .map(c => c.split(" ").pop());
    expect(listed).toEqual(["a-sweep"]);
    expect(fx.calls().filter(c => c === "token")).toHaveLength(1);
    expect(fx.namespace().functions["a-sweep"].triggers.map(t => t.what)).toEqual(["* * * * *"]);
    expect(fx.namespace().functions["b-push"].triggers).toEqual([]);
  });

  it("without --only holds every function in the namespace, deleting what nobody listed", () => {
    fx = fixture();
    fx.setState({
      functions: {
        ...deployedEmpty().functions,
        "b-push": { sha256: "x", triggers: [live("9", "pubsub", "stray")] },
      },
    });
    const r = fx.run("triggers-apply.mjs", []);
    expect(r.status).toBe(0);
    const ns = fx.namespace().functions;
    expect(ns["a-sweep"].triggers.map(t => t.what)).toEqual(["* * * * *"]);
    expect(ns["b-push"].triggers.map(t => t.what)).toEqual(["messages:new"]);
    expect(fx.calls()).toContain("triggers delete b-push 9");
  });

  it("writes nothing on a dry run", () => {
    fx = fixture();
    fx.setState(deployedEmpty());
    const r = fx.run("triggers-apply.mjs", ["--dry-run"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("2 to add, 0 to delete");
    expect(writes(fx.calls())).toEqual([]);
  });

  it("refuses a function that is not deployed, and a name that is no function", () => {
    fx = fixture();
    fx.setState({ functions: { "b-push": { sha256: "x", triggers: [] } } });
    const absent = fx.run("triggers-apply.mjs", ["--only", "a-sweep"]);
    expect(absent.status).toBe(2);
    expect(absent.stderr).toContain("not deployed, deploy them first: a-sweep");
    const typo = fx.run("triggers-apply.mjs", ["--only", "a-swep"]);
    expect(typo.status).toBe(2);
    expect(typo.stderr).toContain("--only names no function of this repo: a-swep");
  });
});
