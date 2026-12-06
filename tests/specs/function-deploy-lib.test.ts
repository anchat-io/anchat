/**
 * What the deploy sends for a function, decided without the world
 * (scripts/function-deploy-lib.cjs): the strict function.yaml reader, the TinyGo
 * arguments, the multipart form the Orama CLI would send, the deploy answer's
 * check, the WASM checks and the two waves.
 *
 * The form is pinned against the CLI's own rules (core/cmd/orama/internal/
 * functions/helpers.go: LoadConfig's defaults, uploadWASMFunction's fields,
 * deployMetadata's keys, Go's json.Marshal sorting a map's keys), for the
 * router, a handler and an internal cron function.
 */
import { readdirSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

interface Config {
  name: string;
  wsPersistent: boolean;
  invocableBy: string[];
  [k: string]: unknown;
}
interface Lib {
  readFunctionYaml(text: string, file: string): Config;
  tinygoArgs(c: Config): string[];
  formFields(c: Config): [string, string][];
  answerProblem(answer: unknown, name: string, sha256: string): string | null;
  wasmProblem(bytes: Buffer): string | null;
  wasmExports(bytes: Buffer): string[];
  reactorProblem(bytes: Buffer): string | null;
  deployWaves(names: string[], configs: Record<string, Config>): [string[], string[]];
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const lib: Lib = require("../../scripts/function-deploy-lib.cjs");

const SERVERLESS = join(__dirname, "..", "..", "serverless");
const yamlOf = (name: string) => readFileSync(join(SERVERLESS, name, "function.yaml"), "utf8");
const read = (text: string) => lib.readFunctionYaml(text, "x/function.yaml");

describe("every function.yaml of the repo", () => {
  const names = readdirSync(SERVERLESS).filter(n =>
    existsSync(join(SERVERLESS, n, "function.yaml")),
  );

  it("reads, and names its own directory", () => {
    // MUTATION: a key added to a yaml that the reader does not know — the deploy
    // refuses it here instead of sending the function without that setting.
    expect(names.length).toBeGreaterThan(200);
    for (const name of names) {
      expect(lib.readFunctionYaml(yamlOf(name), `serverless/${name}/function.yaml`).name).toBe(
        name,
      );
    }
  });
});

describe("the form a deploy sends, as the CLI sends it", () => {
  it("rpc-router: its own limits and every persistent-socket setting in the metadata", () => {
    expect(lib.formFields(read(yamlOf("rpc-router")))).toEqual([
      ["name", "rpc-router"],
      ["is_public", "false"],
      ["is_internal", "false"],
      ["memory_limit_mb", "128"],
      ["timeout_seconds", "30"],
      ["retry_count", "0"],
      ["retry_delay_seconds", "5"],
      [
        "metadata",
        '{"invocation_log":"minimal","invocation_log_retention_days":1,' +
          '"open_to_pending_devices":true,"ws_auth":"capability","ws_idle_timeout_sec":300,' +
          '"ws_max_frame_bytes":262144,"ws_max_inflight_per_conn":64,"ws_persistent":true}',
      ],
    ]);
  });

  it("signaling-relay: the defaults of what it leaves unset, and its parent", () => {
    // memory, timeout and retry are absent: LoadConfig's 64 / 30 / delay 5.
    expect(lib.formFields(read(yamlOf("signaling-relay")))).toEqual([
      ["name", "signaling-relay"],
      ["is_public", "false"],
      ["is_internal", "false"],
      ["memory_limit_mb", "64"],
      ["timeout_seconds", "30"],
      ["retry_count", "0"],
      ["retry_delay_seconds", "5"],
      [
        "metadata",
        '{"invocable_by":["rpc-router"],"invocation_log":"minimal","invocation_log_retention_days":7}',
      ],
    ]);
  });

  it("an internal cron function: its invocation log alone in the metadata", () => {
    // MUTATION: the invocation log left out of the form — every function deploys
    // with the engine's default, whatever its yaml says.
    expect(lib.formFields(read(yamlOf("fanout-sweep")))).toEqual([
      ["name", "fanout-sweep"],
      ["is_public", "false"],
      ["is_internal", "true"],
      ["memory_limit_mb", "64"],
      ["timeout_seconds", "60"],
      ["retry_count", "0"],
      ["retry_delay_seconds", "5"],
      ["metadata", '{"invocation_log":"minimal","invocation_log_retention_days":7}'],
    ]);
  });

  it("no metadata at all when nothing goes in it, as the CLI sends none", () => {
    expect(lib.formFields(read("name: a\ninternal: true\n")).map(([k]: [string, string]) => k)).toEqual([
      "name",
      "is_public",
      "is_internal",
      "memory_limit_mb",
      "timeout_seconds",
      "retry_count",
      "retry_delay_seconds",
    ]);
  });

  it("a 0 is the default, as LoadConfig reads it", () => {
    const c = read("name: a\nmemory: 0\ntimeout: 0\nretry:\n  count: 2\n  delay: 0\n");
    expect(lib.formFields(c).slice(3)).toEqual([
      ["memory_limit_mb", "64"],
      ["timeout_seconds", "30"],
      ["retry_count", "2"],
      ["retry_delay_seconds", "5"],
    ]);
  });
});

describe("a function.yaml outside the repo's subset", () => {
  it.each(["env", "rate_limit", "reactor", "schedule", "pubsub_topics", "namespace"])(
    "refuses the key %s, naming the file and the key",
    key => {
      // MUTATION: an unknown key skipped — the function deploys without it.
      expect(() =>
        lib.readFunctionYaml(`name: a\n${key}: x\n`, "serverless/a/function.yaml"),
      ).toThrow(`serverless/a/function.yaml: ${key} is not a setting this reader knows`);
    },
  );

  it.each([
    ["a block list of parents", "name: a\ninvocable_by:\n  - rpc-router\n", /a line outside/],
    [
      "a bare parent",
      "name: a\ninvocable_by: rpc-router\n",
      /invocable_by must be a one-line list/,
    ],
    [
      "a key in retry it does not know",
      "name: a\nretry:\n  count: 1\n  backoff: 2\n",
      /retry\.backoff/,
    ],
    ["an indented line outside retry", "name: a\nenv:\n  A: b\n", /env holds A/],
    ["a boolean spelt otherwise", "name: a\npublic: yes\n", /public must be true or false/],
    [
      "an invocation log mode Orama refuses",
      "name: a\ninvocation_log: verbose\n",
      /invocation_log must be/,
    ],
    [
      "a retention past Orama's bound",
      "name: a\ninvocation_log_retention_days: 91\n",
      /invocation_log_retention_days must be a whole number from 1 to 90/,
    ],
    ["a quoted value", 'name: "a"\n', /name must be a function name/],
    [
      "memory past Orama's bound",
      "name: a\nmemory: 300\n",
      /memory must be a whole number from 0 to 256/,
    ],
    ["a secret named", "name: a\nsecrets: [X]\n", /secrets has another shape/],
    ["a key set twice", "name: a\npublic: true\npublic: false\n", /public is set twice/],
    ["no name", "public: true\n", /name is required/],
    ["a value on retry's own line", "name: a\nretry: 3\n", /retry has another shape/],
    ["ws_auth other than capability", "name: a\nws_auth: token\n", /ws_auth must be capability/],
    ["a tab-indented line", "name: a\nretry:\n\tcount: 1\n", /a line outside/],
  ])("refuses %s", (_what, text, why) => {
    expect(() => read(text)).toThrow(why);
  });

  it("ignores what the CLI ignores: a description, the runtime, the entrypoint, comments", () => {
    const c = read(
      "# a note\nname: a # its name\ndescription: relays: SDP, ICE (etc.)\nruntime: tinygo\n" +
        "entrypoint: handle\nsecrets: []\n\npublic: true\n",
    );
    expect(lib.formFields(c).slice(0, 2)).toEqual([
      ["name", "a"],
      ["is_public", "true"],
    ]);
  });
});

describe("the TinyGo build", () => {
  it("strips DWARF, and builds a persistent-socket function in reactor mode alone", () => {
    // MUTATION: the debug info kept — an edit of oramahost changes every hash.
    expect(lib.tinygoArgs(read(yamlOf("signaling-relay")))).toEqual([
      "build",
      "-o",
      "function.wasm",
      "-target",
      "wasi",
      "-no-debug",
      ".",
    ]);
    expect(lib.tinygoArgs(read(yamlOf("rpc-router")))).toEqual([
      "build",
      "-o",
      "function.wasm",
      "-target",
      "wasi",
      "-no-debug",
      "-buildmode=c-shared",
      ".",
    ]);
  });
});

/** A WASM module: the header, a custom section, and an export section naming `exports`. */
function wasm(exports: string[], tag = "x"): Buffer {
  const header = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const custom = [0x00, 1 + tag.length, tag.length, ...Buffer.from(tag)];
  const entries = exports.flatMap(n => [n.length, ...Buffer.from(n), 0x00, 0x00]);
  const body = [exports.length, ...entries];
  return Buffer.from([...header, ...custom, 0x07, body.length, ...body]);
}

describe("the WASM checks", () => {
  it("takes a module and refuses what is not one", () => {
    expect(lib.wasmProblem(wasm([]))).toBeNull();
    expect(lib.wasmProblem(Buffer.from("not wasm at all"))).toMatch(/bad magic/);
    expect(lib.wasmProblem(Buffer.from([0, 0x61]))).toMatch(/too small/);
  });

  it("reads the exports from the export section, not any string in the file", () => {
    // `_start` in a custom section (the name section holds function names) is
    // no export: a reactor build must not be refused for it.
    const reactor = wasm(["memory", "_initialize", "ws_open"], "_start");
    expect(lib.wasmExports(reactor)).toEqual(["memory", "_initialize", "ws_open"]);
    expect(lib.reactorProblem(reactor)).toBeNull();
  });

  it("refuses a persistent-socket build in command mode", () => {
    // MUTATION: the check dropped — command-mode wasm dies at instantiation in
    // the persistent-WS path.
    expect(lib.reactorProblem(wasm(["memory", "_start"]))).toBe(
      "wasm export check failed — expected _initialize only, got: [_start]",
    );
    expect(lib.reactorProblem(wasm(["_initialize", "_start"]))).toMatch(/_initialize _start/);
  });
});

describe("the deploy's answer", () => {
  const SHA = "a".repeat(64);
  it("must name the function and the build sent", () => {
    expect(lib.answerProblem({ function: { name: "f", wasm_sha256: SHA } }, "f", SHA)).toBeNull();
    // MUTATION: a 201 taken as proof — the gateway answers a bare message when it
    // cannot read the row back, and a row of another hash is not this build.
    expect(lib.answerProblem({ message: "Function deployed successfully" }, "f", SHA)).toBe(
      "the answer names no function (undefined)",
    );
    expect(
      lib.answerProblem({ function: { name: "f", wasm_sha256: "b".repeat(64) } }, "f", SHA),
    ).toMatch(/names wasm_sha256 b{64}, not the build sent/);
    expect(lib.answerProblem({ function: { name: "f", wasm_sha256: null } }, "f", SHA)).toMatch(
      /names wasm_sha256 null/,
    );
    expect(lib.answerProblem({ function: { name: "g", wasm_sha256: SHA } }, "f", SHA)).toBe(
      "the answer is about another function",
    );
    expect(lib.answerProblem(null, "f", SHA)).toMatch(/names no function/);
  });
});

describe("the waves", () => {
  it("sends every parent first, then the rest, each in its order", () => {
    const c = (invocableBy: string[] = []) => ({ name: "", wsPersistent: false, invocableBy });
    const configs = {
      "a-handler": c(["rpc-router"]),
      "b-cron": c(),
      "rpc-router": c(),
      "z-handler": c(["rpc-router"]),
    };
    expect(lib.deployWaves(Object.keys(configs), configs)).toEqual([
      ["rpc-router"],
      ["a-handler", "b-cron", "z-handler"],
    ]);
    // A run that does not include the router has no first wave.
    expect(lib.deployWaves(["a-handler", "b-cron"], configs)).toEqual([
      [],
      ["a-handler", "b-cron"],
    ]);
  });
});
